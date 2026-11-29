import { z } from 'zod';
import type { StartChatInput } from './desktopChatAgent';
import { assertHostTaskSender, type HostTaskIpcDependencies } from './hostTaskIpc';
import { ContainerProviderAdapter, type ContainerProvider } from './containerProvider';
import { ExecFileCommandRunner } from './dockerContainerService';
import { homedir } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { FlowPlatformClient } from '../../../shared/flowPlatformClient';
import { flowOperationSchema, runnerDefinitionSchema, connectionUpdateSchema,
  type FlowLease, type RunnerConnection } from '../../../shared/flows';
import { ContainerRunner, sanitizeRunnerText } from './containerRunner';
import type { FlowConnections } from './flowConnections';
import { projectFlow } from '../../../control-plane/src/flowDocuments';

export function registerFlowPlatform(deps: HostTaskIpcDependencies & {
  connections: FlowConnections; provider(): ContainerProvider;
}) {
  let busy = false, stopped = false, runtimeError: string | null = null;
  let syncedOrigin: string | null = null;
  const clients = new Map<string, { credential: string; client: FlowPlatformClient }>();
  const active = new Map<string, { controller: AbortController; origin: string }>();
  const executor = () => new ContainerRunner(new ContainerProviderAdapter({
    provider: deps.provider(), runner: new ExecFileCommandRunner(),
    host: { platform: process.platform, env: process.env, homedir: homedir() },
  }));
  const client = () => {
    const environment = deps.getEnvironment();
    if (!environment) throw new Error('Select a Working Memory environment.');
    const origin = new URL(environment.mcpUrl).origin;
    const credential = deps.vault.session(origin);
    if (!credential) throw new Error('Sign in to this Working Memory instance.');
    let cached = clients.get(environment.mcpUrl);
    if (!cached || cached.credential !== credential) {
      if (cached) void cached.client.dispose();
      cached = { credential, client: new FlowPlatformClient(environment.mcpUrl, credential) };
      clients.set(environment.mcpUrl, cached);
    }
    return { client: cached.client, origin, environment };
  };
  deps.connections.useDocuments(origin => {
    const ctx = client();
    if (ctx.origin !== origin) throw new Error('Connection environment changed.');
    return ctx.client.documents;
  });
  const trusted = (event: Parameters<typeof assertHostTaskSender>[0]) => {
    assertHostTaskSender(event, deps.getWindow(), deps.rendererUrl);
    return client();
  };
  const readRunner = async (id: string) => {
    const ctx = client();
    if (syncedOrigin !== ctx.origin) { await syncConnections(ctx); syncedOrigin = ctx.origin; }
    const snapshot = await ctx.client.request({ action: 'snapshot' });
    const runner = snapshot.runners.find(runner => runner.id === id);
    if (!runner) throw new Error('Runner not found.');
    return { ctx, runner };
  };
  const syncConnections = async (ctx: ReturnType<typeof client>) => {
    return deps.connections.list(ctx.origin);
  };
  const inject = async (ctx: ReturnType<typeof client>, bindings: RunnerConnection[],
    execution: { jobId: string; leaseToken: string; test?: boolean; sourceId?: string }) => {
    if (!bindings.length) return {};
    const connections = await deps.connections.listAll(ctx.origin);
    return Object.fromEntries(await Promise.all(
    bindings.map(async binding => {
      try {
        const configured = connections.find(connection => connection.id === binding.connectionId);
        if (configured && 'type' in configured && configured.type === 'working-memory') {
          const capability = await ctx.client.issueWorkingMemoryConnection({ ...execution, connectionId: binding.connectionId });
          const url = new URL(ctx.origin);
          if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
            throw new Error('Working Memory runner connections currently require a local loopback environment.');
          }
          url.hostname = 'host.docker.internal'; url.pathname = capability.url;
          return [binding.parameter, { ...capability, url: url.href }];
        }
        return [binding.parameter, await deps.connections.access(ctx.origin, binding.connectionId)];
      }
      catch (error) { throw new Error(`Connection ${binding.parameter} (${binding.connectionId}): ${error instanceof Error ? error.message : String(error)}`); }
    }),
    ));
  };
  const stage = async (id: string, version: number) => {
    const { ctx, runner } = await readRunner(id);
    const selected = runner.versions.find(item => item.version === version);
    if (!selected) throw new Error('Runner version not found.');
    if (selected.image) return { image: selected.image, logs: 'This immutable version is already built.' };
    let staged;
    try { staged = await executor().stage(id, selected); }
    catch (error) {
      const message = sanitizeRunnerText(error instanceof Error ? error.message : String(error)).slice(0, 4000);
      const logs = error instanceof Error && 'stderr' in error ? sanitizeRunnerText(String(error.stderr)) : '';
      await ctx.client.request({ action: 'runner-build-failed', id, version, error: message, logs });
      throw new Error(message);
    }
    if (client().origin !== ctx.origin) throw new Error('Environment changed during the build.');
    await ctx.client.request({ action: 'runner-image', id, version, hash: selected.hash, image: staged.image, logs: staged.logs });
    return staged;
  };
  const test = async (id: string, version: number, input: Record<string, unknown>, signal?: AbortSignal) => {
    const { ctx, runner } = await readRunner(id);
    const selected = runner.versions.find(item => item.version === version);
    if (!selected) throw new Error('Runner version not found.');
    const executionId = randomUUID(), token = randomBytes(32).toString('hex');
    let requested = false;
    try {
      let lease;
      while (!lease) {
        signal?.throwIfAborted();
        if (client().origin !== ctx.origin) throw new Error('Runner environment changed while waiting for a connection.');
        lease = await ctx.client.claimTest({ action: 'test-claim', id: executionId, runnerId: id, version, token });
        requested = true;
        if (!lease) await wait(250, undefined, { signal });
      }
      const parameters = z.object({ item: z.record(z.string(), z.unknown()).default({}),
        settings: z.record(z.string(), z.unknown()).default({}) }).strict().parse(input);
      let result;
      try {
        result = await executor().execute(lease.runner, { ...parameters,
          context: { itemId: executionId, runId: executionId }, ...await inject(ctx, lease.connections,
            { jobId: executionId, leaseToken: token, test: true, sourceId: typeof parameters.item.sourceId === 'string' ? parameters.item.sourceId : undefined }) }, signal);
      } catch (error) {
        result = { error: sanitizeRunnerText(error instanceof Error ? error.message : String(error)).slice(0, 4000), logs: '' };
      }
      if (selected.image) await ctx.client.request({ action: 'runner-tested', id, version, image: selected.image,
        passed: !!result.result && !result.error, logs: result.logs, ...(result.error ? { error: result.error } : {}) });
      return result;
    } finally { if (requested) await ctx.client.request({ action: 'test-release', id: executionId, token }); }
  };
  deps.ipc.handle('flows:operation', async (event, raw: unknown) => {
    const ctx = trusted(event), operation = flowOperationSchema.parse(raw);
    if (['claim', 'process-claim', 'complete', 'test-claim', 'test-release', 'runner-image', 'runner-tested', 'runner-build-failed', 'connection-save', 'connections-register', 'gmail-bootstrap'].includes(operation.action)) throw new Error('This operation is reserved for the runner service.');
    const result = await ctx.client.request(operation);
    if (operation.action === 'flow-save') void dispatch();
    return result;
  });
  deps.ipc.handle('flows:delete', async (event, rawId: unknown, rawRevision: unknown) => {
    const ctx = trusted(event), id = z.string().uuid().parse(rawId);
    const revision = z.number().int().positive().parse(rawRevision);
    const flow = await ctx.client.documents.read('Flow', id);
    const result = await deps.dialog.showMessageBox(deps.getWindow()!, {
      type: 'warning', title: 'Delete Flow', message: `Delete “${projectFlow(flow).definition.name}”?`,
      detail: `Environment: ${ctx.origin}\nOnly this flow will be deleted. Runners, connections and history are retained. Unfinished work prevents deletion.`,
      buttons: ['Cancel', 'Delete'], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (trusted(event).origin !== ctx.origin) throw new Error('Environment changed while confirming deletion. The flow was not deleted.');
    if (result.response !== 1) return false;
    await ctx.client.documents.delete('Flow', id, revision);
    return true;
  });
  deps.ipc.handle('flows:stage', async (event, id: unknown, version: unknown) => {
    trusted(event);
    return stage(z.string().uuid().parse(id), z.number().int().positive().parse(version));
  });
  deps.ipc.handle('flows:build-publish', async (event, rawId: unknown, rawVersion: unknown) => {
    const ctx = trusted(event), id = z.string().uuid().parse(rawId), version = z.number().int().positive().parse(rawVersion);
    const staged = await stage(id, version);
    if (trusted(event).origin !== ctx.origin) throw new Error('Environment changed during the build. The image was not published.');
    const snapshot = await ctx.client.request({ action: 'snapshot' });
    const runner = snapshot.runners.find(runner => runner.id === id);
    if (!runner || runner.versions.find(entry => entry.version === version)?.image !== staged.image) {
      throw new Error('Staged image changed. Reload before publishing.');
    }
    if (trusted(event).origin !== ctx.origin) throw new Error('Environment changed before publishing.');
    return ctx.client.request({ action: 'runner-publish', id, version, revision: runner.revision });
  });
  deps.ipc.handle('flows:test', async (event, id: unknown, version: unknown, input: unknown) => {
    trusted(event);
    return test(z.string().uuid().parse(id), z.number().int().positive().parse(version),
      z.record(z.string(), z.unknown()).parse(input));
  });
  deps.ipc.handle('flows:runtime', event => { trusted(event); return { running: active.size, error: runtimeError }; });
  deps.ipc.handle('flows:process', async (event, flowId: unknown, stageId: unknown) => {
    const ctx = trusted(event);
    if (busy) throw new Error('The dispatcher is claiming work. Try again shortly.');
    if (active.size >= 16) throw new Error('All local runner slots are busy. Try again when a runner finishes.');
    busy = true;
    try {
      const lease = await ctx.client.claimStage(z.string().uuid().parse(flowId), z.string().uuid().parse(stageId));
      if (client().origin !== ctx.origin) throw new Error('Environment changed; the claimed item will be quarantined on lease expiry.');
      void execute(lease, ctx);
      return { itemId: lease.item.id };
    } finally { busy = false; }
  });
  deps.ipc.handle('flows:connections', event => syncConnections(trusted(event)));
  deps.ipc.handle('flows:runner-connections', async event => {
    const ctx = trusted(event); await syncConnections(ctx); return deps.connections.listAll(ctx.origin);
  });
  deps.ipc.handle('flows:connection-settings', async (event, rawId: unknown) => {
    const ctx = trusted(event), id = z.string().uuid().parse(rawId);
    await syncConnections(ctx);
    const settings = await deps.connections.readSettings(ctx.origin, id);
    if (trusted(event).origin !== ctx.origin) throw new Error('Environment changed while loading Connection settings.');
    return settings;
  });
  deps.ipc.handle('flows:provision-working-memory', async (event, rawRenew: unknown = false) => {
    const ctx = trusted(event), id = await ctx.client.provisionWorkingMemoryConnection(z.boolean().parse(rawRenew));
    const connection = (await deps.connections.listAll(ctx.origin)).find(connection => connection.id === id);
    if (!connection || !('type' in connection)) throw new Error('Provisioned Working Memory connection was not found.');
    return connection;
  });
  deps.ipc.handle('flows:save-working-memory', async (event, raw: unknown) => {
    const input = z.object({ id: z.string().uuid(), revision: z.number().int().nonnegative(), name: z.string().trim().min(1).max(100),
      concurrency: z.number().int().min(1).max(16), minIntervalMs: z.number().int().min(0).max(3600000) }).strict().parse(raw);
    return deps.connections.saveWorkingMemory(trusted(event).origin, input);
  });
  deps.ipc.handle('flows:import-google-client', async (event, rawId: unknown) => {
    const ctx = trusted(event), id = z.string().uuid().parse(rawId);
    const selected = await deps.dialog.showOpenDialog(deps.getWindow()!, {
      title: 'Import Google Desktop OAuth client', properties: ['openFile'],
      filters: [{ name: 'Google OAuth client JSON', extensions: ['json'] }],
    });
    if (selected.canceled) return null;
    if (selected.filePaths.length !== 1) throw new Error('Select one Google Desktop OAuth client JSON file.');
    if (trusted(event).origin !== ctx.origin) throw new Error('Environment changed while choosing the OAuth configuration.');
    return deps.connections.importGoogleClient(ctx.origin, id, selected.filePaths[0]);
  });
  deps.ipc.handle('flows:create-connection', async event => {
    const ctx = trusted(event);
    await syncConnections(ctx);
    const connection = await deps.connections.create(ctx.origin);
    await syncConnections(ctx);
    return connection;
  });
  deps.ipc.handle('flows:save-connection', async (event, raw: unknown) => {
    const ctx = trusted(event), input = connectionUpdateSchema.parse(raw);
    return deps.connections.configure(ctx.origin, input);
  });
  deps.ipc.handle('flows:connect', async (event, setup) => {
    const ctx = trusted(event), connection = await deps.connections.connect(ctx.origin, setup);
    await syncConnections(ctx); return connection;
  });
  deps.ipc.handle('flows:disconnect', (event, id) => deps.connections.disconnect(trusted(event).origin, z.string().uuid().parse(id)));
  async function execute(lease: FlowLease, ctx: ReturnType<typeof client>): Promise<void> {
    const controller = new AbortController();
    let completed = false;
    active.set(lease.item.id, { controller, origin: ctx.origin });
    try {
      let output;
      try {
        output = await executor().execute(lease.runner, { item: lease.item.payload, settings: lease.stage.settings,
          context: { itemId: lease.item.id, runId: lease.item.runId, stageId: lease.stage.id },
          ...await inject(ctx, lease.connections, { jobId: lease.item.id, leaseToken: lease.token }) }, controller.signal);
      } catch (error) {
        output = { error: error instanceof Error ? error.message : String(error), logs: '' };
      }
      if (client().origin !== ctx.origin) throw new Error('Environment changed during execution; the item will be quarantined on lease expiry.');
      await ctx.client.request({ action: 'complete', id: lease.item.id, token: lease.token, ...output });
      completed = true;
    } catch (error) {
      runtimeError = error instanceof Error ? error.message : String(error);
      console.error('[flows] Dispatch completion failed:', runtimeError);
    } finally { active.delete(lease.item.id); if (completed) void dispatch(); }
  }
  async function dispatch() {
    if (busy || stopped) return;
    busy = true;
      try {
        if (!deps.getEnvironment() || !deps.vault.session(new URL(deps.getEnvironment()!.mcpUrl).origin)) {
          for (const execution of active.values()) execution.controller.abort();
          return;
        }
        const ctx = client();
        if (syncedOrigin !== ctx.origin) { await syncConnections(ctx); syncedOrigin = ctx.origin; }
        for (const execution of active.values()) if (execution.origin !== ctx.origin) execution.controller.abort();
        for (let admitted = 0; !stopped && admitted < 16 && active.size < 16; admitted++) {
          const lease = await ctx.client.claim();
          if (!lease) break;
          void execute(lease, ctx);
        }
        runtimeError = null;
      } catch (error) {
        runtimeError = error instanceof Error ? error.message : String(error);
      } finally { busy = false; }
  }
  const timer = setInterval(() => { void dispatch(); }, 2000);
  timer.unref();
  return {
    stop() {
      stopped = true; clearInterval(timer);
      for (const execution of active.values()) execution.controller.abort();
      for (const cached of clients.values()) void cached.client.dispose();
      clients.clear();
    },
    chatTools(event: Parameters<typeof assertHostTaskSender>[0], id: string, displayedVersion?: number): NonNullable<StartChatInput['appTools']> {
      const origin = trusted(event).origin;
      const update = z.object({ expectedRevision: z.number().int(), definition: runnerDefinitionSchema }).strict();
      const testInput = z.object({ version: z.number().int().positive(), input: z.record(z.string(), z.unknown()) }).strict();
      const controller = new AbortController();
      return {
        tools: [
          { name: 'desktop-runner-read', description: 'Read this container runner and its versioned code before editing.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
          { name: 'desktop-runner-update', description: 'Save a new draft using the current revision. Never builds or publishes.', inputSchema: z.toJSONSchema(update) },
          { name: 'desktop-runner-stage-test', description: 'Build this draft into a container image and execute sample input. Requires approval; never publishes.', inputSchema: z.toJSONSchema(testInput) },
        ],
        systemInstructions: `You are editing container Runner ${id}, displayed version ${displayedVersion ?? 'latest'}, not a Topic. Read its code first. Use desktop-runner-update for drafts. `
          + 'Export module.exports = async function({item,settings,context,...namedConnections}) returning {items:[...]}. '
          + 'Define connections as [{connectionId,parameter}] in the runner definition. Gmail receives accessToken; Working Memory receives create/read/update methods, inboxId and topicTypeId. Never use MCP directly from runners or log/return credentials. '
          + 'Build/test requires approval. Publishing is a manual user action. Do not change published versions or topic lifecycles.',
        requiresConfirmation: name => name === 'desktop-runner-stage-test',
        separateConfirmation: name => name === 'desktop-runner-stage-test',
        deduplicate: () => false, onCancel: () => controller.abort(),
        async callTool(name, args) {
          try {
            if (trusted(event).origin !== origin) throw new Error('Runner environment changed.');
            controller.signal.throwIfAborted();
            if (name === 'desktop-runner-read') {
              const runner = (await readRunner(id)).runner;
              return { ok: true, result: { ...runner, taskId: id, title: runner.name, displayedVersion } };
            }
            if (name === 'desktop-runner-update') {
              const input = update.parse(args);
              const result = await client().client.request({ action: 'runner-save', id, revision: input.expectedRevision, definition: input.definition });
              const runner = result.runners.find(runner => runner.id === id)!;
              return { ok: true, result: { ...runner, taskId: id, title: runner.name } };
            }
            if (name === 'desktop-runner-stage-test') {
              const input = testInput.parse(args);
              await stage(id, input.version);
              return { ok: true, result: { taskId: id, ...await test(id, input.version, input.input, controller.signal) } };
            }
            throw new Error('Unknown Runner tool.');
          } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
        },
      };
    },
  };
}

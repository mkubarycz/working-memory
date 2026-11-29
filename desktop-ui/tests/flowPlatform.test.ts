import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { randomUUID } from 'node:crypto';
import { FlowPlatform } from '../../control-plane/src/flows';
import { loadKinds } from '../../control-plane/src/kinds/loader';
import { openStore, type Store } from '../../control-plane/src/store';
import { FlowPlatformClient } from '../../shared/flowPlatformClient';
import type { FlowLease, FlowOperation, FlowSnapshot } from '../../shared/flows';
import { ContainerRunner } from '../src/main/containerRunner';
import { FlowConnections } from '../src/main/flowConnections';
import { registerFlowPlatform } from '../src/main/flowPlatform';
import { HostTaskCredentialVault } from '../src/main/hostTaskBroker';
import type { HostTaskIpcDependencies } from '../src/main/hostTaskIpc';
import { createGmailFlowFixture } from '../../control-plane/tests/flowConfigFixture';

const stores: Store[] = [], services: Array<ReturnType<typeof registerFlowPlatform>> = [];
const image = `sha256:${'a'.repeat(64)}`;
beforeAll(() => loadKinds());
afterEach(() => {
  services.splice(0).forEach(service => service.stop());
  stores.splice(0).forEach(store => store.close());
  vi.restoreAllMocks(); vi.useRealTimers();
});
function fixture(email = true) {
  vi.useFakeTimers();
  const store = openStore(':memory:'); stores.push(store);
  const platform = new FlowPlatform(store);
  if (email) createGmailFlowFixture(store);
  const created = platform.operate({ action: 'runner-create', definition: {
    name: 'Publish fixture', source: 'module.exports = async () => ({items:[]});', connections: [],
  } }) as FlowSnapshot;
  const runner = created.runners.at(-1)!;
  const operations: FlowOperation[] = [];
  const request = vi.spyOn(FlowPlatformClient.prototype, 'request').mockImplementation(async operation => {
    operations.push(operation);
    const result = platform.operate(operation);
    if (!result || !('flows' in result)) throw new Error('Expected a snapshot operation.');
    return structuredClone(result);
  });
  const build = vi.spyOn(ContainerRunner.prototype, 'stage').mockResolvedValue({ image, logs: 'Actual build logs' });
  const execute = vi.spyOn(ContainerRunner.prototype, 'execute');
  const native = { isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString() };
  const connections = new FlowConnections('/unused-flow-test', native, async () => {});
  const gmail = { id: randomUUID(), name: 'Gmail', clientId: '', authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token', scopes: 'gmail.readonly', connected: false };
  vi.spyOn(connections, 'ensureGmail').mockResolvedValue(gmail);
  vi.spyOn(connections, 'list').mockResolvedValue([gmail]);
  vi.spyOn(connections, 'listAll').mockResolvedValue([gmail]);
  store.createDocument({ kind: 'Connection', id: gmail.id, spec: { name: gmail.name } });
  const vault = new HostTaskCredentialVault(native, 'darwin', '/unused-flow-test');
  let environment = { mcpUrl: 'http://127.0.0.1:3000/mcp', displayName: 'Fixture' };
  vault.setSession('http://127.0.0.1:3000', 'test-owner-credential-00000000000000', Date.now() + 60000);
  vault.setSession('http://127.0.0.1:3001', 'other-owner-credential-0000000000000', Date.now() + 60000);
  const rendererUrl = 'file:///working-memory/renderer/index.html', frame = { url: rendererUrl };
  const window = { webContents: { mainFrame: frame }, isDestroyed: () => false } as BrowserWindow;
  const event = { sender: window.webContents, senderFrame: frame } as IpcMainInvokeEvent;
  type Handler = Parameters<HostTaskIpcDependencies['ipc']['handle']>[1];
  const handlers = new Map<string, Handler>();
  const service = registerFlowPlatform({
    ipc: { handle: (channel, handler) => { handlers.set(channel, handler); } },
    getWindow: () => window, getEnvironment: () => environment, rendererUrl, vault, platform: 'darwin',
    dialog: { showMessageBox: vi.fn(), showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
    connections, provider: () => 'docker',
  });
  services.push(service);
  return { runner, store, connections, platform, operations, build, execute, vault, event, request, handlers,
    changeEnvironment: () => { environment = { ...environment, mcpUrl: 'http://127.0.0.1:3001/mcp' }; },
    publish: (sender = event) => handlers.get('flows:build-publish')!(sender, runner.id, 1) as Promise<FlowSnapshot>,
  };
}
it('builds and publishes the selected version through trusted IPC without executing a sample test', async () => {
  const { runner, publish, build, execute, operations } = fixture();
  const published = (await publish()).runners.find(entry => entry.id === runner.id)!;
  expect(build).toHaveBeenCalledWith(runner.id, runner.versions[0]);
  expect(published.publishedVersion).toBe(1);
  expect(published.versions[0]).toMatchObject({ image, buildLogs: 'Actual build logs' });
  expect(published.versions[0].tested).toBeUndefined();
  expect(execute).not.toHaveBeenCalled();
  expect(operations.some(operation => ['test-claim', 'runner-tested'].includes(operation.action))).toBe(false);
});
it('restricts canonical Connection settings reads to trusted UUID requests in the current environment', async () => {
  const { connections, handlers, event, changeEnvironment } = fixture();
  const read = vi.spyOn(connections, 'readSettings');
  const handler = handlers.get('flows:connection-settings')!;
  await expect(handler({ ...event, senderFrame: null }, randomUUID())).rejects.toThrow('trusted desktop main frame');
  await expect(handler(event, 'not-a-uuid')).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
  read.mockImplementation(async () => {
    changeEnvironment();
    return { id: randomUUID(), name: 'WM', type: 'working-memory', clientId: randomUUID(),
      connected: true, revision: 7, concurrency: 2, minIntervalMs: 100 };
  });
  await expect(handler(event, randomUUID())).rejects.toThrow('Environment changed while loading Connection settings');
});
it('does not install or bootstrap email during first generic runner build, connection listing or dispatcher startup', async () => {
  const { platform, store, connections, runner, handlers, event, operations } = fixture(false);
  const before = store.listDocuments({ limit: 1000 });
  vi.spyOn(FlowPlatformClient.prototype, 'claim').mockImplementation(async () => platform.claim());
  await handlers.get('flows:connections')!(event);
  await handlers.get('flows:runner-connections')!(event);
  await vi.advanceTimersByTimeAsync(4000);
  expect(store.listDocuments({ limit: 1000 })).toEqual(before);
  await handlers.get('flows:stage')!(event, runner.id, 1);
  expect(connections.ensureGmail).not.toHaveBeenCalled();
  expect(operations.some(operation => operation.action === 'gmail-bootstrap')).toBe(false);
  expect(platform.snapshot().flows).toEqual([]);
  expect(platform.snapshot().runners).toHaveLength(1);
  expect(platform.snapshot().topicTypes.some(type => type.label === 'Email')).toBe(false);
});
it('preserves existing email configuration and saved versions during connection listing and dispatcher startup', async () => {
  const { platform, store, connections, handlers, event, operations } = fixture();
  const runner = platform.snapshot().runners[0], version = runner.versions[0];
  platform.operate({ action: 'runner-image', id: runner.id, version: 1, hash: version.hash, image });
  platform.operate({ action: 'runner-publish', id: runner.id, version: 1,
    revision: platform.snapshot().runners.find(value => value.id === runner.id)!.revision });
  const flow = platform.snapshot().flows[0];
  flow.definition.stages[0].settings.query = 'label:custom-user-query';
  flow.definition.stages[0].enabled = false;
  platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
  const before = store.listDocuments({ limit: 1000 });
  vi.spyOn(FlowPlatformClient.prototype, 'claim').mockImplementation(async () => platform.claim());
  await handlers.get('flows:connections')!(event);
  await handlers.get('flows:runner-connections')!(event);
  await vi.advanceTimersByTimeAsync(4000);
  expect(store.listDocuments({ limit: 1000 })).toEqual(before);
  expect(connections.ensureGmail).not.toHaveBeenCalled();
  expect(operations.some(operation => operation.action === 'gmail-bootstrap')).toBe(false);
});
it.each([true, false])('publishes the exact built and tested image without rebuilding (test passed: %s)', async passed => {
  const { runner, platform, handlers, event, publish, build, execute } = fixture();
  vi.spyOn(FlowPlatformClient.prototype, 'claimTest').mockImplementation(async operation => {
    const lease = platform.operate(operation);
    if (!lease || !('runner' in lease) || !('id' in lease)) throw new Error('Expected a test lease.');
    return lease;
  });
  execute.mockResolvedValue(passed ? { result: { items: [] }, logs: 'Actual sample output' }
    : { error: 'Actual sample failure', logs: 'Actual sample output' });
  const built = await handlers.get('flows:stage')!(event, runner.id, 1) as { image: string };
  await handlers.get('flows:test')!(event, runner.id, 1, { item: {}, settings: {} });
  build.mockResolvedValueOnce({ image: `sha256:${'b'.repeat(64)}`, logs: 'Different build' });
  const published = (await publish()).runners.find(entry => entry.id === runner.id)!;
  expect(build).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(execute.mock.calls[0][0].image).toBe(built.image);
  expect(published.publishedVersion).toBe(1);
  expect(published.versions[0]).toMatchObject({ image: built.image, tested: passed, testLogs: 'Actual sample output' });
  if (!passed) expect(published.versions[0].testError).toBe('Actual sample failure');
});
it('publishes a selected historical image with its own parameters, not a newer draft configuration', async () => {
  const { runner, platform, handlers, event, publish, build } = fixture();
  await handlers.get('flows:stage')!(event, runner.id, 1);
  const connectionId = randomUUID();
  platform.operate({ action: 'connection-save', id: connectionId, name: 'New draft account', revision: 0 });
  const current = platform.snapshot().runners.find(entry => entry.id === runner.id)!;
  platform.operate({ action: 'runner-save', id: runner.id, revision: current.revision, definition: {
    ...runner.versions[0].definition, timeoutMs: 61000, description: 'New draft instructions',
    connections: [{ connectionId, parameter: 'account' }],
  } });
  const published = (await publish()).runners.find(entry => entry.id === runner.id)!;
  expect(published.publishedVersion).toBe(1);
  expect(published.versions[0]).toMatchObject({ image, definition: runner.versions[0].definition });
  expect(published.versions[1]).toMatchObject({ image: null, definition: {
    timeoutMs: 61000, description: 'New draft instructions', connections: [{ connectionId, parameter: 'account' }],
  } });
  expect(build).toHaveBeenCalledTimes(1);
});
it('dispatches only one queued item per trusted manual click while automatic runs are off', async () => {
  const { platform, handlers, event, execute } = fixture();
  for (const runner of platform.snapshot().runners) {
    const version = runner.versions[0];
    platform.operate({ action: 'runner-image', id: runner.id, version: 1, hash: version.hash, image });
    platform.operate({ action: 'runner-publish', id: runner.id, version: 1,
      revision: platform.snapshot().runners.find(entry => entry.id === runner.id)!.revision });
  }
  const flow = platform.snapshot().flows[0], [ingest, read] = flow.definition.stages;
  const first = platform.operate({ action: 'process-claim', flowId: flow.id, stageId: ingest.id }) as FlowLease;
  const scan = first.item.payload.indexScan as { id: string; windowStart: number };
  platform.operate({ action: 'complete', id: first.item.id, token: first.token, result: { items: [], indexPage: {
    scanId: scan.id, nextPageToken: null, entries: Array.from({ length: 10 }, (_, index) => ({
      sourceId: `mail-${index}`, sortAt: scan.windowStart + index,
      payload: { sourceId: `mail-${index}` },
    })),
  } } });
  const claims: string[] = [];
  vi.spyOn(FlowPlatformClient.prototype, 'claim').mockImplementation(async () => platform.claim());
  vi.spyOn(FlowPlatformClient.prototype, 'claimStage').mockImplementation(async (flowId, stageId) => {
    const lease = platform.claim({ flowId, stageId })!;
    claims.push(lease.item.id); return lease;
  });
  execute.mockResolvedValue({ result: { items: [] }, logs: '' });
  const process = () => handlers.get('flows:process')!(event, flow.id, read.id);
  const queued = () => platform.snapshot().items.filter(item => item.stageId === read.id && item.state === 'queued');
  expect(queued()).toHaveLength(10);
  await expect(handlers.get('flows:process')!({ ...event, senderFrame: null }, flow.id, read.id)).rejects.toThrow('trusted desktop main frame');
  for (let count = 1; count <= 5; count++) {
    await process();
    await vi.advanceTimersByTimeAsync(4000);
    expect(queued()).toHaveLength(10 - count);
    expect(execute).toHaveBeenCalledTimes(count);
  }
  expect(new Set(claims).size).toBe(5);
  const current = platform.snapshot().flows[0];
  platform.operate({ action: 'flow-save', id: flow.id, revision: current.revision,
    definition: { ...current.definition, enabled: true } });
  await vi.advanceTimersByTimeAsync(12000);
  expect(queued()).toHaveLength(0);
  expect(execute).toHaveBeenCalledTimes(10);
});
it('does not publish a failed build or a malformed image digest', async () => {
  const { runner, publish, platform, build, operations } = fixture();
  build.mockRejectedValueOnce(new Error('Container syntax check failed'));
  await expect(publish()).rejects.toThrow('Container syntax check failed');
  expect(platform.snapshot().runners.find(entry => entry.id === runner.id)?.versions[0].buildError).toContain('syntax check failed');
  build.mockResolvedValueOnce({ image: 'mutable:latest', logs: '' });
  await expect(publish()).rejects.toThrow();
  expect(platform.snapshot().runners.find(entry => entry.id === runner.id)?.publishedVersion).toBeNull();
  expect(operations.some(operation => operation.action === 'runner-publish')).toBe(false);
});
it('fills enabled stage capacity, refills on completion without a stage interval, and stops at empty or disabled queues', async () => {
  const { platform, runner, execute } = fixture();
  platform.operate({ action: 'runner-image', id: runner.id, version: 1, hash: runner.versions[0].hash, image });
  platform.operate({ action: 'runner-publish', id: runner.id, version: 1,
    revision: platform.snapshot().runners.find(entry => entry.id === runner.id)!.revision });
  const flow = platform.snapshot().flows[0], [ingest, read] = flow.definition.stages;
  flow.definition.stages = [ingest, read];
  ingest.runnerId = runner.id; read.runnerId = runner.id; read.next = null;
  read.concurrency = 2; read.minIntervalMs = 3600000; read.enabled = false;
  flow.definition.enabled = true;
  platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
  const batch = platform.claim({ flowId: flow.id, stageId: ingest.id })!;
  platform.operate({ action: 'complete', id: batch.item.id, token: batch.token, result: {
    items: Array.from({ length: 5 }, (_, index) => ({ sourceId: `dispatch-${index}` })),
  } });
  const claim = vi.spyOn(FlowPlatformClient.prototype, 'claim').mockImplementation(async () => platform.claim());
  const finishes: Array<() => void> = [];
  execute.mockImplementation(() => new Promise(resolve => {
    finishes.push(() => resolve({ result: { items: [] }, logs: '' }));
  }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(execute).not.toHaveBeenCalled();
  let saved = platform.snapshot().flows[0]; saved.definition.stages[1].enabled = true;
  platform.operate({ action: 'flow-save', id: flow.id, revision: saved.revision, definition: saved.definition });
  await vi.advanceTimersByTimeAsync(2000);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(platform.snapshot().flowActivity).toBeNull();
  const flush = async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve(); };
  finishes.shift()!(); await flush();
  expect(execute).toHaveBeenCalledTimes(3);
  expect(platform.snapshot({ flowId: flow.id }).flowActivity?.currentlyExecuting).toBe(2);
  saved = platform.snapshot().flows[0]; saved.definition.stages[1].enabled = false;
  platform.operate({ action: 'flow-save', id: flow.id, revision: saved.revision, definition: saved.definition });
  finishes.splice(0).forEach(finish => finish()); await flush();
  expect(execute).toHaveBeenCalledTimes(3);
  saved = platform.snapshot().flows[0]; saved.definition.stages[1].enabled = true;
  platform.operate({ action: 'flow-save', id: flow.id, revision: saved.revision, definition: saved.definition });
  await vi.advanceTimersByTimeAsync(2000);
  expect(execute).toHaveBeenCalledTimes(5);
  finishes.splice(0).forEach(finish => finish()); await flush();
  const calls = claim.mock.calls.length;
  await flush();
  expect(claim).toHaveBeenCalledTimes(calls);
  expect(platform.snapshot({ flowId: flow.id }).flowActivity?.currentlyExecuting).toBe(0);
  expect(platform.snapshot().items.filter(item => item.state === 'queued')).toHaveLength(0);
  expect(execute.mock.calls.every(([version]) => version.image === image)).toBe(true);
});
it('rejects untrusted frames and missing owner sessions before building', async () => {
  const { publish, event, vault, build } = fixture();
  await expect(publish({ ...event, senderFrame: null })).rejects.toThrow('trusted desktop main frame');
  vault.clearSession('http://127.0.0.1:3000');
  await expect(publish()).rejects.toThrow('Sign in');
  expect(build).not.toHaveBeenCalled();
});
it.each(['building', 'image-recorded', 'before-publish'])('does not publish if the environment changes at %s', async phase => {
  const { publish, changeEnvironment, build, operations, request } = fixture();
  const send = request.getMockImplementation()!;
  let recorded = false;
  request.mockImplementation(async operation => {
    const result = await send(operation);
    if (phase === 'image-recorded' && operation.action === 'runner-image'
      || phase === 'before-publish' && recorded && operation.action === 'snapshot') changeEnvironment();
    if (operation.action === 'runner-image') recorded = true;
    return result;
  });
  if (phase === 'building') build.mockImplementationOnce(async () => { changeEnvironment(); return { image, logs: '' }; });
  await expect(publish()).rejects.toThrow('Environment changed');
  expect(operations.some(operation => operation.action === 'runner-publish')).toBe(false);
  if (phase === 'building') expect(recorded).toBe(false);
});

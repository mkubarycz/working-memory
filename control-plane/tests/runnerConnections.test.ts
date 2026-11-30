import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadKinds } from '../src/kinds/loader';
import { openStore, type Store } from '../src/store';
import { startServer } from '../src/server';
import { InstanceIdentity } from '../src/instanceIdentity';
import { InstanceAccess } from '../src/instanceAccess';
import { FlowPlatformClient } from '../../shared/flowPlatformClient';
import { projectRunner } from '../src/flowDocuments';
import { emptyInstancePermissions } from '../src/instancePermissions';
import type { FlowLease, RunnerVersion } from '../../shared/flows';
import type { RunnerConnectionCapability } from '../src/runnerConnectionContract';
import { documentCreationSource } from '../src/flowTemplates';
import { createGmailFlowFixture } from './flowConfigFixture';
import { diagnosticsSchema } from '../src/diagnosticContract';
import { RunnerConnections } from '../src/runnerConnections';
import { HttpDiagnostics } from '../src/diagnostics';
import { InstanceFeatureStore } from '../src/instanceFeatures';

const cleanup: Array<() => Promise<void>> = [];
beforeAll(() => loadKinds());
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.useRealTimers(); vi.restoreAllMocks();
});
const image = 'sha256:' + 'a'.repeat(64);
async function fixture() {
  const store = openStore(':memory:');
  let now = Date.now();
  const identity = new InstanceIdentity(store.db), owner = await identity.initialize('synthetic runner connection fixture password');
  const server = await startServer({ store, port: 0, hostTaskClock: () => now });
  createGmailFlowFixture(store);
  const client = new FlowPlatformClient(`${server.url}/mcp`, owner.token);
  cleanup.push(async () => { await client.dispose(); await server.close(); store.close(); });
  const post = (path: string, token: string, body: unknown) => fetch(server.url + path, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const initial = await client.request({ action: 'snapshot' });
  const gmail = await client.documents.create('Connection', { name: 'Fixture Gmail', oauth: {
    clientId: 'public-id', authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token', scopes: 'https://www.googleapis.com/auth/gmail.readonly',
  } });
  await client.request({ action: 'gmail-bootstrap', connectionId: gmail.metadata.id });
  const before = await client.request({ action: 'snapshot' });
  const connectionId = await client.provisionWorkingMemoryConnection();
  const connection = await client.documents.read('Connection', connectionId);
  const clientId = String((connection.spec.workingMemory as { clientId: string }).clientId);
  const access = new InstanceAccess(store.db, identity, () => now);
  return { store, server, owner, client, initial, before, gmail, connectionId, connection, clientId, access, post,
    tick: (ms: number) => { now += ms; }, now: () => now };
}
async function publish(client: FlowPlatformClient, id: string, version: RunnerVersion) {
  await client.request({ action: 'runner-image', id, version: version.version, hash: version.hash, image });
  const current = projectRunner(await client.documents.read('Runner', id));
  await client.request({ action: 'runner-publish', id, revision: current.revision, version: version.version });
}
const lookupProjection = {
  fields: [{ field: 'topicId' }, { field: 'sourceId' }, { field: 'title' }, { field: 'messageId' },
    { field: 'internalDate', optional: true }],
  reference: { kind: 'Topic', idField: 'topicId' },
};
const lookupDescription = 'Creates the full Markdown document in Working Memory. The stage output projection hands off lookup references only: topicId is the primary Working Memory document UUID; sourceId is the stable routing/deduplication/creation-receipt key, not the Gmail message ID; messageId is the actual Gmail message ID; title is a lookup label; optional internalDate is the email received time in Unix epoch milliseconds. Consumers must read full details from Working Memory by topicId. The compact handoff omits body, headers, labels and other full details; full Markdown remains stored in Working Memory. Triage is an unpublished pass-through placeholder, not a lookup implementation.';
async function job(f: Awaited<ReturnType<typeof fixture>>, sourceId = 'fixture:email', topicTypeId?: string | null,
  options: { settings?: Record<string, unknown>; payload?: Record<string, unknown>; downstream?: boolean; preservePublication?: boolean } = {}) {
  const snapshot = await f.client.request({ action: 'snapshot' });
  const doc = snapshot.runners.find(runner => runner.name === 'Document creation')!;
  if (!options.preservePublication) await publish(f.client, doc.id, doc.versions.at(-1)!);
  const ingress = projectRunner(await f.client.documents.create('Runner', { definition: {
    name: 'Fixture ingress', source: 'module.exports = async () => ({items:[]});', connections: [],
  } }));
  await publish(f.client, ingress.id, ingress.versions[0]);
  const first = randomUUID(), second = randomUUID(), third = randomUUID();
  const topicType = topicTypeId === undefined ? snapshot.topicTypes.find(type => type.label === 'Email')!.id : topicTypeId;
  const flow = await f.client.documents.create('Flow', { definition: { name: 'Disposable test', enabled: false, stages: [
    { id: first, name: 'Fixture ingress', runnerId: ingress.id, next: second, x: 0, y: 0 },
    { id: second, name: 'Document creation', runnerId: doc.id, topicTypeId: topicType,
      settings: options.settings ?? {}, next: options.downstream ? third : null, x: 230, y: 0 },
    ...(options.downstream ? [{ id: third, name: 'Unconfigured sink', runnerId: ingress.id, x: 460, y: 0 }] : []),
  ] } });
  const input = await f.client.claimStage(flow.metadata.id, first);
  await f.client.request({ action: 'complete', id: input.item.id, token: input.token, result: {
    items: [{ sourceId, title: 'A meaningful email subject', body: 'From: fixture@example.invalid\n\nA meaningful message body', ...options.payload }],
  } });
  const lease = await f.client.claimStage(flow.metadata.id, second);
  const issued = await f.client.issueWorkingMemoryConnection({ jobId: lease.item.id, leaseToken: lease.token, connectionId: f.connectionId });
  if (!issued.inboxId) throw new Error('The document creation fixture requires Inbox context.');
  const capability = { ...issued, inboxId: issued.inboxId };
  return { lease, capability, flowId: flow.metadata.id, stageId: second, downstreamId: third };
}
function api(f: Awaited<ReturnType<typeof fixture>>, capability: RunnerConnectionCapability) {
  const call = async (request: Record<string, unknown>) => {
    const response = await f.post(capability.url, capability.credential, { jobId: capability.jobId, request });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  };
  return { ...capability, create: (input: Record<string, unknown>) => call({ operation: 'create', ...input }),
    read: (id: string) => call({ operation: 'read', id }),
    update: (input: Record<string, unknown>) => call({ operation: 'update', ...input }) };
}
async function run(f: Awaited<ReturnType<typeof fixture>>, lease: FlowLease, capability: RunnerConnectionCapability) {
  const module: { exports?: (input: unknown) => Promise<{ items: Array<Record<string, unknown>> }> } = {};
  new Function('module', lease.runner.definition.source)(module);
  const binding = lease.runner.definition.connections!.find(binding => binding.connectionId === capability.id)!;
  return module.exports!({ item: lease.item.payload, [binding.parameter]: api(f, capability) });
}
function emailTopics(store: Store) {
  return store.listDocuments({ kind: 'Topic', limit: 1000 }).filter(topic => topic.spec.title === 'A meaningful email subject');
}

async function runtimeLease(f: Awaited<ReturnType<typeof fixture>>, test: boolean) {
  if (!test) {
    const j = await job(f);
    return { capability: j.capability,
      input: { jobId: j.lease.item.id, leaseToken: j.lease.token, connectionId: f.connectionId, test: false },
      complete: () => f.client.request({ action: 'complete', id: j.lease.item.id, token: j.lease.token, result: { items: [] } }),
      fail: () => f.client.request({ action: 'complete', id: j.lease.item.id, token: j.lease.token, error: 'Synthetic fixture failure' }) };
  }
  const runner = projectRunner(await f.client.documents.create('Runner', { definition: {
    name: 'Disposable lease test', source: 'module.exports = async () => ({items:[]});',
    connections: [{ parameter: 'workingMemory', connectionId: f.connectionId }],
  } }));
  await publish(f.client, runner.id, runner.versions[0]);
  const id = randomUUID(), token = 'c'.repeat(64);
  await f.client.claimTest({ action: 'test-claim', id, token, runnerId: runner.id, version: 1 });
  const input = { jobId: id, leaseToken: token, connectionId: f.connectionId, test: true };
  const release = () => f.client.request({ action: 'test-release', id, token });
  return { input, capability: await f.client.issueWorkingMemoryConnection(input), complete: release, fail: release };
}
async function leaseDiagnostics(f: Awaited<ReturnType<typeof fixture>>) {
  const response = await fetch(`${f.server.url}/identity/v1/diagnostics`, { headers: { Authorization: `Bearer ${f.owner.token}` } });
  expect(response.status).toBe(200);
  return diagnosticsSchema.parse(await response.json());
}

it('exports the actual capability map count through enabled runtime telemetry, including genuine zero and post-cleanup readings', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const nativeFetch = globalThis.fetch, metrics: Array<Array<Record<string, unknown>>> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    if (String(url).startsWith('http://wm-lease-collector.invalid:5080/')) {
      if (String(url).includes('/ingest/metrics/')) metrics.push(JSON.parse(String(options?.body)));
      return Response.json({ code: 200, status: [{ failed: 0 }] });
    }
    return nativeFetch(url, options);
  });
  const f = await fixture();
  const configured = await f.post('/identity/v1/observability', f.owner.token, {
    endpoint: 'http://wm-lease-collector.invalid:5080', uiUrl: 'http://localhost:5080',
    username: 'fixture@localhost.invalid', password: 'synthetic private export password', claimId: randomUUID(),
  });
  expect(configured.status).toBe(200);
  await vi.advanceTimersByTimeAsync(10000);
  expect(metrics).toHaveLength(0);
  expect((await f.post('/features/v4', f.owner.token, { observability: true })).status).toBe(200);
  const reading = () => metrics.at(-1)?.filter(row => String(row.__name__).startsWith('wm_flow_runtime_lease'));
  await vi.advanceTimersByTimeAsync(20000);
  const bootId = (await leaseDiagnostics(f)).bootId;
  expect(reading()).toEqual([
    expect.objectContaining({ __name__: 'wm_flow_runtime_leases', value: 0, instance: bootId, __type__: 'gauge' }),
    expect.objectContaining({ __name__: 'wm_flow_runtime_lease_limit', value: 256, instance: bootId, __type__: 'gauge' }),
  ]);
  const running = await runtimeLease(f, true);
  await vi.advanceTimersByTimeAsync(20000);
  expect(reading()?.[0].value).toBe(1);
  expect((await leaseDiagnostics(f)).flowRuntimeLeases?.count).toBe(1);
  await running.complete();
  await vi.advanceTimersByTimeAsync(30000);
  expect(reading()?.[0].value).toBe(0);
  expect((await leaseDiagnostics(f)).flowRuntimeLeases?.count).toBe(0);
  expect(reading()?.[1].value).toBe(256);
  for (const secret of [running.capability.credential, running.input.leaseToken, running.input.jobId, f.clientId]) {
    expect(JSON.stringify(metrics)).not.toContain(secret);
  }
  expect((await f.post('/features/v4', f.owner.token, { observability: false })).status).toBe(200);
  const exports = metrics.length;
  await vi.advanceTimersByTimeAsync(10000);
  expect(metrics).toHaveLength(exports);
});

it.each([false, true])('enforces exactly 256 entries without issuance pruning, then reclaims terminal %s leases on maintenance', async test => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await fixture();
  await f.client.documents.update('Connection', f.connectionId, f.connection.metadata.resourceVersion, {
    ...f.connection.spec, concurrency: 2,
  });
  const execution = await runtimeLease(f, test);
  for (let i = 1; i < 255; i++) await f.client.issueWorkingMemoryConnection(execution.input);
  const running = await runtimeLease(f, !test);
  expect((await leaseDiagnostics(f)).flowRuntimeLeases).toMatchObject({ count: 256, limit: 256 });
  await execution.complete();
  await expect(f.client.issueWorkingMemoryConnection(running.input)).rejects.toThrow('Too many active');
  const before = await leaseDiagnostics(f);
  expect(before.flowRuntimeLeases?.count).toBe(256);
  const read = vi.spyOn(f.store, 'getDocument');
  f.store.db.exec('PRAGMA query_only=ON');
  vi.advanceTimersByTime(9999);
  expect(read).not.toHaveBeenCalled();
  expect((await leaseDiagnostics(f)).flowRuntimeLeases?.count).toBe(256);
  vi.advanceTimersByTime(1);
  expect(read).not.toHaveBeenCalled();
  f.store.db.exec('PRAGMA query_only=OFF');
  const after = await leaseDiagnostics(f);
  expect(after).toMatchObject({ samples: [], flowRuntimeLeases: { count: 1, limit: 256, maintenanceError: null } });
  expect(after.flowRuntimeLeases?.history.at(-1)?.count).toBe(256);
  expect(await api(f, running.capability).read(running.capability.inboxId!)).toMatchObject({ kind: 'Workstream' });
  expect((await f.post(execution.capability.url, execution.capability.credential, {
    jobId: execution.input.jobId, request: { operation: 'read', id: running.capability.inboxId },
  })).status).toBe(401);
  expect(await f.client.issueWorkingMemoryConnection(running.input)).toMatchObject({ jobId: running.input.jobId });
  for (let i = 2; i < 256; i++) await f.client.issueWorkingMemoryConnection(running.input);
  expect((await leaseDiagnostics(f)).flowRuntimeLeases?.count).toBe(256);
  await expect(f.client.issueWorkingMemoryConnection(running.input)).rejects.toThrow('Too many active');
  const serialized = JSON.stringify(after.flowRuntimeLeases);
  for (const secret of [execution.capability.credential, execution.input.leaseToken, running.capability.credential,
    running.input.leaseToken, running.input.jobId, f.clientId, 'A meaningful message body']) expect(serialized).not.toContain(secret);
});

it.each([
  [false, 'expired'], [true, 'expired'], [false, 'stale'], [true, 'stale'],
  [false, 'missing'], [true, 'missing'], [false, 'failed'], [true, 'failed'],
  [false, 'unbound'], [true, 'unbound'],
] as const)('drops invalid Flow/test=%s %s leases on the timer without issuing again', async (test, reason) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await fixture(), execution = await runtimeLease(f, test);
  const kind = test ? 'Test' : 'Item';
  if (reason === 'expired') f.tick(600000);
  else if (reason === 'missing') f.store.db.prepare('DELETE FROM flow_platform WHERE kind=? AND id=?').run(kind, execution.input.jobId);
  else if (reason === 'failed') await execution.fail();
  else if (reason === 'stale') {
    f.store.db.prepare('UPDATE flow_platform SET body=json_set(body,?,?) WHERE kind=? AND id=?')
      .run(test ? '$.tokenHash' : '$.leaseToken', 'different-token-hash', kind, execution.input.jobId);
  } else {
    const row = f.store.db.prepare(`SELECT json_extract(body,?) AS runnerId, json_extract(body,'$.version') AS version
      FROM flow_platform WHERE kind=? AND id=?`)
      .get(test ? '$.runnerId' : '$.executionStage.runnerId', kind, execution.input.jobId)!;
    f.store.db.prepare("UPDATE resources SET status=json_set(status,?,json('[]')) WHERE id=?")
      .run(`$.versions[${Number(row.version) - 1}].definition.connections`, row.runnerId!);
  }
  expect((await leaseDiagnostics(f)).flowRuntimeLeases?.count).toBe(1);
  f.store.db.exec('PRAGMA query_only=ON');
  vi.advanceTimersByTime(10000);
  f.store.db.exec('PRAGMA query_only=OFF');
  expect((await leaseDiagnostics(f)).flowRuntimeLeases).toMatchObject({ count: 0, limit: 256, maintenanceError: null });
});

it('logs maintenance failures without stopping diagnostics or future cleanup, and clears the dedicated timer on server close', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const store = openStore(':memory:');
  new InstanceFeatureStore(store.db).write({ observability: true });
  const cleanupLease = vi.spyOn(RunnerConnections.prototype, 'cleanup')
    .mockImplementationOnce(() => { throw new Error('synthetic maintenance failure'); });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const server = await startServer({ store, port: 0 });
  cleanup.push(() => store.close());
  const identity = new InstanceIdentity(store.db), owner = await identity.initialize('synthetic maintenance error fixture password');
  const snapshot = async () => diagnosticsSchema.parse(await (await fetch(`${server.url}/identity/v1/diagnostics`, {
    headers: { Authorization: `Bearer ${owner.token}` },
  })).json());
  vi.advanceTimersByTime(10000);
  expect(cleanupLease).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith('[runner-connections] Runtime lease cleanup failed:', expect.any(Error));
  expect((await snapshot()).flowRuntimeLeases).toMatchObject({
    count: 0, maintenanceError: 'Runtime lease cleanup failed. See the backend log.',
  });
  const runtime = vi.spyOn(HttpDiagnostics.prototype, 'sample').mockImplementationOnce(() => { throw new Error('synthetic sampler failure'); });
  vi.advanceTimersByTime(10000);
  expect(cleanupLease).toHaveBeenCalledTimes(2);
  expect(runtime).toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith('[diagnostics] Runtime sampling failed:', expect.any(Error));
  expect((await snapshot()).flowRuntimeLeases?.maintenanceError).toBeNull();
  await server.close();
  vi.advanceTimersByTime(20000);
  expect(cleanupLease).toHaveBeenCalledTimes(2);
});

it('does not prune expired entries while issuing a valid new lease before maintenance', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await fixture(), expired = await runtimeLease(f, true);
  f.tick(600000);
  const running = await runtimeLease(f, false);
  expect((await leaseDiagnostics(f)).flowRuntimeLeases?.count).toBe(2);
  vi.advanceTimersByTime(10000);
  expect((await leaseDiagnostics(f)).flowRuntimeLeases?.count).toBe(1);
  expect(await api(f, running.capability).read(running.capability.inboxId!)).toMatchObject({ kind: 'Workstream' });
  expect((await f.post(expired.capability.url, expired.capability.credential, { jobId: expired.input.jobId,
    request: { operation: 'read', id: running.capability.inboxId } })).status).toBe(401);
});

it.each([true, false])('projects the real creation handoff after storage, preserving source/history and optional date=%s', async withDate => {
  const f = await fixture();
  const before = (await f.client.request({ action: 'snapshot' })).runners.find(runner => runner.name === 'Document creation')!;
  await publish(f.client, before.id, before.versions.at(-1)!);
  // Model an existing authored unbuilt metadata draft, then update description through canonical CRUD.
  const document = await f.client.documents.read('Runner', before.id);
  const draft = before.versions.at(-1)!.definition;
  const authored = await f.client.documents.update('Runner', before.id, document.metadata.resourceVersion, {
    definition: { ...draft, connections: [{ connectionId: f.connectionId, parameter: 'workingMemoryFlows' }], description: 'Existing draft' },
  });
  const existing = projectRunner(authored);
  expect(existing.publishedVersion).toBe(2);
  expect(existing.versions.at(-1)!).toMatchObject({ version: 3, image: null });
  await f.client.documents.update('Runner', before.id, authored.metadata.resourceVersion, {
    definition: { ...existing.versions.at(-1)!.definition, description: lookupDescription },
  });
  const described = projectRunner(await f.client.documents.read('Runner', before.id));
  expect(described.versions.slice(0, existing.versions.length)).toEqual(existing.versions);
  expect(described.publishedVersion).toBe(existing.publishedVersion);
  expect(described.versions.at(-1)!).toMatchObject({ image: null, definition: { source: draft.source, description: lookupDescription } });
  expect(described.versions.every(version => version.definition.source === before.versions[0].definition.source
    || version.definition.source === draft.source)).toBe(true);
  const payload = { messageId: 'gmail-real-id', threadId: 'thread-id', headers: { subject: 'Full subject' },
    labels: ['INBOX'], ...(withDate ? { internalDate: 1764450000123 } : {}) };
  const j = await job(f, 'connection-id:gmail-real-id', undefined, {
    settings: { outputProjection: lookupProjection }, payload, downstream: true, preservePublication: true,
  });
  expect(j.lease.runner.version).toBe(2);
  expect(j.lease.stage.settings.outputProjection).toEqual(lookupProjection);
  expect(j.lease.item.payload.body).toContain('A meaningful message body');
  const output = await run(f, j.lease, j.capability);
  const topic = emailTopics(f.store)[0];
  expect(output.items[0]).toEqual({ ...j.lease.item.payload, topicId: topic.metadata.id });
  await f.client.request({ action: 'complete', id: j.lease.item.id, token: j.lease.token, error: 'Confirmed creation, retry delivery' });
  await f.client.request({ action: 'retry', id: j.lease.item.id });
  const retried = await f.client.claimStage(j.flowId, j.stageId);
  const capability = await f.client.issueWorkingMemoryConnection({ jobId: retried.item.id, leaseToken: retried.token, connectionId: f.connectionId });
  const replay = await run(f, retried, capability);
  expect(replay).toEqual(output);
  expect(emailTopics(f.store)).toHaveLength(1);
  await f.client.request({ action: 'complete', id: retried.item.id, token: retried.token, result: replay });
  const claimed = await f.client.claimStage(j.flowId, j.downstreamId);
  expect(claimed.item.payload).toEqual({
    topicId: topic.metadata.id, sourceId: 'connection-id:gmail-real-id', title: 'A meaningful email subject',
    messageId: 'gmail-real-id', ...(withDate ? { internalDate: 1764450000123 } : {}),
  });
  expect(claimed.item).not.toHaveProperty('documentReferences');
  expect(f.store.getDocument({ id: topic.metadata.id })!.spec.body).toBe(j.lease.item.payload.body);
  const completed = await f.client.request({ action: 'snapshot', flowId: j.flowId, stageId: j.stageId, completed: true });
  expect(completed.items).toHaveLength(1);
  expect(completed.items[0]).toMatchObject({ outputCount: 1, payload: j.lease.item.payload,
    documentReference: { kind: 'Topic', id: topic.metadata.id, title: topic.spec.title } });
  expect(completed.items[0]).not.toHaveProperty('documentReferences');
  const successor = await f.client.request({ action: 'snapshot', flowId: j.flowId, stageId: j.downstreamId });
  expect(successor.items[0].documentReference?.id).toBe(topic.metadata.id);
  expect(projectRunner(await f.client.documents.read('Runner', before.id))).toEqual(described);
});

it('uses captured projection metadata despite live changes and rejects malformed outputs before handoff', async () => {
  const f = await fixture(), j = await job(f, 'fixture:retry-compact', undefined, {
    settings: { outputProjection: lookupProjection }, payload: { messageId: 'gmail-id' }, downstream: true,
  });
  const output = await run(f, j.lease, j.capability), topicId = String(output.items[0].topicId);
  const flow = await f.client.documents.read('Flow', j.flowId);
  const definition = (await f.client.request({ action: 'snapshot' })).flows.find(flow => flow.id === j.flowId)!.definition;
  definition.stages.find(stage => stage.id === j.stageId)!.settings = {};
  await f.client.documents.update('Flow', j.flowId, flow.metadata.resourceVersion, { definition });
  for (const invalid of [{ ...output.items[0], sourceId: 'changed' }, { ...output.items[0], topicId: randomUUID() }]) {
    await expect(f.client.request({ action: 'complete', id: j.lease.item.id, token: j.lease.token, result: { items: [invalid] } })).rejects.toThrow();
  }
  const { messageId: _message, ...missing } = output.items[0];
  await expect(f.client.request({ action: 'complete', id: j.lease.item.id, token: j.lease.token, result: { items: [missing] } }))
    .rejects.toThrow('Required output field');
  await f.client.request({ action: 'complete', id: j.lease.item.id, token: j.lease.token, result: output });
  const downstream = await f.client.claimStage(j.flowId, j.downstreamId);
  expect(downstream.item.payload).toEqual({
    topicId, sourceId: j.lease.item.payload.sourceId, title: j.lease.item.payload.title, messageId: 'gmail-id',
  });
});

it('does not reinterpret an old running claim when projection metadata is added, and resolves its old producer receipt', async () => {
  const f = await fixture(), j = await job(f, 'fixture:old-claim', undefined, { downstream: true });
  const output = await run(f, j.lease, j.capability);
  const flow = await f.client.documents.read('Flow', j.flowId);
  const definition = (await f.client.request({ action: 'snapshot' })).flows.find(flow => flow.id === j.flowId)!.definition;
  definition.stages.find(stage => stage.id === j.stageId)!.settings = { outputProjection: lookupProjection };
  await f.client.documents.update('Flow', j.flowId, flow.metadata.resourceVersion, { definition });
  await f.client.request({ action: 'complete', id: j.lease.item.id, token: j.lease.token, result: output });
  expect((await f.client.claimStage(j.flowId, j.downstreamId)).item.payload).toEqual(output.items[0]);
  const snapshot = () => f.client.request({ action: 'snapshot', flowId: j.flowId, stageId: j.stageId, completed: true });
  const producer = (await snapshot()).items[0];
  expect(producer.payload.topicId).toBeUndefined();
  expect(producer.documentReference?.id).toBe(output.items[0].topicId);
  const row = f.store.db.prepare("SELECT body FROM flow_platform WHERE kind='Item' AND id=?").get(j.lease.item.id)!;
  expect(JSON.parse(String(row.body))).not.toHaveProperty('documentReferences');
  const created = f.store.getDocument({ id: String(output.items[0].topicId) })!;
  f.store.deleteDocument({ id: created.metadata.id, expectedResourceVersion: created.metadata.resourceVersion });
  expect((await snapshot()).items[0].documentReference).toBeUndefined();
  expect(f.store.getDocument({ id: created.metadata.id })).toBeNull();
});

it('explicitly provisions one CRU-only identity and an editable unpublished draft without changing Gmail or flow/queue state', async () => {
  const f = await fixture();
  const after = await f.client.request({ action: 'snapshot' });
  expect(after.flows).toEqual(f.before.flows);
  expect(after.items).toEqual(f.before.items);
  expect(after.queues).toEqual(f.before.queues);
  for (const previous of f.before.runners) {
    const current = after.runners.find(runner => runner.id === previous.id)!;
    expect(current.publishedVersion).toBe(previous.publishedVersion);
    expect(current.versions.slice(0, previous.versions.length)).toEqual(previous.versions);
    if (previous.name === 'Document creation') {
      expect(current.versions.at(-1)!.definition).toMatchObject({ source: documentCreationSource, documentCreation: 'connection',
        connections: [{ connectionId: f.connectionId, parameter: 'workingMemoryFlows' }] });
      expect(current.versions.at(-1)!.image).toBeNull();
    } else expect(current).toEqual(previous);
  }
  expect(await f.client.documents.read('Connection', f.gmail.metadata.id)).toEqual(f.gmail);
  const grant = emptyInstancePermissions();
  grant.content = { create: true, read: true, update: true, delete: false };
  expect(f.access.authenticateClient(f.clientId)?.permissions).toEqual(grant);
  expect(f.access.snapshot(f.owner.token).clients).toHaveLength(1);
  expect(await f.client.provisionWorkingMemoryConnection()).toBe(f.connectionId);
  expect(await f.client.request({ action: 'snapshot' })).toEqual(after);
  expect(f.access.snapshot(f.owner.token).clients).toHaveLength(1);
  expect(JSON.stringify(f.connection)).not.toMatch(/credential|token|secret/i);
  const denied = await f.post('/runner-connections/v1/provision', 'not-an-owner', {});
  expect(denied.status).toBe(401);
});

it('executes existing explicit creation code with the saved stage type, reuses receipts after failure/retry and avoids the legacy hook', async () => {
  const f = await fixture(), first = await job(f);
  const email = f.store.listDocuments({ kind: 'TopicType' }).find(type => type.spec.label === 'Email')!;
  expect(first.capability.topicTypeId).toBe(email.metadata.id);
  expect(first.lease.runner.definition.source).toBe(documentCreationSource);
  const output = await run(f, first.lease, first.capability);
  const created = emailTopics(f.store);
  expect(created).toHaveLength(1);
  expect(created[0].spec).toMatchObject({ title: 'A meaningful email subject', body: 'From: fixture@example.invalid\n\nA meaningful message body',
    topicType: first.capability.topicTypeId, workstreams: [first.capability.inboxId] });
  expect(output.items[0].topicId).toBe(created[0].metadata.id);
  await f.client.request({ action: 'complete', id: first.lease.item.id, token: first.lease.token,
    error: 'Synthetic failure after successful connection create' });
  await f.client.request({ action: 'retry', id: first.lease.item.id });
  const second = await f.client.claimStage(first.flowId, first.stageId);
  const capability = await f.client.issueWorkingMemoryConnection({ jobId: second.item.id, leaseToken: second.token, connectionId: f.connectionId });
  const retried = await run(f, second, capability);
  expect(retried.items[0].topicId).toBe(created[0].metadata.id);
  expect(emailTopics(f.store)).toHaveLength(1);
  await f.client.request({ action: 'complete', id: second.item.id, token: second.token, result: retried });
  expect(emailTopics(f.store)).toHaveLength(1);
  expect((await f.post(capability.url, capability.credential, { jobId: capability.jobId,
    request: { operation: 'read', id: created[0].metadata.id } })).status).toBe(401);
  const legacy = await job(f, 'legacy:email');
  const receipt = `${legacy.flowId}:${legacy.stageId}:legacy:email`;
  const previous = f.store.createDocument({ kind: 'Topic', spec: created[0].spec, labels: { 'wm.flowReceipt': receipt } });
  const reused = await run(f, legacy.lease, legacy.capability);
  expect(reused.items[0].topicId).toBe(previous.metadata.id);
});

it('allows repeated reads and recovery after invalid requests while rejecting wrong jobs, MCP/admin, settings/delete/tools and invalid credentials', async () => {
  const f = await fixture(), j = await job(f), capability = j.capability;
  for (const path of ['/mcp', '/flows/v1', '/identity/v1/access', '/runner-connections/v1/issue']) {
    expect((await f.post(path, capability.credential, { action: 'snapshot' })).status).toBe(401);
  }
  const request = { operation: 'read', id: capability.inboxId };
  expect((await f.post(capability.url, capability.credential, { jobId: randomUUID(), sequence: 0, request })).status).toBe(409);
  expect((await f.post(capability.url, capability.credential, { jobId: randomUUID(), request })).status).toBe(409);
  for (const numbering of [{}, { sequence: 0 }, { sequence: 73 }, { sequence: 0 }, { sequence: 2 }, {}]) {
    const response = await f.post(capability.url, capability.credential, { jobId: capability.jobId, ...numbering, request });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(f.store.getDocument({ id: capability.inboxId }));
  }
  const connectionApi = api(f, capability);
  const restricted = connectionApi;
  await expect(restricted.create({ kind: 'Connection', sourceId: j.lease.item.payload.sourceId, spec: { name: 'Forbidden' } })).rejects.toThrow('Content');
  await expect(restricted.read(capability.topicTypeId!)).rejects.toThrow('Content');
  await expect(restricted.update({ id: f.connectionId, expectedResourceVersion: 1, spec: { name: 'Forbidden' } })).rejects.toThrow('Content');
  expect((await f.post(capability.url, capability.credential, { jobId: capability.jobId,
    request: { operation: 'delete', id: capability.inboxId } })).status).toBe(400);
  expect((await f.post(capability.url, capability.credential, { jobId: capability.jobId, sequence: 0,
    request: { operation: 'tools/call', name: 'ws-flow-operation', arguments: {} } })).status).toBe(400);
  for (const body of [
    { jobId: capability.jobId, request: { operation: 'read', id: 'malformed' } },
    { jobId: capability.jobId, request, unexpected: true },
    { jobId: capability.jobId, sequence: 'not-a-number', request },
  ]) expect((await f.post(capability.url, capability.credential, body)).status).toBe(400);
  expect(await restricted.read(capability.inboxId)).toEqual(f.store.getDocument({ id: capability.inboxId }));
  expect((await f.post(capability.url, 'wmrc_' + 'unknown'.repeat(8), { jobId: capability.jobId, request })).status).toBe(401);
  const runner = (await f.client.request({ action: 'snapshot' })).runners.find(runner => runner.name === 'Triage')!;
  await publish(f.client, runner.id, runner.versions[0]);
  const testId = randomUUID(), testToken = 'a'.repeat(64);
  await f.client.claimTest({ action: 'test-claim', id: testId, token: testToken, runnerId: runner.id, version: 1 });
  await expect(f.client.issueWorkingMemoryConnection({ jobId: testId, leaseToken: testToken, connectionId: f.connectionId, test: true })).rejects.toThrow('not bound');
  await expect(f.client.issueWorkingMemoryConnection({ jobId: j.lease.item.id, leaseToken: 'wrong'.repeat(16), connectionId: f.connectionId })).rejects.toThrow('Invalid runner');
  const grant = f.access.authenticateClient(f.clientId)!.permissions;
  f.access.setPermissions(f.owner.token, f.clientId, 'client', { ...grant, settings: { ...grant.settings, read: true } });
  await expect(restricted.read(capability.inboxId)).rejects.toThrow('grant changed');
  await expect(f.client.provisionWorkingMemoryConnection(true)).rejects.toThrow('changed');
  expect(f.access.authenticateClient(f.clientId)!.permissions.settings.read).toBe(true);
  f.access.setPermissions(f.owner.token, f.clientId, 'client', grant);
  f.store.db.prepare('UPDATE instance_clients SET expires_at=? WHERE id=?').run(f.now() + 10, f.clientId);
  f.tick(11);
  await expect(restricted.read(capability.inboxId)).rejects.toThrow('expired');
  await expect(f.client.provisionWorkingMemoryConnection()).rejects.toThrow('expired');
  expect(await f.client.provisionWorkingMemoryConnection(true)).toBe(f.connectionId);
  expect(f.access.snapshot(f.owner.token).clients).toHaveLength(1);
  await expect(restricted.read(capability.inboxId)).rejects.toThrow('identity changed');
  const newCapability = await f.client.issueWorkingMemoryConnection({ jobId: j.lease.item.id, leaseToken: j.lease.token, connectionId: f.connectionId });
  f.access.revoke(f.owner.token, f.clientId);
  await expect(api(f, newCapability).read(capability.inboxId)).rejects.toThrow('revoked');
  await expect(f.client.provisionWorkingMemoryConnection(true)).rejects.toThrow('Revoked');
  expect(f.access.snapshot(f.owner.token).clients).toHaveLength(1);
  f.tick(600000);
  await expect(connectionApi.read(capability.inboxId)).rejects.toThrow('expired');
});

it.each([false, true])('reuses repeated creates without writes and rejects stale updates, mismatched sources and deleted receipts (legacy numbering=%s)', async legacy => {
  const f = await fixture(), j = await job(f);
  const call = (request: Record<string, unknown>) => f.post(j.capability.url, j.capability.credential,
    { jobId: j.capability.jobId, ...(legacy ? { sequence: 37 } : {}), request });
  const request = { operation: 'create', kind: 'Topic', sourceId: j.lease.item.payload.sourceId,
    spec: { title: 'Repeat-safe content', topicType: j.capability.topicTypeId, workstreams: [j.capability.inboxId] } };
  const response = await call(request);
  expect(response.status).toBe(200);
  const created = await response.json();
  const writes = () => f.store.db.prepare('SELECT total_changes() AS count').get()!.count;
  const afterCreate = writes();
  for (let i = 0; i < 2; i++) {
    const repeated = await call(request);
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual(created);
    expect(writes()).toBe(afterCreate);
  }
  const update = { operation: 'update', id: created.metadata.id, expectedResourceVersion: created.metadata.resourceVersion,
    spec: { body: 'Updated once' } };
  const updated = await call(update);
  expect(updated.status).toBe(200);
  const document = await updated.json();
  const afterUpdate = f.store.db.prepare('SELECT * FROM resources ORDER BY id').all();
  const version = () => f.store.db.prepare("SELECT value FROM store_meta WHERE key='resource_version'").get();
  const afterVersion = version();
  const stale = await call(update);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: expect.stringContaining('Conflict updating document') });
  expect(f.store.db.prepare('SELECT * FROM resources ORDER BY id').all()).toEqual(afterUpdate);
  expect(version()).toEqual(afterVersion);
  const read = await call({ operation: 'read', id: created.metadata.id });
  expect(read.status).toBe(200);
  expect(await read.json()).toEqual(document);
  expect((await call({ ...request, sourceId: 'different:source' })).status).toBe(409);
  expect(f.store.db.prepare('SELECT * FROM resources ORDER BY id').all()).toEqual(afterUpdate);
  expect(f.store.listDocuments({ kind: 'Topic' })).toEqual([document]);
  f.store.deleteDocument({ id: document.metadata.id, expectedResourceVersion: document.metadata.resourceVersion });
  const afterDelete = writes(), deleted = await call(request);
  expect(deleted.status).toBe(409);
  expect(await deleted.json()).toEqual({ error: expect.stringContaining('deleted or different document') });
  expect(writes()).toBe(afterDelete);
  expect(f.store.listDocuments({ kind: 'Topic' })).toEqual([]);
});

it('uses a manually configured non-Email TopicType without restricting the CRU connection to Email', async () => {
  const f = await fixture();
  const email = f.store.listDocuments({ kind: 'TopicType' }).find(type => type.spec.label === 'Email')!;
  const type = f.store.createDocument({ kind: 'TopicType', spec: { ...email.spec, label: 'Fixture Story' } });
  const j = await job(f, 'fixture:story', type.metadata.id);
  const output = await run(f, j.lease, j.capability);
  expect(f.store.getDocument({ id: String(output.items[0].topicId) })?.spec.topicType).toBe(type.metadata.id);
  await f.client.request({ action: 'complete', id: j.lease.item.id, token: j.lease.token, result: output });
});
it.each([false, true])('allows author-selected type and placement with legacy stage metadata absent=%s, reusing the creation receipt', async absent => {
  const f = await fixture(), j = await job(f, 'fixture:authored', absent ? null : undefined);
  const email = f.store.listDocuments({ kind: 'TopicType' }).find(type => type.spec.label === 'Email')!;
  expect(j.capability.topicTypeId).toBe(absent ? undefined : email.metadata.id);
  const type = f.store.createDocument({ kind: 'TopicType', spec: { ...email.spec, label: 'Author-selected Story' } });
  const placement = f.store.createDocument({ kind: 'Workstream', spec: { title: 'Author-selected placement' } });
  const connection = api(f, j.capability);
  const input = { kind: 'Topic', sourceId: j.lease.item.payload.sourceId, spec: {
    title: 'Author-created document', body: 'Created explicitly', topicType: type.metadata.id, workstreams: [placement.metadata.id],
  } };
  const created = await connection.create(input);
  expect(await connection.create(input)).toEqual(created);
  expect(created.spec).toMatchObject({ topicType: type.metadata.id, workstreams: [placement.metadata.id] });
  const updated = await connection.update({ id: created.metadata.id, expectedResourceVersion: created.metadata.resourceVersion,
    spec: { body: 'Partial update retains the author-selected type' } });
  expect(updated.spec).toMatchObject({ topicType: type.metadata.id, workstreams: [placement.metadata.id] });
  const output = { items: [{ ...j.lease.item.payload, topicId: created.metadata.id }] };
  await expect(f.client.request({ action: 'complete', id: j.lease.item.id, token: j.lease.token,
    result: { items: [{ ...j.lease.item.payload, topicId: randomUUID() }] } })).rejects.toThrow('forward');
  await f.client.request({ action: 'complete', id: j.lease.item.id, token: j.lease.token, result: output });
  expect(f.store.listDocuments({ kind: 'Topic' })).toEqual([updated]);
});

it.each([false, true])('rejects omitted TopicType despite sole Topic/Email defaults and saved stage hint absent=%s', async absent => {
  const f = await fixture(), j = await job(f, 'fixture:required-type', absent ? null : undefined);
  expect(f.store.listDocuments({ kind: 'TopicType' }).filter(type => type.spec.label === 'Email')).toHaveLength(1);
  if (!f.store.listDocuments({ kind: 'TopicType' }).some(type => type.spec.label === 'Topic')) {
    f.store.createDocument({ kind: 'TopicType', spec: { label: 'Topic' } });
  }
  expect(f.store.listDocuments({ kind: 'TopicType' }).filter(type => type.spec.label === 'Topic')).toHaveLength(1);
  const before = f.store.db.prepare('SELECT * FROM resources ORDER BY id').all();
  for (const spec of [{ title: 'Missing type' }, { title: 'Undefined type', topicType: undefined }]) {
    const response = await f.post(j.capability.url, j.capability.credential, { jobId: j.capability.jobId,
      request: { operation: 'create', kind: 'Topic', sourceId: j.lease.item.payload.sourceId, spec } });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.stringContaining('spec.topicType') });
    expect(f.store.db.prepare('SELECT * FROM resources ORDER BY id').all()).toEqual(before);
  }
});

it('rejects invalid, missing, wrong-kind and deleted TopicTypes before writes or receipt replay', async () => {
  const f = await fixture(), j = await job(f, 'fixture:type-validation');
  const deleted = f.store.createDocument({ kind: 'TopicType', spec: { label: 'Deleted type' } });
  f.store.deleteDocument({ id: deleted.metadata.id, expectedResourceVersion: deleted.metadata.resourceVersion });
  const invalid = [null, '', ' ', 'Email', 'not-a-uuid', 42, [], {}, randomUUID(), j.capability.inboxId, deleted.metadata.id];
  const input = { kind: 'Topic', sourceId: j.lease.item.payload.sourceId,
    spec: { title: 'Validated explicit creation', topicType: j.capability.topicTypeId } };
  const call = (spec: Record<string, unknown>) => f.post(j.capability.url, j.capability.credential,
    { jobId: j.capability.jobId, request: { operation: 'create', ...input, spec } });
  for (const replay of [false, true]) {
    const before = f.store.db.prepare('SELECT * FROM resources ORDER BY id').all();
    for (const topicType of [...invalid, undefined]) {
      const response = await call({ ...input.spec, topicType });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: expect.stringMatching(/spec\.topicType|Unknown TopicType ID/) });
      expect(f.store.db.prepare('SELECT * FROM resources ORDER BY id').all()).toEqual(before);
    }
    const response = await call(input.spec);
    expect(response.status).toBe(200);
    const created = await response.json();
    expect(created.spec.topicType).toBe(j.capability.topicTypeId);
    const topics = f.store.listDocuments({ kind: 'Topic' });
    expect(topics).toEqual([created]);
    if (replay) expect(f.store.db.prepare('SELECT * FROM resources ORDER BY id').all()).toEqual(before);
  }
});
it('lets an unmarked connected runner explicitly create or simply pass/drop without a required creation receipt', async () => {
  const f = await fixture(), snapshot = await f.client.request({ action: 'snapshot' });
  const email = f.store.getDocument({ id: snapshot.topicTypes.find(type => type.label === 'Email')!.id })!;
  const type = f.store.createDocument({ kind: 'TopicType', spec: { ...email.spec, label: 'Generic authored type' } });
  const runner = projectRunner(await f.client.documents.create('Runner', { definition: {
    name: 'Unmarked authored runner', source: 'module.exports = async ({item}) => ({items:[item]});',
    connections: [{ connectionId: f.connectionId, parameter: 'workingMemoryFlows' }],
  } }));
  await publish(f.client, runner.id, runner.versions[0]);
  const first = randomUUID(), second = randomUUID(), last = randomUUID();
  const flow = await f.client.documents.create('Flow', { definition: { name: 'Generic authored Flow', enabled: false, stages: [
    { id: first, name: 'Input', runnerId: runner.id, next: second, x: 0, y: 0 },
    { id: second, name: 'Pass or drop', runnerId: runner.id, next: last, topicTypeId: email.metadata.id, x: 230, y: 0 },
    { id: last, name: 'Output', runnerId: runner.id, x: 460, y: 0 },
  ] } });
  for (const drop of [false, true]) {
    const payload = { sourceId: `generic:${drop}`, title: 'Pass-through payload' };
    const input = await f.client.claimStage(flow.metadata.id, first);
    await f.client.request({ action: 'complete', id: input.item.id, token: input.token, result: { items: [payload] } });
    const lease = await f.client.claimStage(flow.metadata.id, second);
    if (!drop) {
      const capability = await f.client.issueWorkingMemoryConnection({
        jobId: lease.item.id, leaseToken: lease.token, connectionId: f.connectionId,
      });
      await api(f, capability).create({ kind: 'Topic', sourceId: payload.sourceId,
        spec: { title: 'Explicit generic document', topicType: type.metadata.id, workstreams: [] } });
    }
    await f.client.request({ action: 'complete', id: lease.item.id, token: lease.token, result: { items: drop ? [] : [payload] } });
  }
  const output = await f.client.request({ action: 'snapshot', flowId: flow.metadata.id, stageId: last });
  expect(output.items.map(item => item.payload)).toEqual([{ sourceId: 'generic:false', title: 'Pass-through payload' }]);
  const topics = f.store.listDocuments({ kind: 'Topic' });
  expect(topics).toHaveLength(1);
  expect(topics[0].spec.topicType).toBe(type.metadata.id);
});

it('allows manually bound Content read/update/non-Topic creates without any TopicTypes', async () => {
  const f = await fixture();
  const existing = f.store.createDocument({ kind: 'Topic', spec: {
    title: 'Existing typed content', topicType: f.store.listDocuments({ kind: 'TopicType' })[0].metadata.id,
  } });
  for (const flow of f.store.listDocuments({ kind: 'Flow' })) {
    f.store.deleteDocument({ id: flow.metadata.id, expectedResourceVersion: flow.metadata.resourceVersion });
  }
  for (const type of f.store.listDocuments({ kind: 'TopicType' })) {
    f.store.deleteDocument({ id: type.metadata.id, expectedResourceVersion: type.metadata.resourceVersion });
  }
  expect(f.store.listDocuments({ kind: 'TopicType' })).toHaveLength(0);
  const runner = projectRunner(await f.client.documents.create('Runner', { definition: {
    name: 'Generic Content access', source: 'module.exports = async () => ({items:[]});',
    connections: [{ parameter: 'workingMemory', connectionId: f.connectionId }],
  } }));
  await publish(f.client, runner.id, runner.versions[0]);
  const id = randomUUID(), token = 'b'.repeat(64);
  await f.client.claimTest({ action: 'test-claim', id, token, runnerId: runner.id, version: 1 });
  const capability = await f.client.issueWorkingMemoryConnection({
    jobId: id, leaseToken: token, connectionId: f.connectionId, test: true, sourceId: 'fixture:content',
  });
  expect(capability.topicTypeId).toBeUndefined();
  const connection = api(f, capability);
  expect(await connection.read(existing.metadata.id)).toEqual(existing);
  const created = await connection.create({ kind: 'Workstream', sourceId: 'fixture:content', spec: { title: 'Fixture Content' } });
  expect((await connection.read(created.metadata.id)).spec.title).toBe('Fixture Content');
  expect((await connection.update({ id: created.metadata.id, expectedResourceVersion: created.metadata.resourceVersion,
    spec: { title: 'Updated through the named connection' } })).spec.title).toBe('Updated through the named connection');
});

it('recovers an interrupted approval and reuses the same persisted connection/client/draft after server and store reopen', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-runner-connection-reopen-')), file = join(directory, 'store.sqlite');
  let store = openStore(file);
  const identity = new InstanceIdentity(store.db), owner = await identity.initialize('synthetic persisted runner connection password');
  const pending = store.createDocument({ kind: 'Connection', spec: { name: 'Working Memory', workingMemory: {} } });
  const id = new InstanceAccess(store.db, identity).approveRunnerClient(owner.token, pending.metadata.id);
  let server = await startServer({ port: 0, store });
  let client = new FlowPlatformClient(`${server.url}/mcp`, owner.token);
  try {
    expect(await client.provisionWorkingMemoryConnection()).toBe(pending.metadata.id);
    const connection = await client.documents.read('Connection', pending.metadata.id);
    expect(connection.spec.workingMemory).toEqual({ clientId: id });
    const snapshot = await client.request({ action: 'snapshot' });
    await client.dispose(); await server.close(); store.close();
    store = openStore(file); server = await startServer({ port: 0, store });
    client = new FlowPlatformClient(`${server.url}/mcp`, owner.token);
    expect(await client.documents.read('Connection', pending.metadata.id)).toEqual(connection);
    expect(await client.provisionWorkingMemoryConnection()).toBe(pending.metadata.id);
    expect(await client.request({ action: 'snapshot' })).toEqual(snapshot);
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM instance_clients').get()!.count).toBe(1);
  } finally {
    await client.dispose(); await server.close(); store.close(); await rm(directory, { recursive: true, force: true });
  }
});

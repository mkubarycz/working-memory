import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { loadKinds } from '../src/kinds/loader';
import { openStore, type Store, type DocumentChange } from '../src/store';
import { startServer } from '../src/server';
import { InstanceIdentity } from '../src/instanceIdentity';
import { InstanceAccess } from '../src/instanceAccess';
import { FlowPlatform } from '../src/flows';
import { definitionHash, projectFlow, projectRunner } from '../src/flowDocuments';
import { ControlPlaneClient, type DocumentEnvelope } from '../../shared/controlPlaneClient';
import { FlowDocumentClient } from '../../shared/flowDocumentClient';
import { FlowPlatformClient } from '../../shared/flowPlatformClient';
import { defaultInstancePermissions, emptyInstancePermissions } from '../src/instancePermissions';

const cleanup: Array<() => Promise<void>> = [];
beforeAll(() => loadKinds());
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const definition = { name: 'Synthetic runner', description: '', source: 'module.exports = async () => ({ items: [] });',
  timeoutMs: 30000, connections: [] };
const oauth = { clientId: 'public-client-id', authorizationUrl: 'https://provider.example.invalid/authorize',
  tokenUrl: 'https://provider.example.invalid/token', scopes: 'mail.read' };
async function fixture() {
  const store = openStore(':memory:');
  const identity = new InstanceIdentity(store.db), owner = await identity.initialize('synthetic document model owner password');
  const server = await startServer({ port: 0, store });
  cleanup.push(async () => { await server.close(); store.close(); });
  const client = new ControlPlaneClient({ resolveUrl: () => `${server.url}/mcp`, getToken: () => owner.token });
  cleanup.push(() => client.dispose());
  const documents = new FlowDocumentClient(client);
  const call = async (name: string, args: Record<string, unknown>, success = true) => {
    const result = await client.callTool(name, args);
    expect(result.ok).toBe(success);
    return result;
  };
  return { store, identity, owner, server, client, documents, call };
}
function flowSpec(runnerId: string, connectionId: string | null = null) {
  return { definition: { name: 'Synthetic flow', enabled: false, stages: [{ id: randomUUID(), name: 'Ingest',
    runnerId, connectionId, next: null, topicTypeId: null, settings: {}, concurrency: 1, minIntervalMs: 0,
    ingestIntervalSeconds: 0, x: 80, y: 80 }] } };
}

it('publishes owner MCP Connection imports only after commit and watches revisions reused after rollback', async () => {
  const f = await fixture();
  const existing = await f.documents.create('Connection', { name: 'Existing mail' });
  const conflict = f.store.createDocument({ kind: 'Workstream', spec: { title: 'Conflicting ID' } });
  const version = f.store.getResourceVersion();
  const changed = vi.fn((_changes: DocumentChange[]) => f.store.db.isTransaction);
  f.store.onDocumentsChanged(changed);
  const reader = new ControlPlaneClient({ resolveUrl: () => `${f.server.url}/mcp`, getToken: () => f.owner.token });
  cleanup.push(() => reader.dispose());
  const controller = new AbortController();
  const notices: Array<{ resourceVersion: number; changes: Array<{ id: string; resourceVersion: number }> }> = [];
  const watching = reader.watchDocumentChanges(notice => notices.push(notice), controller.signal)
    .catch(error => { if (error.name !== 'AbortError') throw error; });
  const id = randomUUID();
  const connections = [
    { id, name: 'New mail', ...oauth, connected: true },
    { id: existing.metadata.id, name: 'Existing mail', ...oauth, connected: true },
  ];
  try {
    await vi.waitFor(() => expect(notices).toHaveLength(1));
    await f.call('ws-connection-import', {
      connections: [...connections, { id: conflict.metadata.id, name: 'Conflict', ...oauth, connected: false }],
    }, false);
    expect(changed).not.toHaveBeenCalled();
    expect(f.store.getResourceVersion()).toBe(version);
    expect(f.store.getDocument({ id })).toBeNull();
    expect(f.store.getDocument({ id: existing.metadata.id })).toEqual(existing);
    expect(f.store.db.prepare("SELECT name FROM resource_migrations WHERE name LIKE 'connection-import:%'").all()).toEqual([]);
    const feed = await fetch(`${f.server.url}/changes`, { headers: { Authorization: `Bearer ${f.owner.token}` } });
    expect(await feed.json()).toEqual({ resourceVersion: version, reset: true, changes: [] });

    await f.call('ws-connection-import', { connections });
    expect(changed).toHaveBeenCalledTimes(1);
    const committed = [
      { id, kind: 'Connection', resourceVersion: version + 1, deleted: false },
      { id: existing.metadata.id, kind: 'Connection', resourceVersion: version + 2, deleted: false },
      { id: existing.metadata.id, kind: 'Connection', resourceVersion: version + 3, deleted: false },
    ];
    expect(changed.mock.calls[0][0]).toEqual(committed);
    expect(changed.mock.results.map(result => result.value)).toEqual([false]);
    await vi.waitFor(() => expect(notices).toHaveLength(2));
    expect(notices[1]).toEqual({ resourceVersion: version + 3, reset: false, changes: committed });
    expect(f.store.getDocument({ id: existing.metadata.id })).toMatchObject({
      metadata: { resourceVersion: version + 3 }, spec: { oauth }, status: { connected: true },
    });
    expect(f.store.db.prepare("SELECT name FROM resource_migrations WHERE name LIKE 'connection-import:%'").all()).toHaveLength(2);
    await f.call('ws-connection-import', { connections });
    expect(changed).toHaveBeenCalledTimes(1);
  } finally {
    controller.abort();
    await watching;
  }
});

it('uses real kind MCP CRUD and generic CRUD with identical reference, CAS, publication and deletion rules', async () => {
  const f = await fixture();
  const connection = await f.documents.create('Connection', { name: 'Mail', oauth });
  const bound = { ...definition, connections: [{ connectionId: connection.metadata.id, parameter: 'mail' }] };
  const runner = await f.documents.create('Runner', { definition: bound });
  const flow = await f.documents.create('Flow', flowSpec(runner.metadata.id));
  const genericCreated = await f.client.createDocument({ kind: 'Runner', spec: { definition } });
  if (!genericCreated.document) throw new Error(genericCreated.error ?? 'Generic Runner creation failed.');
  expect(projectRunner(genericCreated.document).versions).toHaveLength(1);
  await f.call('wm-document-delete', { id: genericCreated.document.metadata.id });
  expect(f.store.db.prepare("SELECT COUNT(*) AS count FROM flow_platform WHERE kind IN ('Flow','Runner','Connection')").get()!.count).toBe(0);
  expect((await f.documents.read('Runner', runner.metadata.id)).status.versions).toEqual(projectRunner(runner).versions);
  const generic = await f.call('wm-document-read', { id: connection.metadata.id });
  expect(generic.ok && generic.result).toMatchObject({ documents: [connection] });
  await f.call('ws-runner-create', { spec: { definition: { ...definition,
    connections: [{ connectionId: randomUUID(), parameter: 'missing' }] } } }, false);
  await f.call('wm-document-create', { kind: 'Flow', spec: flowSpec(randomUUID()) }, false);
  await f.call('ws-flow-update', { id: flow.metadata.id, expectedResourceVersion: flow.metadata.resourceVersion,
    spec: flowSpec(randomUUID()) }, false);
  const saved = await f.documents.update('Runner', runner.metadata.id, runner.metadata.resourceVersion,
    { definition: { ...bound, name: 'Renamed runner' } });
  expect(projectRunner(saved).versions).toHaveLength(2);
  expect(projectRunner(saved).versions[0]).toEqual(projectRunner(runner).versions[0]);
  await f.call('wm-document-update', { id: runner.metadata.id, expectedResourceVersion: runner.metadata.resourceVersion,
    spec: { definition: bound } }, false);
  await f.call('wm-document-update', { id: runner.metadata.id, expectedResourceVersion: saved.metadata.resourceVersion,
    spec: { publishedVersion: 1 } }, false);
  const runtime = new FlowPlatform(f.store), first = projectRunner(saved).versions[0];
  runtime.operate({ action: 'runner-image', id: runner.metadata.id, version: 1,
    hash: first.hash, image: 'sha256:' + 'a'.repeat(64) });
  const built = await f.documents.read('Runner', runner.metadata.id);
  await f.call('wm-document-update', { id: runner.metadata.id, expectedResourceVersion: built.metadata.resourceVersion,
    spec: { publishedVersion: 1 } });
  await expect(f.documents.delete('Runner', runner.metadata.id, (await f.documents.read('Runner', runner.metadata.id)).metadata.resourceVersion))
    .rejects.toThrow('still references');
  await f.call('wm-document-delete', { id: connection.metadata.id }, false);
  await f.documents.delete('Flow', flow.metadata.id, flow.metadata.resourceVersion);
  expect((await f.documents.list('Flow')).some(document => document.metadata.id === flow.metadata.id)).toBe(false);
  const currentRunner = await f.documents.read('Runner', runner.metadata.id);
  await f.documents.delete('Runner', runner.metadata.id, currentRunner.metadata.resourceVersion);
  await f.call('wm-document-delete', { id: connection.metadata.id, expectedResourceVersion: connection.metadata.resourceVersion - 1 }, false);
  await f.documents.delete('Connection', connection.metadata.id, connection.metadata.resourceVersion);
  await f.call('wm-document-delete', { id: runner.metadata.id, restore: true }, false);
});

it('does not recreate starter configuration after deleting the last Flow through MCP', async () => {
  const f = await fixture();
  const runner = await f.documents.create('Runner', { definition });
  const flow = await f.documents.create('Flow', flowSpec(runner.metadata.id));
  await f.documents.delete('Flow', flow.metadata.id, flow.metadata.resourceVersion);

  const snapshot = await f.documents.operation({ action: 'snapshot' });
  expect(snapshot.flows).toEqual([]);
  expect(snapshot.runners.map(runner => runner.id)).toEqual([runner.metadata.id]);
  expect(await f.documents.list('Flow')).toEqual([]);
});

it('protects the captured Runner of an ordinary running job after its stage is reassigned', async () => {
  const f = await fixture();
  const platform = new FlowPlatformClient(`${f.server.url}/mcp`, f.owner.token);
  cleanup.push(() => platform.dispose());
  const runner = await f.documents.create('Runner', { definition });
  const version = projectRunner(runner).versions[0];
  await platform.request({ action: 'runner-image', id: runner.metadata.id, version: 1,
    hash: version.hash, image: 'sha256:' + 'e'.repeat(64) });
  const built = await f.documents.read('Runner', runner.metadata.id);
  await platform.request({ action: 'runner-publish', id: runner.metadata.id,
    revision: built.metadata.resourceVersion, version: 1 });
  const flow = await f.documents.create('Flow', flowSpec(runner.metadata.id));
  const stage = projectFlow(flow).definition.stages[0];
  const lease = await platform.claimStage(flow.metadata.id, stage.id);
  const replacement = await f.documents.create('Runner', { definition: { ...definition, name: 'Replacement' } });
  await f.documents.update('Flow', flow.metadata.id, flow.metadata.resourceVersion, {
    definition: { ...projectFlow(flow).definition, stages: [{ ...stage, runnerId: replacement.metadata.id }] },
  });
  const captured = f.store.db.prepare("SELECT body FROM flow_platform WHERE kind='Item' AND id=?").get(lease.item.id);
  const current = await f.documents.read('Runner', runner.metadata.id);
  await expect(f.documents.delete('Runner', runner.metadata.id, current.metadata.resourceVersion))
    .rejects.toThrow('Pending captured flow items');
  expect(f.store.db.prepare("SELECT body FROM flow_platform WHERE kind='Item' AND id=?").get(lease.item.id)).toEqual(captured);
  expect((await platform.request({ action: 'snapshot' })).items.find(item => item.id === lease.item.id)?.state).toBe('running');
  await platform.request({ action: 'complete', id: lease.item.id, token: lease.token, result: { items: [] } });
  await f.documents.delete('Runner', runner.metadata.id, current.metadata.resourceVersion);
  expect((await platform.request({ action: 'snapshot' })).items.find(item => item.id === lease.item.id)?.state).toBe('succeeded');
});

it('keeps fresh discovery, snapshots, dispatcher claims and WM approval free of email setup', async () => {
  const f = await fixture();
  const platform = new FlowPlatformClient(`${f.server.url}/mcp`, f.owner.token);
  cleanup.push(() => platform.dispose());
  const before = f.store.listDocuments({ limit: 1000 });
  for (let count = 0; count < 2; count++) {
    expect((await f.documents.operation({ action: 'snapshot' })).flows).toEqual([]);
    expect((await f.documents.operation({ action: 'snapshot' })).runners).toEqual([]);
    expect(await f.documents.list('Connection')).toEqual([]);
    await f.call('wm-document-read', {});
    expect(await platform.claim()).toBeNull();
  }
  expect(f.store.listDocuments({ limit: 1000 })).toEqual(before);
  const id = await platform.provisionWorkingMemoryConnection();
  const approved = await platform.request({ action: 'snapshot' });
  expect(approved.flows).toEqual([]);
  expect(approved.runners).toEqual([]);
  expect(approved.connections.map(connection => connection.id)).toEqual([id]);
  expect(approved.topicTypes.some(type => type.label === 'Email')).toBe(false);
  const created = await platform.request({ action: 'flow-create' });
  expect(created.flows).toHaveLength(1);
  expect(created.flows[0].definition).toMatchObject({ name: 'Untitled flow', enabled: false,
    stages: [{ name: 'Ingest', topicTypeId: null, connectionId: null, ingestIntervalSeconds: 0 }] });
  expect(created.runners).toHaveLength(1);
  expect(created.runners[0]).toMatchObject({ publishedVersion: null, versions: [{ image: null }] });
  expect(created.runners[0].versions[0].definition.source).not.toMatch(/gmail/i);
});

it.each(['queued', 'running', 'quarantined'] as const)('refuses canonical Flow deletion with %s work without changing the flow or work', async state => {
  const f = await fixture();
  const platform = new FlowPlatformClient(`${f.server.url}/mcp`, f.owner.token);
  cleanup.push(() => platform.dispose());
  const runner = await f.documents.create('Runner', { definition });
  const version = projectRunner(runner).versions[0];
  await platform.request({ action: 'runner-image', id: runner.metadata.id, version: 1,
    hash: version.hash, image: 'sha256:' + 'c'.repeat(64) });
  const current = await f.documents.read('Runner', runner.metadata.id);
  await platform.request({ action: 'runner-publish', id: current.metadata.id, revision: current.metadata.resourceVersion, version: 1 });
  const flow = await f.documents.create('Flow', flowSpec(runner.metadata.id));
  await platform.request({ action: 'enqueue', id: flow.metadata.id });
  if (state !== 'queued') {
    const lease = await platform.claimStage(flow.metadata.id, projectFlow(flow).definition.stages[0].id);
    if (state === 'quarantined') await platform.request({ action: 'complete', id: lease.item.id, token: lease.token,
      error: 'Disposable fixture failure', logs: '' });
  }
  const before = await platform.request({ action: 'snapshot' });
  await expect(f.documents.delete('Flow', flow.metadata.id, flow.metadata.resourceVersion)).rejects.toThrow('pending flow items');
  expect(await f.documents.read('Flow', flow.metadata.id)).toEqual(flow);
  expect(await platform.request({ action: 'snapshot' })).toEqual(before);
});

it('uses CAS for Flow deletion and retains completed history and saved runner images without resurrection', async () => {
  const f = await fixture();
  const platform = new FlowPlatformClient(`${f.server.url}/mcp`, f.owner.token);
  cleanup.push(() => platform.dispose());
  const connection = await f.documents.create('Connection', { name: 'Retained connection', oauth });
  const runner = await f.documents.create('Runner', { definition });
  const version = projectRunner(runner).versions[0];
  await platform.request({ action: 'runner-image', id: runner.metadata.id, version: 1,
    hash: version.hash, image: 'sha256:' + 'd'.repeat(64) });
  const current = await f.documents.read('Runner', runner.metadata.id);
  await platform.request({ action: 'runner-publish', id: current.metadata.id, revision: current.metadata.resourceVersion, version: 1 });
  const flow = await f.documents.create('Flow', flowSpec(runner.metadata.id));
  const definitionWithHistory = projectFlow(flow).definition;
  const nextStage = randomUUID();
  definitionWithHistory.stages[0].next = nextStage;
  const { ingestIntervalSeconds: _timer, ...downstreamStage } = definitionWithHistory.stages[0];
  definitionWithHistory.stages.push({ ...downstreamStage, id: nextStage, name: 'Deduplication',
    next: null, deduplicateBySourceId: true });
  const updated = await f.documents.update('Flow', flow.metadata.id, flow.metadata.resourceVersion,
    { definition: { ...definitionWithHistory, name: 'Updated flow' } });
  await expect(f.documents.delete('Flow', flow.metadata.id, flow.metadata.resourceVersion)).rejects.toThrow();
  const lease = await platform.claimStage(flow.metadata.id, projectFlow(flow).definition.stages[0].id);
  await platform.request({ action: 'complete', id: lease.item.id, token: lease.token,
    result: { items: [{ sourceId: 'retained-source' }], nextCursor: 'retained-cursor' }, logs: 'Retained log' });
  const downstream = await platform.claimStage(flow.metadata.id, nextStage);
  await platform.request({ action: 'complete', id: downstream.item.id, token: downstream.token,
    result: { items: [] }, logs: 'Retained downstream log' });
  const before = await platform.request({ action: 'snapshot' });
  const history = () => ({
    platform: f.store.db.prepare('SELECT * FROM flow_platform ORDER BY kind,id').all(),
    receipts: f.store.db.prepare('SELECT * FROM flow_receipts ORDER BY flow_id,stage_id,source_id').all(),
    index: f.store.db.prepare('SELECT * FROM flow_ingest_index ORDER BY flow_id,stage_id,source_id').all(),
  });
  const retainedHistory = history();
  expect(retainedHistory.receipts).toHaveLength(1);
  expect(retainedHistory.platform.some(row => row.kind === 'Cursor')).toBe(true);
  const savedRunner = await f.documents.read('Runner', runner.metadata.id);
  await f.documents.delete('Flow', flow.metadata.id, updated.metadata.resourceVersion);
  const after = new FlowPlatform(f.store).snapshot();
  expect(after.flows).toEqual([]);
  expect(after.items).toEqual(before.items);
  expect(after.queues).toEqual(before.queues);
  expect(history()).toEqual(retainedHistory);
  expect(await f.documents.read('Runner', runner.metadata.id)).toEqual(savedRunner);
  expect(await f.documents.read('Connection', connection.metadata.id)).toEqual(connection);
  expect((await platform.request({ action: 'snapshot' })).flows).toEqual([]);
});

it('rejects credentials and status injection and keeps operational configuration actions owner-only', async () => {
  const f = await fixture();
  await f.call('ws-connection-create', { spec: { name: 'Unsafe', oauth: { ...oauth, clientSecret: 'synthetic-secret' } } }, false);
  await f.call('wm-document-create', { kind: 'Connection', spec: { name: 'Unsafe', refreshToken: 'synthetic-refresh' } }, false);
  const connection = await f.documents.create('Connection', { name: 'Private configuration', oauth });
  await f.call('wm-document-update', { id: connection.metadata.id, expectedResourceVersion: connection.metadata.resourceVersion,
    status: { connected: true }, spec: {} }, false);
  const access = new InstanceAccess(f.store.db, f.identity);
  const request = access.request({ label: 'Synthetic member', access: 'write', refresh: false }, '', 'test');
  access.decide(f.owner.token, request.requestId, true);
  const issued = access.claim(request.requestId, request.requestSecret);
  if (!('token' in issued)) throw new Error('Member credential not issued.');
  const member = new ControlPlaneClient({ resolveUrl: () => `${f.server.url}/mcp`, getToken: () => issued.token });
  cleanup.push(() => member.dispose());
  for (const [name, args] of [
    ['ws-flow-operation', { action: 'snapshot' }],
    ['ws-connection-import', { connections: [] }],
    ['ws-connection-auth-state', { id: connection.metadata.id, expectedResourceVersion: connection.metadata.resourceVersion, connected: true }],
  ] as const) expect((await member.callTool(name, args)).ok).toBe(false);
  const broad = await member.callTool('wm-document-read', {});
  expect(broad.ok).toBe(true);
  expect(JSON.stringify(broad)).toContain(connection.metadata.id);
  expect(JSON.stringify(f.store.listDocuments({ kind: 'Connection' }))).not.toMatch(/synthetic-secret|synthetic-refresh/);
});

it.each(['Flow', 'Runner', 'Connection'] as const)(
  'honors scoped Settings CRUD, discovery and live revocation for %s through real MCP',
  async kind => {
    const f = await fixture();
    const dependency = await f.documents.create('Runner', { definition });
    const spec = kind === 'Flow' ? flowSpec(dependency.metadata.id)
      : kind === 'Runner' ? { definition } : { name: 'Scoped connection', oauth };
    const document = await f.documents.create(kind, spec);
    const access = new InstanceAccess(f.store.db, f.identity);
    const request = access.request({ label: 'Scoped configuration client', access: 'write', refresh: false }, '', 'test');
    const permissions = defaultInstancePermissions('write');
    permissions.settings = emptyInstancePermissions().settings;
    access.setPermissions(f.owner.token, request.requestId, 'request', permissions);
    access.decide(f.owner.token, request.requestId, true);
    const issued = access.claim(request.requestId, request.requestSecret);
    if (!('token' in issued)) throw new Error('Client credential not issued.');
    const client = new ControlPlaneClient({ resolveUrl: () => `${f.server.url}/mcp`, getToken: () => issued.token });
    cleanup.push(() => client.dispose());
    const documents = new FlowDocumentClient(client);
    const named = (operation: string, args: Record<string, unknown>) =>
      client.callTool(`ws-${kind.toLowerCase()}-${operation}`, args);
    const id = document.metadata.id;
    expect((await named('read', { id })).ok).toBe(false);
    const pending = access.snapshot(f.owner.token).requests;
    expect(pending).toHaveLength(1);
    expect(pending[0].permissions).toEqual({
      ...emptyInstancePermissions(), settings: { ...emptyInstancePermissions().settings, read: true },
    });
    const hidden = await client.callTool('wm-document-read', {});
    expect(hidden.ok).toBe(true);
    expect(JSON.stringify(hidden)).not.toContain(id);
    access.decide(f.owner.token, String(pending[0].id), true);
    permissions.settings.read = true;
    expect(await documents.read(kind, id)).toEqual(document);
    expect((await documents.list(kind)).map(value => value.metadata.id)).toContain(id);
    expect(JSON.stringify(await client.callTool('wm-document-read', {}))).toContain(id);
    expect((await client.callTool('wm-document-read', { id })).ok).toBe(true);
    for (const operation of ['create', 'update', 'delete'] as const) {
      const args = operation === 'create' ? { spec } : operation === 'update'
        ? { id, expectedResourceVersion: document.metadata.resourceVersion, spec }
        : { id, expectedResourceVersion: document.metadata.resourceVersion };
      expect((await named(operation, args)).ok).toBe(false);
      expect((await client.callTool(`wm-document-${operation}`, { ...args, kind })).ok).toBe(false);
    }
    permissions.settings.create = true;
    access.setPermissions(f.owner.token, issued.clientId, 'client', permissions);
    const created = await documents.create(kind, spec);
    const genericCreated = await client.callTool('wm-document-create', { kind, spec });
    expect(genericCreated.ok).toBe(true);
    permissions.settings.create = false;
    permissions.settings.update = true;
    access.setPermissions(f.owner.token, issued.clientId, 'client', permissions);
    const updated = await documents.update(kind, created.metadata.id, created.metadata.resourceVersion, spec);
    expect((await client.callTool('wm-document-update', {
      id, expectedResourceVersion: document.metadata.resourceVersion, spec,
    })).ok).toBe(true);
    permissions.settings.update = false;
    permissions.settings.delete = true;
    access.setPermissions(f.owner.token, issued.clientId, 'client', permissions);
    await documents.delete(kind, updated.metadata.id, updated.metadata.resourceVersion);
    expect((await client.callTool('wm-document-delete', {
      id, expectedResourceVersion: f.store.getDocument({ id })!.metadata.resourceVersion,
    })).ok).toBe(true);
    permissions.settings.read = false;
    access.setPermissions(f.owner.token, issued.clientId, 'client', permissions);
    expect((await named('read', {})).ok).toBe(false);
    expect((await client.callTool('wm-document-read', { id: dependency.metadata.id })).ok).toBe(false);
    expect(JSON.stringify(await client.callTool('wm-document-read', {}))).not.toContain(dependency.metadata.id);
  },
);

it('makes typed UI draft/publish operations use MCP documents and preserves captured versions and dispatch deduplication', async () => {
  const f = await fixture(), ui = new FlowPlatformClient(`${f.server.url}/mcp`, f.owner.token);
  cleanup.push(() => ui.dispose());
  const runner = await f.documents.create('Runner', { definition });
  let snapshot = await ui.request({ action: 'runner-save', id: runner.metadata.id, revision: runner.metadata.resourceVersion,
    definition: { ...definition, name: 'UI saved draft' } });
  const saved = snapshot.runners.find(value => value.id === runner.metadata.id)!;
  expect(saved.versions).toHaveLength(2);
  expect((await f.documents.read('Runner', runner.metadata.id)).spec.definition).toMatchObject({ name: 'UI saved draft' });
  const version = saved.versions[1];
  await ui.request({ action: 'runner-image', id: runner.metadata.id, version: 2, hash: version.hash, image: 'sha256:' + 'b'.repeat(64) });
  snapshot = await ui.request({ action: 'snapshot' });
  await ui.request({ action: 'runner-publish', id: runner.metadata.id, version: 2,
    revision: snapshot.runners.find(value => value.id === runner.metadata.id)!.revision });
  const spec = flowSpec(runner.metadata.id), ingest = spec.definition.stages[0];
  const dedup = { ...ingest, id: randomUUID(), name: 'Dedup', deduplicateBySourceId: true, ingestIntervalSeconds: undefined };
  const read = { ...dedup, id: randomUUID(), name: 'Read', deduplicateBySourceId: false };
  ingest.next = dedup.id; dedup.next = read.id;
  spec.definition.stages.push(dedup, read);
  const flow = await f.documents.create('Flow', spec), runtime = new FlowPlatform(f.store);
  const lease = runtime.claim({ flowId: flow.metadata.id, stageId: ingest.id })!;
  const current = await f.documents.read('Runner', runner.metadata.id);
  await f.documents.update('Runner', runner.metadata.id, current.metadata.resourceVersion, { definition: { ...definition, name: 'Later draft' } });
  expect(lease.runner.hash).toBe(version.hash);
  await ui.request({ action: 'complete', id: lease.item.id, token: lease.token,
    result: { items: [{ sourceId: 'synthetic-mail' }, { sourceId: 'synthetic-mail' }] } });
  expect(runtime.snapshot({ flowId: flow.metadata.id, stageId: dedup.id }).items).toHaveLength(1);
  expect(runtime.snapshot({ flowId: flow.metadata.id, stageId: dedup.id, deadLetterQueue: 'Duplicates' }).items).toHaveLength(1);
  await f.call('wm-document-delete', { id: flow.metadata.id }, false);
  await f.call('wm-document-update', { id: flow.metadata.id, expectedResourceVersion: flow.metadata.resourceVersion,
    spec: { definition: { ...spec.definition, stages: [ingest] } } }, false);
});

it('imports legacy resource configuration atomically on disk reopen, preserving IDs, publication, settings and operational rows', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-flow-documents-')), file = join(directory, 'store.sqlite');
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  let store = openStore(file);
  new FlowPlatform(store);
  const connectionId = randomUUID(), runnerId = randomUUID(), flowId = randomUUID();
  const bound = { ...definition, connections: [{ connectionId, parameter: 'mail' }] };
  const legacyRunner = { id: runnerId, revision: 7, name: bound.name, publishedVersion: 1,
    versions: [{ version: 1, definition: bound, hash: definitionHash(bound), image: 'sha256:' + 'c'.repeat(64) }] };
  const legacyFlow = { id: flowId, revision: 9, ...flowSpec(runnerId, connectionId) };
  store.db.prepare("DELETE FROM resource_migrations WHERE name='flow-documents'").run();
  const insert = store.db.prepare('INSERT INTO flow_platform(kind,id,body) VALUES(?,?,?)');
  insert.run('Connection', connectionId, JSON.stringify({ id: connectionId, revision: 3, name: 'Mail', concurrency: 2, minIntervalMs: 123 }));
  insert.run('Runner', runnerId, JSON.stringify(legacyRunner));
  insert.run('Flow', flowId, JSON.stringify(legacyFlow));
  insert.run('IngestCheckpoint', flowId, JSON.stringify({ id: flowId, acceptedCount: 12 }));
  store.db.prepare('INSERT INTO flow_receipts VALUES(?,?,?)').run(flowId, legacyFlow.definition.stages[0].id, 'synthetic-receipt');
  store.close();
  store = openStore(file);
  expect(projectRunner(store.getDocument({ id: runnerId })!).versions).toEqual(legacyRunner.versions);
  expect(projectRunner(store.getDocument({ id: runnerId })!).publishedVersion).toBe(1);
  expect(projectFlow(store.getDocument({ id: flowId })!).definition).toEqual(legacyFlow.definition);
  const before = store.listDocuments({ kinds: ['Flow', 'Runner', 'Connection'] });
  const operational = store.db.prepare("SELECT body FROM flow_platform WHERE kind='IngestCheckpoint'").all();
  const receipts = store.db.prepare('SELECT * FROM flow_receipts').all();
  store.close(); store = openStore(file);
  expect(store.listDocuments({ kinds: ['Flow', 'Runner', 'Connection'] })).toEqual(before);
  expect(store.db.prepare("SELECT body FROM flow_platform WHERE kind='IngestCheckpoint'").all()).toEqual(operational);
  expect(store.db.prepare('SELECT * FROM flow_receipts').all()).toEqual(receipts);
  store.close();
  const db = new DatabaseSync(file);
  db.prepare("DELETE FROM resource_migrations WHERE name='flow-documents'").run();
  db.close();
  expect(() => openStore(file)).toThrow('conflicting import');
  const unchanged = new DatabaseSync(file);
  expect(unchanged.prepare("SELECT COUNT(*) AS count FROM resource_migrations WHERE name='flow-documents'").get()!.count).toBe(0);
  expect(unchanged.prepare("SELECT COUNT(*) AS count FROM resources WHERE kind IN ('Flow','Runner','Connection')").get()!.count).toBe(3);
  unchanged.close();
});

it('fails malformed resource imports visibly without importing earlier rows or reactivating configuration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-flow-import-bad-')), file = join(directory, 'store.sqlite');
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const store = openStore(file); new FlowPlatform(store);
  store.db.prepare("DELETE FROM resource_migrations WHERE name='flow-documents'").run();
  const id = randomUUID();
  store.db.prepare("INSERT INTO flow_platform VALUES('Connection',?,?)").run(id, JSON.stringify({ id, revision: 1, name: 'Valid first', concurrency: 1, minIntervalMs: 0 }));
  store.db.prepare("INSERT INTO flow_platform VALUES('Runner',?,?)").run(randomUUID(), JSON.stringify({ versions: 'malformed' }));
  store.close();
  expect(() => openStore(file)).toThrow('Flow document migration failed');
  const db = new DatabaseSync(file);
  expect(db.prepare("SELECT COUNT(*) AS count FROM resources WHERE kind='Connection'").get()!.count).toBe(0);
  db.close();
});

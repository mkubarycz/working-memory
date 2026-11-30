import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { loadKinds } from '../src/kinds/loader';
import { openStore, type Store } from '../src/store';
import { FlowPlatform } from '../src/flows';
import { createGmailFlowFixture, writeFlowConfigFixture } from './flowConfigFixture';
import { InstanceIdentity } from '../src/instanceIdentity';
import { startServer, type RunningServer } from '../src/server';
import type { FlowLease, FlowSnapshot, Runner, RunnerTestLease } from '../src/flowPolicy';
import { createHash, randomUUID } from 'node:crypto';
import { legacyGmailSource, legacyGmailListSource, gmailSource, gmailIndexedSource, gmailReadSource, passThroughSource } from '../src/flowTemplates';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const stores: Store[] = [], servers: RunningServer[] = [];
beforeAll(() => loadKinds());
afterEach(async () => { await Promise.all(servers.splice(0).map(server => server.close())); stores.splice(0).forEach(store => store.close()); });
function fixture(automatic = true, filename = ':memory:') {
  const store = openStore(filename); stores.push(store);
  let now = Date.now();
  const platform = new FlowPlatform(store, () => now);
  createGmailFlowFixture(store);
  const initial = platform.snapshot().runners[0];
  // Generic queue tests use the direct contract; indexed scans have dedicated tests.
  initial.versions[0].definition = { ...initial.versions[0].definition, source: gmailSource, ingestMode: 'direct' };
  initial.versions[0].hash = createHash('sha256').update(JSON.stringify(initial.versions[0].definition)).digest('hex');
  writeFlowConfigFixture(store, 'Runner', JSON.stringify(initial));
  const snapshot = () => platform.operate({ action: 'snapshot' }) as FlowSnapshot;
  if (automatic) {
    const flow = snapshot().flows[0];
    platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision,
      definition: { ...flow.definition, enabled: true } });
  }
  const publish = (runner: Runner) => {
    const version = runner.versions.at(-1)!;
    const image = `sha256:${String(version.version).repeat(64).slice(0, 64)}`;
    platform.operate({ action: 'runner-image', id: runner.id, version: version.version, hash: version.hash, image });
    platform.operate({ action: 'runner-publish', id: runner.id, version: version.version,
      revision: snapshot().runners.find(item => item.id === runner.id)!.revision });
  };
  return { store, platform, snapshot, publish, advance: (ms: number) => now += ms };
}
function activationFixture(filename = ':memory:') {
  const f = fixture(false, filename), flow = f.snapshot().flows[0], [list, dedup, read, junk] = flow.definition.stages;
  const connectionId = randomUUID();
  f.platform.operate({ action: 'connection-save', id: connectionId, name: 'Synthetic Gmail', revision: 0, concurrency: 1, minIntervalMs: 0 });
  const save = (runnerId: string, source: string, indexed = false) => {
    const runner = f.snapshot().runners.find(runner => runner.id === runnerId)!;
    f.platform.operate({ action: 'runner-save', id: runner.id, revision: runner.revision, definition: {
      ...runner.versions.at(-1)!.definition, source, ingestMode: indexed ? 'indexed' : 'direct',
      connections: [{ connectionId, parameter: 'gmail' }],
    } });
  };
  save(list.runnerId, legacyGmailListSource); save(list.runnerId, legacyGmailListSource);
  f.publish(f.snapshot().runners.find(runner => runner.id === list.runnerId)!);
  save(list.runnerId, gmailIndexedSource, true);
  const listing = f.snapshot().runners.find(runner => runner.id === list.runnerId)!;
  const version = listing.versions.at(-1)!;
  f.platform.operate({ action: 'runner-image', id: listing.id, version: version.version, hash: version.hash, image: 'sha256:' + '4'.repeat(64) });
  save(read.runnerId, gmailReadSource);
  for (const id of [read.runnerId, dedup.runnerId, junk.runnerId]) f.publish(f.snapshot().runners.find(runner => runner.id === id)!);
  list.settings = { query: 'in:inbox', lookbackDays: 14, batchSize: 2, pageSize: 25 };
  list.next = read.id; read.next = dedup.id; dedup.next = junk.id;
  dedup.deduplicateBySourceId = false;
  flow.definition.stages.splice(1, 2, read, dedup);
  f.platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
  const current = f.snapshot(), expected = (id: string) => {
    const runner = current.runners.find(runner => runner.id === id)!;
    const version = runner.versions.find(version => version.version === runner.publishedVersion)!;
    return { version: version.version, hash: version.hash };
  };
  const runner = current.runners.find(runner => runner.id === list.runnerId)!;
  const draft = runner.versions.at(-1)!;
  const operation = { action: 'gmail-activate' as const, flowId: flow.id, revision: current.flows[0].revision,
    listStageId: list.id, readStageId: read.id, dedupStageId: dedup.id,
    listing: { runnerRevision: runner.revision, version: draft.version, hash: draft.hash, image: draft.image! },
    read: expected(read.runnerId), dedup: expected(dedup.runnerId) };
  return { ...f, flow: current.flows[0], list, read, dedup, junk, connectionId, operation };
}

it('validates generic projection declarations and output IDs through production completion, retaining compact references across reopen', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-projected-reference-')), filename = join(directory, 'store.sqlite');
  const f = fixture(false, filename);
  let store = f.store, platform = f.platform;
  try {
    const flow = f.snapshot().flows[0], [ingest, stage] = flow.definition.stages;
    f.publish(f.snapshot().runners.find(runner => runner.id === ingest.runnerId)!);
    f.publish(f.snapshot().runners.find(runner => runner.id === stage.runnerId)!);
    const document = store.createDocument({ kind: 'Workstream', spec: { title: 'Generic stored document' },
      labels: { 'wm.runnerReceipt': `${flow.id}:${stage.id}:fixture:generic` } });
    const projection = { fields: [{ field: 'sourceId' }, { field: 'documentId' }, { field: 'title' }],
      reference: { kind: 'Workstream', idField: 'documentId' } };
    const save = (value: unknown) => platform.operate({ action: 'flow-save', id: flow.id,
      revision: platform.snapshot().flows[0].revision, definition: { ...flow.definition,
        stages: flow.definition.stages.map(candidate => candidate.id === stage.id
          ? { ...candidate, settings: { outputProjection: value } } : candidate) } });
    for (const invalid of [null, { fields: [] }, { ...projection, fields: [{ field: 'sourceId' }] },
      { ...projection, fields: [...projection.fields, { field: 'title' }] },
      { ...projection, fields: [{ field: '__proto__' }] },
      { ...projection, reference: { kind: 'Workstream', idField: 'documentId', extra: true } }]) {
      expect(() => save(invalid)).toThrow();
    }
    save(projection);
    const payload = { sourceId: 'fixture:generic', documentId: document.metadata.id, title: 'Lookup label', fullBody: 'Not forwarded' };
    const input = platform.operate({ action: 'process-claim', flowId: flow.id, stageId: ingest.id }) as FlowLease;
    platform.operate({ action: 'complete', id: input.item.id, token: input.token, result: { items: [payload] } });
    const lease = platform.operate({ action: 'process-claim', flowId: flow.id, stageId: stage.id }) as FlowLease;
    const complete = (output: Record<string, unknown>) => platform.operate({
      action: 'complete', id: lease.item.id, token: lease.token, result: { items: [output] },
    });
    for (const badId of ['not-an-id', randomUUID(), f.snapshot().topicTypes[0].id]) {
      expect(() => complete({ ...payload, documentId: badId })).toThrow(/reference/i);
      expect(platform.snapshot({ flowId: flow.id, stageId: stage.next! }).items).toHaveLength(0);
    }
    const liveFlow = store.getDocument({ kind: 'Flow', id: flow.id })!;
    expect(() => store.updateDocument({ id: liveFlow.metadata.id, expectedResourceVersion: liveFlow.metadata.resourceVersion,
      spec: { definition: { ...flow.definition, stages: flow.definition.stages.map(candidate => candidate.id === stage.id
        ? { ...candidate, settings: { outputProjection: { ...projection, fields: [] } } } : candidate) } } })).toThrow();
    const deleting = store.createDocument({ kind: 'Workstream', spec: { title: 'Deleted output target' } });
    store.deleteDocument({ id: deleting.metadata.id, expectedResourceVersion: deleting.metadata.resourceVersion });
    expect(() => complete({ ...payload, documentId: deleting.metadata.id })).toThrow('existing document');
    complete(payload);
    const producer = platform.snapshot({ flowId: flow.id, stageId: stage.id, completed: true }).items[0];
    expect(producer).toMatchObject({ outputCount: 1, documentReference: { kind: 'Workstream', id: document.metadata.id, title: document.spec.title } });
    const successor = platform.snapshot({ flowId: flow.id, stageId: stage.next! }).items[0];
    expect(successor.payload).toEqual({ sourceId: payload.sourceId, documentId: document.metadata.id, title: payload.title });
    const row = store.db.prepare("SELECT body FROM flow_platform WHERE kind='Item' AND id=?").get(producer.id)!;
    expect(JSON.parse(String(row.body))).not.toHaveProperty('documentReferences');
    stores.splice(stores.indexOf(store), 1); store.close();
    store = openStore(filename); stores.push(store); platform = new FlowPlatform(store);
    expect(platform.snapshot({ flowId: flow.id, stageId: stage.id, completed: true }).items[0]).toEqual(producer);
    expect(platform.snapshot({ flowId: flow.id, stageId: stage.next! }).items[0]).toEqual(successor);
    expect(() => platform.operate({ action: 'complete', id: lease.item.id, token: lease.token, result: { items: [payload] } })).toThrow('lease');
    const restored = store.getDocument({ id: document.metadata.id })!;
    store.deleteDocument({ id: restored.metadata.id, expectedResourceVersion: restored.metadata.resourceVersion });
    expect(platform.snapshot({ flowId: flow.id, stageId: stage.id, completed: true }).items[0].documentReference).toBeUndefined();
    expect(store.getDocument({ id: deleting.metadata.id })).toBeNull();
  } finally {
    stores.splice(stores.indexOf(store), 1); store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('batch-resolves historical producer receipts and valid Topic references, omitting missing, invalid and ambiguous links', () => {
  const { store, platform, snapshot } = fixture(false), flow = snapshot().flows[0], stage = flow.definition.stages[0];
  const topicType = snapshot().topicTypes[0].id;
  const first = store.createDocument({ kind: 'Topic', spec: { title: 'Stored topic', body: 'Full Markdown must not be loaded',
    topicType, workstreams: [] }, labels: { 'wm.flowReceipt': `${flow.id}:${stage.id}:old:topic` } });
  const other = store.createDocument({ kind: 'Workstream', spec: { title: 'Other Content' },
    labels: { 'wm.runnerReceipt': `${flow.id}:${stage.id}:old:other` } });
  const add = (sourceId: string, payload: Record<string, unknown> = {}) => {
    const id = randomUUID();
    store.db.prepare("INSERT INTO flow_platform VALUES('Item',?,?)").run(id, JSON.stringify({
      id, flowId: flow.id, stageId: stage.id, state: 'succeeded', payload: { sourceId, title: 'Input title', ...payload },
      runId: randomUUID(), version: null, image: null, logs: '', error: null, bugId: null, createdAt: Date.now(), outputCount: 1,
    }));
    return id;
  };
  const topicRow = add('old:topic'), genericRow = add('old:other'), inputReference = add('incoming', { topicId: first.metadata.id });
  const ambiguous = add('old:other', { topicId: first.metadata.id });
  const missing = add('missing', { topicId: randomUUID() }), malformed = add('invalid', { topicId: 'not-a-uuid' });
  const wrongKind = add('wrong-kind', { topicId: other.metadata.id });
  const before = store.db.prepare("SELECT body FROM flow_platform WHERE kind='Item' ORDER BY id").all();
  const getDocument = store.getDocument.bind(store);
  const fullBodyReads = vi.spyOn(store, 'getDocument').mockImplementation(input => {
    if ([first.metadata.id, other.metadata.id].includes(input.id)) throw new Error('Queue must not read full Content bodies.');
    return getDocument(input);
  });
  const items = platform.snapshot({ flowId: flow.id, stageId: stage.id, completed: true }).items;
  expect(items.find(item => item.id === topicRow)?.documentReference).toEqual({ kind: 'Topic', id: first.metadata.id, title: first.spec.title });
  expect(items.find(item => item.id === genericRow)?.documentReference).toEqual({ kind: 'Workstream', id: other.metadata.id, title: other.spec.title });
  expect(items.find(item => item.id === inputReference)?.documentReference?.id).toBe(first.metadata.id);
  for (const id of [ambiguous, missing, malformed, wrongKind]) expect(items.find(item => item.id === id)?.documentReference).toBeUndefined();
  expect(store.db.prepare("SELECT body FROM flow_platform WHERE kind='Item' ORDER BY id").all()).toEqual(before);
  expect(platform.snapshot({ flowId: flow.id, stageId: stage.id, completed: true, offset: 5 }).items).toHaveLength(2);
  fullBodyReads.mockRestore();
});

it.each(['sourceId', 'topicId'])('rejects a projection that drops the existing %s protocol field', field => {
  const { platform, snapshot, publish } = fixture(false), flow = snapshot().flows[0], stage = flow.definition.stages[0];
  publish(snapshot().runners.find(runner => runner.id === stage.runnerId)!);
  stage.settings = { outputProjection: { fields: [{ field: 'title' }] } };
  platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
  const lease = platform.operate({ action: 'process-claim', flowId: flow.id, stageId: stage.id }) as FlowLease;
  expect(() => platform.operate({ action: 'complete', id: lease.item.id, token: lease.token, result: {
    items: [{ title: 'Lookup', [field]: field === 'topicId' ? randomUUID() : 'stable-source' }],
  } })).toThrow(`must preserve ${field}`);
  expect(platform.snapshot({ flowId: flow.id, stageId: stage.next! }).items).toHaveLength(0);
});

it('atomically activates the existing Gmail flow through owner HTTP, preserving queued reads, post-read jobs and historical acceptance across restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-gmail-activate-')), filename = join(directory, 'store.sqlite');
  const f = activationFixture(filename);
  let store = f.store, platform = f.platform;
  let server: RunningServer | undefined;
  try {
    const owner = await new InstanceIdentity(store.db).initialize('synthetic activation owner password');
    server = await startServer({ port: 0, store });
    const request = async (operation: unknown, expectedStatus = 200, token = owner.token) => {
      const response = await fetch(`${server!.url}/flows/v1`, { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(operation) });
      expect(response.status).toBe(expectedStatus);
      return response.json() as Promise<FlowSnapshot>;
    };
    const claim = (stageId: string) => platform.operate({ action: 'process-claim', flowId: f.flow.id, stageId }) as FlowLease;
    const old = (id: string) => ({ sourceId: `${f.connectionId}:${id}`, messageId: id, title: `Title ${id}` });
    const ingest = claim(f.list.id);
    platform.operate({ action: 'complete', id: ingest.item.id, token: ingest.token, result: { items: [old('read-done'), old('read-waiting')] } });
    const read = claim(f.read.id), readPayload = { ...read.item.payload, body: 'Already fetched body' };
    platform.operate({ action: 'complete', id: read.item.id, token: read.token, result: { items: [readPayload] } });
    const checkpoint = { id: f.flow.id, acceptedCount: 3, lastSourceId: 'other-account:shared', lastSortAt: 123, scanId: randomUUID() };
    store.db.prepare('INSERT INTO flow_receipts VALUES(?,?,?)').run(f.flow.id, f.read.id, 'other-account:shared');
    store.db.prepare("INSERT INTO flow_platform VALUES('IngestCheckpoint',?,?)").run(f.flow.id, JSON.stringify(checkpoint));
    const pendingRead = platform.snapshot({ flowId: f.flow.id, stageId: f.read.id }).items[0];
    const pendingDedup = platform.snapshot({ flowId: f.flow.id, stageId: f.dedup.id }).items[0];
    const queues = () => store.db.prepare('SELECT * FROM execution_queue_entries ORDER BY queue_key,job_id').all();
    const beforeQueues = queues(), beforeRunners = platform.snapshot().runners, beforeFlow = platform.snapshot().flows[0];
    await request(f.operation, 401, 'not-owner');
    const proof = await request({ action: 'gmail-activation-inspect', flowId: f.flow.id });
    expect(proof.gmailActivation?.stages[0]).toMatchObject({ publishedVersion: 3,
      versions: expect.arrayContaining([{ version: 4, hash: f.operation.listing.hash, image: f.operation.listing.image,
        hashMatchesDefinition: true, template: 'indexed-subject-list' }]) });
    await request(f.operation);
    const activated = platform.snapshot().flows[0];
    expect(activated.definition.stages.map(stage => stage.id)).toEqual([f.list.id, f.dedup.id, f.read.id, ...beforeFlow.definition.stages.slice(3).map(stage => stage.id)]);
    expect(activated.definition.enabled).toBe(false);
    expect(activated.definition.stages[0]).toEqual({ ...beforeFlow.definition.stages[0], next: f.dedup.id });
    expect(activated.definition.stages[1]).toEqual({ ...beforeFlow.definition.stages[2], next: f.read.id, deduplicateBySourceId: true });
    expect(activated.definition.stages[2]).toEqual({ ...beforeFlow.definition.stages[1], next: f.junk.id });
    expect(activated.definition.stages.slice(3)).toEqual(beforeFlow.definition.stages.slice(3));
    expect(queues()).toEqual(beforeQueues);
    expect(platform.snapshot({ flowId: f.flow.id, stageId: f.read.id }).items[0]).toEqual(pendingRead);
    expect(platform.snapshot({ flowId: f.flow.id, stageId: f.dedup.id }).items[0]).toEqual(pendingDedup);
    expect(JSON.parse(String(store.db.prepare("SELECT body FROM flow_platform WHERE kind='IngestCheckpoint' AND id=?").get(f.flow.id)!.body))).toEqual(checkpoint);
    expect(store.db.prepare('SELECT source_id FROM flow_receipts WHERE flow_id=? AND stage_id=? ORDER BY source_id').all(f.flow.id, f.dedup.id))
      .toEqual(store.db.prepare('SELECT source_id FROM flow_receipts WHERE flow_id=? AND stage_id=? ORDER BY source_id').all(f.flow.id, f.read.id));
    expect(platform.snapshot().runners.filter(runner => runner.id !== f.list.runnerId)).toEqual(beforeRunners.filter(runner => runner.id !== f.list.runnerId));
    await server.close(); server = undefined;
    stores.splice(stores.indexOf(store), 1); store.close();
    store = openStore(filename); stores.push(store); platform = new FlowPlatform(store);
    server = await startServer({ port: 0, store });
    const persisted = platform.snapshot().flows[0];
    await request(f.operation);
    expect(platform.snapshot().flows[0]).toEqual(persisted);
    const legacyDedup = claim(f.dedup.id);
    expect(legacyDedup.item.id).toBe(pendingDedup.id);
    expect(legacyDedup.stage.next).toBe(f.junk.id);
    expect(legacyDedup.stage.deduplicateBySourceId).toBe(false);
    platform.operate({ action: 'complete', id: legacyDedup.item.id, token: legacyDedup.token, error: 'Synthetic transient pass-through failure' });
    platform.operate({ action: 'retry', id: legacyDedup.item.id });
    const retry = claim(f.dedup.id);
    expect(retry.stage.next).toBe(f.junk.id);
    platform.operate({ action: 'complete', id: retry.item.id, token: retry.token, result: { items: [retry.item.payload] } });
    expect(platform.snapshot({ flowId: f.flow.id, stageId: f.junk.id }).items[0].payload).toEqual(readPayload);
    expect(platform.snapshot({ flowId: f.flow.id, stageId: f.read.id }).items.map(item => item.id)).toEqual([pendingRead.id]);
    const newIngest = claim(f.list.id), scan = newIngest.item.payload.indexScan as { id: string; windowStart: number };
    expect(newIngest.runner.version).toBe(4);
    const payloads = [old('read-done'), old('read-waiting'),
      { ...old('shared'), sourceId: 'other-account:shared' }, old('shared'), old('unknown')]
      .map(payload => payload.sourceId === pendingRead.payload.sourceId ? { ...payload, title: 'Metadata Subject before body read' } : payload);
    platform.operate({ action: 'complete', id: newIngest.item.id, token: newIngest.token, result: { items: [], indexPage: {
      scanId: scan.id, nextPageToken: null, entries: payloads.map((payload, index) => ({ sourceId: payload.sourceId, payload, sortAt: scan.windowStart + 1000 + index })),
    } } });
    const unique = platform.snapshot({ flowId: f.flow.id, stageId: f.dedup.id }).items;
    expect(unique.map(item => item.payload.sourceId).sort()).toEqual([old('shared').sourceId, old('unknown').sourceId].sort());
    expect(platform.snapshot({ flowId: f.flow.id }).ingestCheckpoint?.acceptedCount).toBe(5);
    expect(platform.snapshot({ flowId: f.flow.id, stageId: f.dedup.id, deadLetterQueue: 'Duplicates' }).items).toHaveLength(3);
    expect(platform.snapshot({ flowId: f.flow.id, stageId: f.read.id }).items[0]).toMatchObject({
      id: pendingRead.id, payload: { title: 'Metadata Subject before body read' },
    });
    expect(platform.snapshot({ flowId: f.flow.id, stageId: f.read.id }).items[0].payload.body).toBeUndefined();
    expect(platform.snapshot({ flowId: f.flow.id, stageId: f.dedup.id, deadLetterQueue: 'Duplicates' }).items
      .find(item => item.payload.sourceId === pendingRead.payload.sourceId)?.duplicateOf).toBe(pendingRead.id);
    for (let index = 0; index < 2; index++) {
      const dedup = claim(f.dedup.id);
      expect(dedup.stage.next).toBe(f.read.id);
      platform.operate({ action: 'complete', id: dedup.item.id, token: dedup.token, result: { items: [dedup.item.payload] } });
    }
    expect(platform.snapshot({ flowId: f.flow.id, stageId: f.read.id }).items).toHaveLength(3);
  } finally {
    if (server) await server.close();
    stores.splice(stores.indexOf(store), 1); store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('rejects stale, enabled, executing and custom activations and rolls back queued routes and receipts on a late failure', () => {
  const f = activationFixture(), { store, platform } = f;
  const dump = () => ({ rows: store.db.prepare('SELECT kind,id,body FROM flow_platform ORDER BY kind,id').all(),
    receipts: store.db.prepare('SELECT * FROM flow_receipts ORDER BY flow_id,stage_id,source_id').all() });
  const before = dump();
  expect(() => platform.operate({ ...f.operation, revision: f.operation.revision - 1 })).toThrow('changed');
  expect(() => platform.operate({ ...f.operation, listing: { ...f.operation.listing, hash: 'a'.repeat(64) } })).toThrow('changed');
  expect(() => platform.operate({ ...f.operation, listing: { ...f.operation.listing, image: 'sha256:' + 'a'.repeat(64) } })).toThrow('Stage the reviewed');
  expect(dump()).toEqual(before);
  const changeFlow = (enabled: boolean) => {
    const flow = platform.snapshot().flows[0];
    flow.definition.enabled = enabled;
    platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
    f.operation.revision = platform.snapshot().flows[0].revision;
  };
  changeFlow(true);
  expect(() => platform.operate(f.operation)).toThrow('Pause');
  changeFlow(false);
  const running = platform.operate({ action: 'process-claim', flowId: f.flow.id, stageId: f.list.id }) as FlowLease;
  expect(() => platform.operate(f.operation)).toThrow('executing');
  platform.operate({ action: 'complete', id: running.item.id, token: running.token, result: { items: [{ sourceId: `${f.connectionId}:old` }] } });
  const reading = platform.operate({ action: 'process-claim', flowId: f.flow.id, stageId: f.read.id }) as FlowLease;
  platform.operate({ action: 'complete', id: reading.item.id, token: reading.token, result: { items: [{ ...reading.item.payload, body: 'Body' }] } });
  const test = { action: 'test-claim', id: randomUUID(), token: 't'.repeat(64), runnerId: f.dedup.runnerId, version: 1 };
  platform.operate(test);
  expect(() => platform.operate(f.operation)).toThrow('runner tests');
  platform.operate({ action: 'test-release', id: test.id, token: test.token });
  store.db.prepare("INSERT INTO flow_platform VALUES('IngestCheckpoint',?,?)").run(f.flow.id, JSON.stringify({ id: f.flow.id, acceptedCount: 999 }));
  const beforeRollback = dump();
  expect(() => platform.operate(f.operation)).toThrow('Checkpoint');
  expect(dump()).toEqual(beforeRollback);
  store.db.prepare("DELETE FROM flow_platform WHERE kind='IngestCheckpoint'").run();
  const dedupRow = store.db.prepare("SELECT id,body FROM flow_platform WHERE kind='Item' AND json_extract(body,'$.stageId')=?").get(f.dedup.id)!;
  const dedupItem = JSON.parse(String(dedupRow.body));
  store.db.prepare("UPDATE flow_platform SET body=? WHERE kind='Item' AND id=?").run(JSON.stringify({
    ...dedupItem, executionStage: { ...f.dedup, deduplicateBySourceId: true },
  }), dedupRow.id);
  const customCapture = dump();
  expect(() => platform.operate(f.operation)).toThrow('custom captured route');
  expect(dump()).toEqual(customCapture);
  store.db.prepare("UPDATE flow_platform SET body=? WHERE kind='Item' AND id=?").run(dedupRow.body, dedupRow.id);
  const listingRunner = platform.snapshot().runners.find(runner => runner.id === f.list.runnerId)!;
  const originalListing = JSON.stringify(listingRunner);
  const publishedListing = listingRunner.versions.find(version => version.version === listingRunner.publishedVersion)!;
  publishedListing.definition.source += '\n// Authored listing customization';
  publishedListing.hash = createHash('sha256').update(JSON.stringify(publishedListing.definition)).digest('hex');
  writeFlowConfigFixture(store, 'Runner', JSON.stringify(listingRunner));
  const customListing = dump();
  expect(() => platform.operate(f.operation)).toThrow('published listing is custom');
  expect(dump()).toEqual(customListing);
  writeFlowConfigFixture(store, 'Runner', originalListing);
  const readRunner = platform.snapshot().runners.find(runner => runner.id === f.read.runnerId)!;
  readRunner.versions.at(-1)!.definition.source = gmailReadSource + '\n// Authored customization';
  readRunner.versions.at(-1)!.hash = createHash('sha256').update(JSON.stringify(readRunner.versions.at(-1)!.definition)).digest('hex');
  writeFlowConfigFixture(store, 'Runner', JSON.stringify(readRunner));
  f.operation.read.hash = readRunner.versions.at(-1)!.hash;
  expect(() => platform.operate(f.operation)).toThrow('template changed');
});

it('preserves a captured indexed scan and its pinned runner while changing only the downstream receipt boundary', () => {
  const f = activationFixture(), { store, platform } = f;
  const listing = platform.snapshot().runners.find(runner => runner.id === f.list.runnerId)!;
  const oldVersion = listing.versions.find(version => version.version === 3)!;
  oldVersion.definition.source = gmailIndexedSource; oldVersion.definition.ingestMode = 'indexed';
  oldVersion.hash = createHash('sha256').update(JSON.stringify(oldVersion.definition)).digest('hex');
  writeFlowConfigFixture(store, 'Runner', JSON.stringify(listing));
  const first = platform.operate({ action: 'process-claim', flowId: f.flow.id, stageId: f.list.id }) as FlowLease;
  const scan = first.item.payload.indexScan as { id: string; windowStart: number };
  const entry = (id: string, offset: number) => ({ sourceId: `${f.connectionId}:${id}`, sortAt: scan.windowStart + offset,
    payload: { sourceId: `${f.connectionId}:${id}`, messageId: id, title: `Listed ${id}` } });
  store.db.prepare('INSERT INTO flow_receipts VALUES(?,?,?)').run(f.flow.id, f.read.id, `${f.connectionId}:historical`);
  platform.operate({ action: 'complete', id: first.item.id, token: first.token, result: { items: [], indexPage: {
    scanId: scan.id, entries: [entry('historical', 1), entry('unknown', 2)], nextPageToken: 'second-page',
  } } });
  const queued = store.db.prepare(`SELECT id,body FROM flow_platform WHERE kind='Item' AND json_extract(body,'$.state')='queued'`).get()!;
  const before = JSON.parse(String(queued.body));
  const index = store.db.prepare('SELECT * FROM flow_ingest_index ORDER BY source_id').all();
  for (const executionStage of [undefined, { ...before.executionStage, runnerId: randomUUID() }]) {
    const unsupported = JSON.stringify({ ...before, executionStage });
    store.db.prepare("UPDATE flow_platform SET body=? WHERE kind='Item' AND id=?").run(unsupported, queued.id);
    expect(() => platform.operate(f.operation)).toThrow('custom captured code or routing');
    expect(store.db.prepare("SELECT body FROM flow_platform WHERE kind='Item' AND id=?").get(queued.id)!.body).toBe(unsupported);
  }
  store.db.prepare("UPDATE flow_platform SET body=? WHERE kind='Item' AND id=?").run(queued.body, queued.id);
  platform.operate(f.operation);
  const after = JSON.parse(String(store.db.prepare("SELECT body FROM flow_platform WHERE kind='Item' AND id=?").get(queued.id)!.body));
  expect(after).toEqual({ ...before, executionStage: { ...before.executionStage, next: f.dedup.id } });
  expect(store.db.prepare('SELECT * FROM flow_ingest_index ORDER BY source_id').all()).toEqual(index);
  const reopened = new FlowPlatform(store);
  const continuation = reopened.operate({ action: 'claim' }) as FlowLease;
  expect(continuation.runner.version).toBe(3);
  expect(continuation.item.id).toBe(queued.id);
  expect(continuation.item.payload.indexScan).toEqual({ ...scan, ...before.indexScan });
  expect(continuation.stage.next).toBe(f.dedup.id);
  reopened.operate({ action: 'complete', id: continuation.item.id, token: continuation.token, result: { items: [], indexPage: {
    scanId: scan.id, entries: [entry('newest', 3)], nextPageToken: null,
  } } });
  expect(reopened.snapshot({ flowId: f.flow.id, stageId: f.read.id }).items).toHaveLength(0);
  expect(reopened.snapshot({ flowId: f.flow.id, stageId: f.dedup.id }).items.map(item => item.payload.messageId).sort()).toEqual(['newest', 'unknown']);
  expect(reopened.snapshot({ flowId: f.flow.id }).ingestCheckpoint?.acceptedCount).toBe(3);
});

it('refuses account namespace changes and orphaned running queue entries without changing activation state', () => {
  const f = activationFixture(), { store, platform } = f;
  const listing = platform.snapshot().runners.find(runner => runner.id === f.list.runnerId)!;
  const draft = listing.versions.at(-1)!;
  draft.definition.connections = [{ connectionId: randomUUID(), parameter: 'gmail' }];
  draft.hash = createHash('sha256').update(JSON.stringify(draft.definition)).digest('hex');
  writeFlowConfigFixture(store, 'Runner', JSON.stringify(listing));
  const before = platform.snapshot().flows[0];
  expect(() => platform.operate({ ...f.operation, listing: { ...f.operation.listing, hash: draft.hash } })).toThrow('same canonical Gmail connection');
  expect(platform.snapshot().flows[0]).toEqual(before);
  store.db.prepare(`INSERT INTO execution_queue_entries VALUES(?,?,'running',0,0,9999999999999)`).run(`stage:${f.flow.id}:${f.read.id}`, randomUUID());
  expect(() => platform.operate(f.operation)).toThrow('executing');
  expect(platform.snapshot().flows[0]).toEqual(before);
});
it('guards the production HTTP surface and seeds one paused Gmail flow with an Email type', async () => {
  const { store } = fixture(false);
  const owner = await new InstanceIdentity(store.db).initialize('private pipeline owner password');
  const server = await startServer({ port: 0, store }); servers.push(server);
  const request = (token: string, origin?: string) => fetch(`${server.url}/flows/v1`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ action: 'snapshot' }),
  });
  expect((await request('not-an-owner')).status).toBe(401);
  expect((await request(owner.token, 'https://other.invalid')).status).toBe(400);
  const snapshot = await (await request(owner.token)).json() as FlowSnapshot;
  expect(snapshot.flows).toHaveLength(1);
  expect(snapshot.flows[0].definition.enabled).toBe(false);
  expect(snapshot.flows[0].definition.stages[0].ingestIntervalSeconds).toBe(0);
  expect(snapshot.flows[0].definition.stages.map(stage => stage.name)).toEqual([
    'List messages', 'Deduplication', 'Read email', 'Junk filter', 'Document creation', 'Triage',
  ]);
  expect(snapshot.topicTypes.some(type => type.label === 'Email')).toBe(true);
});
it('requires a staged image but not a test, rejects stale edits, and pins the claimed image across publication', () => {
  const { platform, snapshot, publish } = fixture();
  const initial = snapshot(), runner = initial.runners[0], flow = initial.flows[0];
  expect(() => platform.operate({ action: 'runner-publish', id: runner.id, revision: runner.revision, version: 1 })).toThrow('Build a staged image');
  publish(runner);
  platform.operate({ action: 'enqueue', id: flow.id });
  const lease = platform.operate({ action: 'claim' }) as FlowLease;
  const current = snapshot().runners[0];
  platform.operate({ action: 'runner-save', id: runner.id, revision: current.revision,
    definition: { ...runner.versions[0].definition, source: 'module.exports = async () => ({items: []});' } });
  expect(() => platform.operate({ action: 'runner-save', id: runner.id, revision: current.revision, definition: runner.versions[0].definition })).toThrow('changed');
  publish(snapshot().runners[0]);
  expect(snapshot().items.find(item => item.id === lease.item.id)?.image).toBe(lease.runner.image);
  expect(lease.runner.version).toBe(1);
  expect(platform.operate({ action: 'claim' })).toBe(null);
});
it('routes repeated source IDs to Duplicates through owner HTTP before any read, preserving concurrent account identities', async () => {
  const { store, platform, snapshot, publish } = fixture(false);
  snapshot().runners.forEach(publish);
  const flow = snapshot().flows[0], [ingest, dedup, read] = flow.definition.stages;
  dedup.concurrency = 2; read.concurrency = 2;
  platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
  const owner = await new InstanceIdentity(store.db).initialize('synthetic pipeline owner password');
  const server = await startServer({ port: 0, store }); servers.push(server);
  const request = async (operation: unknown) => {
    const response = await fetch(`${server.url}/flows/v1`, {
      method: 'POST', headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(operation),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const start = (stageId: string) => request({ action: 'process-claim', flowId: flow.id, stageId }) as Promise<FlowLease>;
  const complete = (lease: FlowLease, items: Record<string, unknown>[]) => request({
    action: 'complete', id: lease.item.id, token: lease.token, result: { items },
  });
  const one = { sourceId: 'account-one:email-id', messageId: 'email-id', title: 'Title from ListMessages' };
  const two = { ...one, sourceId: 'account-two:email-id' };
  await complete(await start(ingest.id), [one, one, two]);
  let duplicates = await request({ action: 'snapshot', flowId: flow.id, stageId: dedup.id,
    deadLetterQueue: 'Duplicates' }) as FlowSnapshot;
  expect(duplicates.items).toHaveLength(1);
  expect(duplicates.items[0]).toMatchObject({ state: 'duplicate', deadLetterQueue: 'Duplicates', payload: one, error: null, bugId: null });
  expect(duplicates.items[0].duplicateOf).toBeTruthy();
  expect(platform.snapshot({ flowId: flow.id, stageId: read.id }).items).toHaveLength(0);
  const first = await start(dedup.id), second = await start(dedup.id);
  expect(new Set([first.item.payload.sourceId, second.item.payload.sourceId]).size).toBe(2);
  await Promise.all([complete(first, [first.item.payload]), complete(second, [second.item.payload])]);
  const reading = await start(read.id);
  await complete(await start(ingest.id), [one, two]);
  const readItems = platform.snapshot({ flowId: flow.id, stageId: read.id }).items;
  expect(readItems).toHaveLength(2);
  expect(readItems.every(item => item.payload.title === one.title)).toBe(true);
  expect(readItems.filter(item => item.payload.sourceId === reading.item.payload.sourceId)).toHaveLength(1);
  duplicates = await request({ action: 'snapshot', flowId: flow.id, stageId: dedup.id,
    deadLetterQueue: 'Duplicates' }) as FlowSnapshot;
  expect(duplicates.items).toHaveLength(3);
  expect(store.listDocuments({ kind: 'Topic' })).toHaveLength(0);
  expect(() => platform.operate({ action: 'retry', id: duplicates.items[0].id })).toThrow('Only quarantined');
});

it.each([
  { origin: false, next: false },
  { origin: true, next: false },
  { origin: false, next: true },
])('respects source-ID deduplication through owner HTTP across new runs (origin=$origin, next=$next)', async ({ origin, next }) => {
  const { store, platform, snapshot, publish } = fixture(false);
  snapshot().runners.forEach(publish);
  const flow = snapshot().flows[0], [ingest, dedup, read] = flow.definition.stages;
  ingest.deduplicateBySourceId = origin; dedup.deduplicateBySourceId = next;
  platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
  const owner = await new InstanceIdentity(store.db).initialize('synthetic optional dedup owner password');
  const server = await startServer({ port: 0, store }); servers.push(server);
  const request = async (operation: unknown, status = 200) => {
    const response = await fetch(`${server.url}/flows/v1`, { method: 'POST',
      headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(operation) });
    expect(response.status).toBe(status);
    return response.json();
  };
  const start = (stageId: string) => request({ action: 'process-claim', flowId: flow.id, stageId }) as Promise<FlowLease>;
  const firstPayload = { sourceId: 'mail-123', title: 'Original subject', body: 'Original content' };
  const updatedPayload = { ...firstPayload, title: 'Updated subject', body: 'Updated content' };
  const runs: string[] = [];
  for (const payload of [firstPayload, updatedPayload]) {
    const lease = await start(ingest.id);
    runs.push(lease.item.runId);
    const completion = { action: 'complete', id: lease.item.id, token: lease.token, result: { items: [payload] } };
    await request(completion);
    await request(completion, 409);
    await request({ action: 'retry', id: lease.item.id }, 409);
    const queued = platform.snapshot({ flowId: flow.id, stageId: dedup.id }).items;
    if (payload === firstPayload || !origin && !next) {
      expect(queued).toHaveLength(1);
      expect(queued[0].payload).toEqual(payload);
      const downstream = await start(dedup.id);
      await request({ action: 'complete', id: downstream.item.id, token: downstream.token, result: { items: [downstream.item.payload] } });
    } else expect(queued).toHaveLength(0);
  }
  expect(new Set(runs).size).toBe(2);
  const reading = platform.snapshot({ flowId: flow.id, stageId: read.id }).items;
  expect(reading.map(item => item.payload)).toEqual(origin || next ? [firstPayload] : [updatedPayload, firstPayload]);
  const duplicates = platform.snapshot({ flowId: flow.id, stageId: next ? dedup.id : ingest.id, deadLetterQueue: 'Duplicates' }).items;
  expect(duplicates.map(item => item.payload)).toEqual(origin || next ? [updatedPayload] : []);
  expect(store.db.prepare('SELECT source_id FROM flow_receipts WHERE flow_id=? AND stage_id=?').all(flow.id, dedup.id))
    .toEqual([{ source_id: firstPayload.sourceId }]);
  expect(store.listDocuments({ kind: 'Topic' })).toHaveLength(0);
});

it('prepares titles as an unpublished draft without rewriting an existing graph, pinned read, or custom published runner', () => {
  const { store, platform, snapshot, publish } = fixture(false);
  snapshot().runners.forEach(publish);
  const initial = snapshot(), runner = initial.runners[0], flow = initial.flows[0];
  runner.versions[0].definition.source = legacyGmailListSource;
  runner.versions[0].hash = createHash('sha256').update(JSON.stringify(runner.versions[0].definition)).digest('hex');
  const [ingest, dedup, read] = flow.definition.stages;
  delete dedup.deduplicateBySourceId;
  flow.definition.stages = [ingest, read, dedup, ...flow.definition.stages.slice(3)];
  ingest.next = read.id; read.next = dedup.id; dedup.next = flow.definition.stages[3].id;
  writeFlowConfigFixture(store, 'Runner', JSON.stringify(runner));
  writeFlowConfigFixture(store, 'Flow', JSON.stringify(flow));
  const listing = platform.claim({ flowId: flow.id, stageId: ingest.id })!;
  platform.operate({ action: 'complete', id: listing.item.id, token: listing.token,
    result: { items: [{ sourceId: 'account:existing', messageId: 'existing' }] } });
  const reading = platform.claim({ flowId: flow.id, stageId: read.id })!;
  const custom = initial.runners.find(candidate => candidate.name === 'Read email')!;
  custom.versions[0].definition.source = gmailReadSource + '\n// User customization';
  custom.versions[0].hash = createHash('sha256').update(JSON.stringify(custom.versions[0].definition)).digest('hex');
  writeFlowConfigFixture(store, 'Runner', JSON.stringify(custom));
  store.db.prepare("DELETE FROM flow_platform WHERE kind='Migration' AND id='gmail-list-titles-v1'").run();
  const reopened = new FlowPlatform(store), upgraded = reopened.snapshot();
  const changed = upgraded.runners.find(candidate => candidate.id === runner.id)!;
  expect(changed.publishedVersion).toBe(1);
  expect(changed.versions[0]).toEqual(runner.versions[0]);
  expect(changed.versions.at(-1)?.definition.source).toBe(gmailSource);
  expect(upgraded.flows[0]).toEqual(flow);
  expect(upgraded.runners.find(candidate => candidate.id === custom.id)).toEqual(custom);
  expect(upgraded.items.find(item => item.id === reading.item.id)).toMatchObject({ state: 'running', image: reading.item.image });
  const again = new FlowPlatform(store).snapshot();
  expect(again.runners.find(candidate => candidate.id === runner.id)).toEqual(changed);
});
it('publishes the exact staged image through owner HTTP without a test, preserving failures and validation', async () => {
  const { store } = fixture();
  const owner = await new InstanceIdentity(store.db).initialize('private pipeline owner password');
  const server = await startServer({ port: 0, store }); servers.push(server);
  const request = (operation: unknown, token = owner.token, origin?: string) => fetch(`${server.url}/flows/v1`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify(operation),
  });
  let runner = ((await (await request({ action: 'snapshot' })).json()) as FlowSnapshot).runners[0];
  const version = runner.versions.at(-1)!;
  const publish = () => ({ action: 'runner-publish', id: runner.id, revision: runner.revision, version: version.version });
  expect((await request(publish(), 'not-an-owner')).status).toBe(401);
  expect((await request(publish(), owner.token, 'https://other.invalid')).status).toBe(400);
  expect((await request(publish())).status).toBe(409);
  expect((await request({ ...publish(), version: 999 })).status).toBe(404);
  const image = `sha256:${'d'.repeat(64)}`;
  const stage = { action: 'runner-image', id: runner.id, version: version.version, hash: version.hash, image };
  expect((await request({ ...stage, image: 'untrusted:latest' })).status).toBe(400);
  expect((await request({ ...stage, hash: 'wrong-code-hash' })).status).toBe(409);
  runner = ((await (await request(stage)).json()) as FlowSnapshot).runners[0];
  expect((await request({ ...publish(), revision: runner.revision - 1 })).status).toBe(409);
  runner = ((await (await request(publish())).json()) as FlowSnapshot).runners[0];
  expect(runner.publishedVersion).toBe(version.version);
  expect(runner.versions.at(-1)).toMatchObject({ image });
  expect(runner.versions.at(-1)?.tested).toBeUndefined();
  expect((await request({ ...stage, image: `sha256:${'e'.repeat(64)}` })).status).toBe(409);
  expect((await request({ action: 'runner-tested', id: runner.id, version: version.version,
    image: `sha256:${'e'.repeat(64)}`, passed: true })).status).toBe(409);
  runner = ((await (await request({ action: 'runner-tested', id: runner.id, version: version.version,
    image, passed: false, error: 'Sample failed', logs: 'Actual sample output' })).json()) as FlowSnapshot).runners[0];
  runner = ((await (await request(publish())).json()) as FlowSnapshot).runners[0];
  expect(runner.versions.at(-1)).toMatchObject({ image, tested: false, testError: 'Sample failed', testLogs: 'Actual sample output' });
  const definition = { ...version.definition, connections: [{ connectionId: randomUUID(), parameter: 'gmail' }] };
  expect((await request({ action: 'runner-save', id: runner.id, revision: runner.revision, definition })).status).toBe(404);
});
it('publishes the selected built version through owner HTTP without changing shared Flows or their authored mailbox settings and revisions', async () => {
  const { store, platform, snapshot, publish } = fixture(false);
  const initial = snapshot(), listing = initial.runners[0], flow = initial.flows[0];
  publish(listing);
  const queries = ['in:inbox newer_than:7d', 'in:inbox newer_than:14d', 'label:receipts from:billing@example.invalid'];
  for (const [index, query] of queries.entries()) {
    const definition = { ...flow.definition, name: `Mailbox ${index}`, stages: flow.definition.stages.map((stage, stageIndex) => ({
      ...stage, settings: stageIndex === 0 ? { ...stage.settings, query, lookbackDays: 14, pageSize: 25,
        custom: { labels: ['authored'], includeArchived: false } } : stage.settings,
    })) };
    if (index === 0) platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition });
    else store.createDocument({ kind: 'Flow', spec: { definition } });
  }
  let runner = snapshot().runners.find(runner => runner.id === listing.id)!;
  platform.operate({ action: 'runner-save', id: runner.id, revision: runner.revision,
    definition: { ...runner.versions[0].definition, source: gmailIndexedSource, ingestMode: 'indexed' } });
  runner = snapshot().runners.find(runner => runner.id === listing.id)!;
  const selected = runner.versions[1];
  platform.operate({ action: 'runner-image', id: runner.id, version: selected.version, hash: selected.hash,
    image: `sha256:${'b'.repeat(64)}`, logs: 'Selected indexed image built' });
  runner = snapshot().runners.find(runner => runner.id === listing.id)!;
  platform.operate({ action: 'runner-save', id: runner.id, revision: runner.revision,
    definition: { ...selected.definition, description: 'Later unpublished draft' } });
  const owner = await new InstanceIdentity(store.db).initialize('synthetic publication owner password');
  const server = await startServer({ port: 0, store }); servers.push(server);
  const before = snapshot(), documents = before.flows.map(flow => store.getDocument({ kind: 'Flow', id: flow.id }));
  expect(before.flows).toHaveLength(queries.length);
  expect(before.flows.every(flow => flow.definition.stages[0].runnerId === listing.id)).toBe(true);
  for (const version of [selected.version, 1, selected.version]) {
    const previous = snapshot().runners.find(runner => runner.id === listing.id)!;
    const response = await fetch(`${server.url}/flows/v1`, {
      method: 'POST', headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'runner-publish', id: previous.id, revision: previous.revision, version }),
    });
    expect(response.status).toBe(200);
    const after = await response.json() as FlowSnapshot;
    const published = after.runners.find(runner => runner.id === listing.id)!;
    expect(published.publishedVersion).toBe(version);
    expect(published.revision).toBeGreaterThan(previous.revision);
    expect(published).toEqual({ ...previous, revision: published.revision, publishedVersion: version });
    expect(after.flows).toEqual(before.flows);
    expect(before.flows.map(flow => store.getDocument({ kind: 'Flow', id: flow.id }))).toEqual(documents);
  }
});
it('durably fans out a batch once, preserves pagination, and quarantines an expired lease with an Inbox bug', () => {
  const { store, platform, snapshot, publish, advance } = fixture();
  snapshot().runners.forEach(publish);
  const flow = snapshot().flows[0];
  platform.operate({ action: 'enqueue', id: flow.id });
  const ingest = platform.operate({ action: 'claim' }) as FlowLease;
  const completion = { action: 'complete' as const, id: ingest.item.id, token: ingest.token, logs: 'Fetched a batch',
    result: { items: [{ sourceId: 'account:one', title: 'First', body: 'Message' }, { sourceId: 'account:two', title: 'Second', body: 'Message' }], nextCursor: 'page-two' } };
  platform.operate(completion);
  expect(() => platform.operate(completion)).toThrow('Stale');
  expect(snapshot().items.filter(item => item.state === 'queued')).toHaveLength(2);
  const lease = platform.operate({ action: 'claim' }) as FlowLease;
  advance(61000);
  platform.operate({ action: 'claim' });
  const failed = snapshot().items.find(item => item.id === lease.item.id)!;
  expect(failed.state).toBe('quarantined');
  const bug = store.getDocument({ id: failed.bugId! })!;
  expect(bug.spec.body).toContain(lease.runner.image);
  expect(bug.spec.body).not.toContain('Message');
  const inbox = store.getDocument({ id: (bug.spec.workstreams as string[])[0] });
  expect(inbox?.spec.title).toBe('Inbox');
  platform.operate({ action: 'enqueue', id: flow.id });
  expect(snapshot().items.find(item => item.stageId === flow.definition.stages[0].id && item.state === 'queued')?.payload.pageToken).toBe('page-two');
});
it('passes new unmarked runner output without implicit Topics and retries only the failed phase', () => {
  const { store, platform, snapshot, publish } = fixture();
  snapshot().runners.forEach(publish);
  const flow = snapshot().flows[0], email = { sourceId: 'account:mail-1', title: 'A subject', body: 'From: sender\n\nBody' };
  platform.operate({ action: 'enqueue', id: flow.id });
  for (let index = 0; index < flow.definition.stages.length; index++) {
    const lease = platform.operate({ action: 'claim' }) as FlowLease;
    expect(lease.stage.id).toBe(flow.definition.stages[index].id);
    platform.operate({ action: 'complete', id: lease.item.id, token: lease.token,
      result: { items: [email] }, logs: `Phase ${index} completed` });
  }
  const emailType = snapshot().topicTypes.find(type => type.label === 'Email')!;
  expect(flow.definition.stages.find(stage => stage.name === 'Document creation')?.topicTypeId).toBe(emailType.id);
  expect(store.listDocuments({ kind: 'Topic' })).toHaveLength(0);
  expect(snapshot().items.find(item => item.stageId === flow.definition.stages.at(-1)!.id)?.payload).toEqual(email);
  platform.operate({ action: 'enqueue', id: flow.id });
  const duplicate = platform.operate({ action: 'claim' }) as FlowLease;
  platform.operate({ action: 'complete', id: duplicate.item.id, token: duplicate.token, result: { items: [email] }, logs: '' });
  expect(platform.operate({ action: 'claim' })).toBe(null);
  platform.operate({ action: 'enqueue', id: flow.id });
  const failing = platform.operate({ action: 'claim' }) as FlowLease;
  platform.operate({ action: 'complete', id: failing.item.id, token: failing.token, error: 'Connection failed', logs: 'Request could not start.' });
  const before = snapshot().items.find(item => item.id === failing.item.id)!;
  expect(store.getDocument({ id: before.bugId! })?.spec.body).toContain('Request could not start.');
  platform.operate({ action: 'retry', id: failing.item.id });
  expect((platform.operate({ action: 'claim' }) as FlowLease).item.id).toBe(failing.item.id);
  expect(store.getDocument({ id: before.bugId! })?.spec.status).toBe('open');
  expect(() => platform.operate({ action: 'complete', id: randomUUID(), token: failing.token, result: { items: [] } })).toThrow('not found');
});
it('captures only pending legacy implicit creation jobs across repeated reopen, publication changes and retry', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-legacy-topic-output-')), filename = join(directory, 'store.sqlite');
  const f = fixture(false, filename);
  let store = f.store, platform = f.platform;
  try {
    f.snapshot().runners.forEach(f.publish);
    const flow = f.snapshot().flows[0], stage = flow.definition.stages.find(stage => stage.topicTypeId)!;
    stage.concurrency = 3;
    platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
    const before = platform.snapshot(), token = 'legacy-token', now = Date.now();
    const version = before.runners.find(runner => runner.id === stage.runnerId)!.versions[0];
    const items = ['queued', 'running', 'quarantined', 'succeeded'].map(state => ({
      id: randomUUID(), flowId: flow.id, stageId: stage.id, state,
      payload: { sourceId: `legacy:${state}`, title: `Legacy ${state}`, body: 'Original body' },
      runId: randomUUID(), version: state === 'queued' ? null : version.version,
      image: state === 'queued' ? null : version.image,
      error: state === 'quarantined' ? 'Old failure' : null, logs: '', bugId: null, createdAt: now,
      ...(state === 'queued' ? {} : { executionStage: stage }),
      ...(state === 'running' ? { leaseToken: createHash('sha256').update(JSON.stringify(token)).digest('hex'), deadline: now + 600000 } : {}),
    }));
    for (const item of items) store.db.prepare("INSERT INTO flow_platform VALUES('Item',?,?)").run(item.id, JSON.stringify(item));
    const receipt = `${flow.id}:${stage.id}:legacy:quarantined`;
    const existing = store.createDocument({ kind: 'Topic', labels: { 'wm.flowReceipt': receipt }, spec: {
      title: 'Legacy quarantined', body: 'Original body', topicType: stage.topicTypeId, workstreams: [],
    } });
    store.db.prepare("DELETE FROM flow_platform WHERE kind='Migration' AND id='explicit-topic-output-v1'").run();
    const reopen = () => {
      stores.splice(stores.indexOf(store), 1); store.close();
      store = openStore(filename); stores.push(store); platform = new FlowPlatform(store);
    };
    const rows = () => store.db.prepare("SELECT body FROM flow_platform WHERE kind='Item' ORDER BY id").all();
    reopen();
    expect(platform.snapshot().flows).toEqual(before.flows);
    expect(platform.snapshot().runners).toEqual(before.runners);
    const captured = rows();
    reopen();
    expect(rows()).toEqual(captured);
    expect(JSON.parse(String(store.db.prepare("SELECT body FROM flow_platform WHERE kind='Item' AND id=?")
      .get(items[3].id)!.body))).toEqual(items[3]);
    const oldRunner = platform.snapshot().runners.find(runner => runner.id === stage.runnerId)!;
    platform.operate({ action: 'runner-save', id: oldRunner.id, revision: oldRunner.revision,
      definition: { ...version.definition, source: 'module.exports = async () => ({items: []});' } });
    const latest = platform.snapshot().runners.find(runner => runner.id === stage.runnerId)!;
    const newVersion = latest.versions.at(-1)!;
    platform.operate({ action: 'runner-image', id: latest.id, version: newVersion.version,
      hash: newVersion.hash, image: 'sha256:' + 'a'.repeat(64) });
    platform.operate({ action: 'runner-publish', id: latest.id, version: newVersion.version,
      revision: platform.snapshot().runners.find(runner => runner.id === stage.runnerId)!.revision });
    const changed = platform.snapshot().flows[0];
    const replacement = store.createDocument({ kind: 'Runner', spec: { definition: {
      name: 'Unpublished replacement', source: passThroughSource,
    } } });
    Object.assign(changed.definition.stages.find(candidate => candidate.id === stage.id)!,
      { topicTypeId: null, runnerId: replacement.metadata.id });
    platform.operate({ action: 'flow-save', id: changed.id, revision: changed.revision, definition: changed.definition });
    for (const id of [stage.runnerId, stage.topicTypeId!]) {
      const document = store.getDocument({ id })!;
      expect(() => store.deleteDocument({ id, expectedResourceVersion: document.metadata.resourceVersion })).toThrow('captured flow items');
    }
    const running = items[1];
    platform.operate({ action: 'complete', id: running.id, token, result: { items: [running.payload] } });
    const queued = platform.claim({ flowId: flow.id, stageId: stage.id })!;
    expect(queued.item.id).toBe(items[0].id);
    expect(queued.runner).toEqual(version);
    expect(queued.stage).toEqual(stage);
    expect(queued.item).not.toHaveProperty('legacyTopicCreation');
    platform.operate({ action: 'complete', id: queued.item.id, token: queued.token, error: 'Transient failure after upgrade' });
    reopen();
    platform.operate({ action: 'retry', id: queued.item.id });
    platform.operate({ action: 'retry', id: items[2].id });
    reopen();
    for (let index = 0; index < 2; index++) {
      const retry = platform.claim({ flowId: flow.id, stageId: stage.id })!;
      expect(retry.runner).toEqual(version);
      expect(retry.stage).toEqual(stage);
      platform.operate({ action: 'complete', id: retry.item.id, token: retry.token, result: { items: [retry.item.payload] } });
    }
    const topics = store.listDocuments({ kind: 'Topic', limit: 1000 }).filter(topic => String(topic.spec.title).startsWith('Legacy '));
    expect(topics).toHaveLength(3);
    expect(topics.every(topic => topic.spec.topicType === stage.topicTypeId)).toBe(true);
    expect(store.getDocument({ id: existing.metadata.id })).toEqual(existing);
    const downstream = platform.snapshot({ flowId: flow.id, stageId: stage.next! }).items;
    expect(downstream).toHaveLength(3);
    expect(downstream.every(item => typeof item.payload.topicId === 'string')).toBe(true);
    const quarantined = downstream.find(item => item.payload.sourceId === 'legacy:quarantined')!;
    expect(quarantined.payload.topicId).toBe(existing.metadata.id);
    // The same old saved Runner and non-null API-authored field cannot grandfather new jobs.
    const current = platform.snapshot().flows[0];
    const newFlow = store.createDocument({ kind: 'Flow', spec: { definition: {
      name: 'New canonical pass-through Flow', enabled: false, stages: [
        { ...current.definition.stages[0], next: stage.id }, stage, current.definition.stages.at(-1)!,
      ],
    } } });
    platform.operate({ action: 'runner-publish', id: oldRunner.id, version: version.version,
      revision: platform.snapshot().runners.find(runner => runner.id === oldRunner.id)!.revision });
    const ingress = platform.claim({ flowId: newFlow.metadata.id, stageId: current.definition.stages[0].id })!;
    const payload = { sourceId: 'new:pass', title: 'New pass', body: 'No implicit Topic' };
    platform.operate({ action: 'complete', id: ingress.item.id, token: ingress.token, result: { items: [payload] } });
    reopen();
    const normal = platform.claim({ flowId: newFlow.metadata.id, stageId: stage.id })!;
    expect(normal.runner).toEqual(version);
    platform.operate({ action: 'complete', id: normal.item.id, token: normal.token, result: { items: [payload] } });
    expect(platform.snapshot({ flowId: newFlow.metadata.id, stageId: stage.next! }).items.find(item => item.payload.sourceId === payload.sourceId)?.payload).toEqual(payload);
    expect(store.listDocuments({ kind: 'Topic', limit: 1000 }).some(topic => topic.spec.title === payload.title)).toBe(false);
  } finally {
    stores.splice(stores.indexOf(store), 1); store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
it.each(['direct', 'indexed'] as const)('preserves in-flight claims across reopening the database and accepts completion exactly once (%s)', async (ingestMode) => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-flow-durable-'));
  let store: Store | undefined;
  try {
    const filename = join(directory, 'store.sqlite');
    store = openStore(filename);
    let platform = new FlowPlatform(store);
    createGmailFlowFixture(store);
    const initial = platform.snapshot(), runner = initial.runners[0], version = runner.versions[0];
    if (ingestMode === 'direct') {
      version.definition = { ...version.definition, source: gmailSource, ingestMode };
      version.hash = createHash('sha256').update(JSON.stringify(version.definition)).digest('hex');
      writeFlowConfigFixture(store, 'Runner', JSON.stringify(runner));
    }
    initial.flows[0].definition.stages.forEach(stage => { stage.deduplicateBySourceId = false; });
    platform.operate({ action: 'flow-save', id: initial.flows[0].id, revision: initial.flows[0].revision,
      definition: initial.flows[0].definition });
    const image = 'sha256:' + 'c'.repeat(64);
    platform.operate({ action: 'runner-image', id: runner.id, version: 1, hash: version.hash, image });
    platform.operate({ action: 'runner-tested', id: runner.id, version: 1, image, passed: true });
    platform.operate({ action: 'runner-publish', id: runner.id, version: 1, revision: platform.snapshot().runners[0].revision });
    platform.operate({ action: 'enqueue', id: initial.flows[0].id });
    const claim = platform.operate({ action: 'process-claim', flowId: initial.flows[0].id,
      stageId: initial.flows[0].definition.stages[0].id }) as FlowLease;
    store.close();
    store = openStore(filename); platform = new FlowPlatform(store);
    expect(platform.snapshot().runners).toHaveLength(6);
    expect(platform.snapshot().items[0]).toMatchObject({ state: 'running', image });
    const scan = claim.item.payload.indexScan as { id: string; windowStart: number };
    const complete = { action: 'complete', id: claim.item.id, token: claim.token,
      result: ingestMode === 'direct' ? { items: [{ sourceId: 'durable-mail', title: 'Durable' }] }
        : { items: [], indexPage: { scanId: scan.id, nextPageToken: null,
        entries: [{ sourceId: 'durable-mail', sortAt: scan.windowStart + 1,
          payload: { sourceId: 'durable-mail', title: 'Durable' } }] } }, logs: '' };
    platform.operate(complete);
    const queued = platform.snapshot().items.filter(item => item.state === 'queued');
    expect(queued).toHaveLength(1);
    expect(queued[0].payload).toEqual({ sourceId: 'durable-mail', title: 'Durable' });
    expect(() => platform.operate(complete)).toThrow('Stale');
    expect(() => platform.operate({ action: 'retry', id: claim.item.id })).toThrow('Only quarantined');
    store.close();
    store = openStore(filename); platform = new FlowPlatform(store);
    expect(() => platform.operate(complete)).toThrow('Stale');
    expect(() => platform.operate({ action: 'retry', id: claim.item.id })).toThrow('Only quarantined');
    expect(platform.snapshot().items.filter(item => item.state === 'queued')).toEqual(queued);
  } finally { store?.close(); await rm(directory, { recursive: true, force: true }); }
});
it('ignores legacy stage intervals while filling concurrency and immediately refilling completed slots', () => {
  const { platform, snapshot, publish } = fixture();
  snapshot().runners.forEach(publish);
  const flow = snapshot().flows[0];
  flow.definition.stages[0].minIntervalMs = 1000;
  platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
  platform.operate({ action: 'enqueue', id: flow.id });
  const first = platform.operate({ action: 'claim' }) as FlowLease;
  expect(platform.operate({ action: 'claim' })).toBe(null);
  platform.operate({ action: 'complete', id: first.item.id, token: first.token, result: { items: [] } });
  platform.operate({ action: 'enqueue', id: flow.id });
  expect((platform.operate({ action: 'claim' }) as FlowLease).item.stageId).toBe(first.item.stageId);
});
it('persists stage pauses without changing legacy defaults, permits manual work and never overrides the master switch', () => {
  const { platform, snapshot, publish, store } = fixture();
  snapshot().runners.forEach(publish);
  let flow = snapshot().flows[0];
  expect(flow.definition.stages.every(stage => stage.enabled === undefined)).toBe(true);
  const [ingest, read] = flow.definition.stages;
  ingest.enabled = false; ingest.ingestIntervalSeconds = 60; read.enabled = false;
  platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
  expect(platform.claim()).toBeNull();
  expect(snapshot().items).toHaveLength(0);
  const lease = platform.claim({ flowId: flow.id, stageId: ingest.id })!;
  platform.operate({ action: 'complete', id: lease.item.id, token: lease.token,
    result: { items: [{ sourceId: 'paused-read-1' }, { sourceId: 'paused-read-2' }] } });
  expect(platform.claim()).toBeNull();
  const reopened = new FlowPlatform(store);
  flow = reopened.snapshot().flows[0];
  expect(flow.definition.stages.slice(0, 2).map(stage => stage.enabled)).toEqual([false, false]);
  expect(flow.definition.stages[0].ingestIntervalSeconds).toBe(60);
  const manual = reopened.claim({ flowId: flow.id, stageId: read.id })!;
  expect(manual.stage.id).toBe(read.id);
  flow.definition.enabled = false; flow.definition.stages[1].enabled = true;
  reopened.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
  reopened.operate({ action: 'complete', id: manual.item.id, token: manual.token, result: { items: [] } });
  expect(reopened.claim()).toBeNull();
  flow = reopened.snapshot().flows[0]; flow.definition.enabled = true;
  reopened.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
  expect(reopened.claim()?.stage.id).toBe(read.id);
});
it.each([[3, 2], [2, 3]])('fills stage capacity %i and connection capacity %i, refills on completion and drains without empty work', (stageLimit, connectionLimit) => {
  const { platform, snapshot, publish } = fixture(), connectionId = randomUUID();
  snapshot().runners.forEach(publish);
  platform.operate({ action: 'connection-save', id: connectionId, name: 'Limited', revision: 0, concurrency: connectionLimit });
  const flow = snapshot().flows[0], [ingest, read] = flow.definition.stages;
  const runner = snapshot().runners.find(runner => runner.id === read.runnerId)!;
  platform.operate({ action: 'runner-save', id: runner.id, revision: runner.revision,
    definition: { ...runner.versions.at(-1)!.definition, connections: [{ connectionId, parameter: 'gmail' }] } });
  publish(snapshot().runners.find(entry => entry.id === runner.id)!);
  read.concurrency = stageLimit; read.minIntervalMs = 3600000; read.next = null;
  platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
  const first = platform.claim({ flowId: flow.id, stageId: ingest.id })!;
  platform.operate({ action: 'complete', id: first.item.id, token: first.token,
    result: { items: Array.from({ length: 5 }, (_, index) => ({ sourceId: `capacity-${index}` })) } });
  const active = [platform.claim()!, platform.claim()!];
  expect(active.every(lease => lease.stage.id === read.id)).toBe(true);
  expect(platform.claim()).toBeNull();
  let completed = 0;
  while (active.length) {
    const lease = active.shift()!;
    platform.operate({ action: 'complete', id: lease.item.id, token: lease.token, result: { items: [] } });
    completed++;
    const refill = platform.claim();
    if (refill) active.push(refill);
    expect(platform.claim()).toBeNull();
  }
  expect(completed).toBe(5);
  expect(platform.claim()).toBeNull();
  expect(snapshot().items.filter(item => item.state === 'queued')).toHaveLength(0);
});
it('does not schedule anything at 0 even if enabled, but still permits an explicit manual run', () => {
  const { platform, snapshot, publish, advance } = fixture();
  snapshot().runners.forEach(publish);
  const flow = snapshot().flows[0];
  platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision,
    definition: { ...flow.definition, enabled: true } });
  advance(86400000);
  expect(platform.operate({ action: 'claim' })).toBe(null);
  expect(snapshot().items).toHaveLength(0);
  platform.operate({ action: 'enqueue', id: flow.id });
  expect((platform.operate({ action: 'claim' }) as FlowLease).item.flowId).toBe(flow.id);
});
it('counts active items in every stage, excluding queued, completed and quarantined items', () => {
  const { platform, snapshot, publish, advance } = fixture();
  snapshot().runners.forEach(publish);
  const flow = snapshot().flows[0];
  const activity = () => (platform.operate({ action: 'snapshot', flowId: flow.id }) as FlowSnapshot).flowActivity!;
  platform.operate({ action: 'enqueue', id: flow.id });
  expect(activity()).toEqual({ currentlyExecuting: 0 });
  const first = platform.operate({ action: 'claim' }) as FlowLease;
  expect(activity().currentlyExecuting).toBe(1);
  platform.operate({ action: 'complete', id: first.item.id, token: first.token, result: { items: [{ sourceId: 'mail' }] } });
  expect(activity().currentlyExecuting).toBe(0);
  const downstream = platform.operate({ action: 'claim' }) as FlowLease;
  expect(activity().currentlyExecuting).toBe(1);
  platform.operate({ action: 'complete', id: downstream.item.id, token: downstream.token, error: 'Synthetic failure' });
  expect(activity().currentlyExecuting).toBe(0);
  advance(86400001);
  expect(activity().currentlyExecuting).toBe(0);
});
it('counts runner outcomes beyond the history page using recorded execution identity, excluding tests and unstarted items', () => {
  const { store, platform, snapshot, publish } = fixture();
  snapshot().runners.forEach(publish);
  const flow = snapshot().flows[0], runnerId = flow.definition.stages[0].runnerId;
  const activity = () => snapshot().runnerActivity!.find(entry => entry.id === runnerId)!;
  expect(activity()).toEqual({ id: runnerId, currentlyExecuting: 0, completed: 0, errors: 0 });
  platform.operate({ action: 'enqueue', id: flow.id });
  expect(activity().currentlyExecuting).toBe(0);
  const lease = platform.operate({ action: 'claim' }) as FlowLease;
  expect(activity().currentlyExecuting).toBe(1);
  platform.operate({ action: 'complete', id: lease.item.id, token: lease.token, error: 'Sample production failure' });
  expect(activity().errors).toBe(1);
  platform.operate({ action: 'retry', id: lease.item.id });
  expect(activity().errors).toBe(0);
  const retry = platform.operate({ action: 'claim' }) as FlowLease;
  platform.operate({ action: 'complete', id: retry.item.id, token: retry.token, result: { items: [] } });
  const test = { action: 'test-claim', id: randomUUID(), runnerId, version: lease.runner.version, token: 't'.repeat(64) };
  platform.operate(test);
  expect(activity()).toEqual({ id: runnerId, currentlyExecuting: 0, completed: 1, errors: 0 });
  platform.operate({ action: 'test-release', id: test.id, token: test.token });
  const completed = JSON.parse(String(store.db.prepare("SELECT body FROM flow_platform WHERE kind='Item' AND id=?").get(lease.item.id)!.body));
  const insert = store.db.prepare("INSERT INTO flow_platform VALUES('Item',?,?)");
  for (let index = 0; index < 501; index++) {
    const item = { ...completed, id: randomUUID() };
    insert.run(item.id, JSON.stringify(item));
  }
  const current = snapshot().flows[0];
  current.definition.stages[0].runnerId = flow.definition.stages[1].runnerId;
  platform.operate({ action: 'flow-save', id: flow.id, revision: current.revision, definition: current.definition });
  expect(snapshot().items).toHaveLength(500);
  expect(activity()).toEqual({ id: runnerId, currentlyExecuting: 0, completed: 502, errors: 0 });
});
it('shares a connection queue across flows and tests, enforcing both limits without partially claiming a stage', () => {
  const { platform, snapshot, publish, advance } = fixture();
  const connectionId = randomUUID();
  platform.operate({ action: 'connection-save', id: connectionId, name: 'Gmail', revision: 0, concurrency: 1, minIntervalMs: 1000 });
  platform.operate({ action: 'flow-create' });
  const flows = snapshot().flows;
  for (const flow of flows) {
    platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision,
      definition: { ...flow.definition, enabled: true } });
    const runner = snapshot().runners.find(runner => runner.id === flow.definition.stages[0].runnerId)!;
    platform.operate({ action: 'runner-save', id: runner.id, revision: runner.revision,
      definition: { ...runner.versions[0].definition, connections: [{ connectionId, parameter: 'gmail' }] } });
    publish(snapshot().runners.find(item => item.id === runner.id)!);
    platform.operate({ action: 'enqueue', id: flow.id });
    advance(1);
  }
  const first = platform.operate({ action: 'claim' }) as FlowLease;
  expect(first.connections).toEqual([{ connectionId, parameter: 'gmail' }]);
  expect(platform.operate({ action: 'claim' })).toBe(null);
  const waiting = snapshot().queues.filter(entry => entry.jobId !== first.item.id);
  expect(waiting).toHaveLength(2);
  expect(waiting.every(entry => entry.state === 'queued' && entry.startedAt === null)).toBe(true);
  advance(1);
  const test = { action: 'test-claim' as const, id: randomUUID(), token: 't'.repeat(64),
    runnerId: first.stage.runnerId, version: first.runner.version };
  expect(platform.operate(test)).toBe(null);
  expect(snapshot().queues.some(entry => entry.jobId === test.id && entry.key === `connection:${connectionId}`)).toBe(true);
  platform.operate({ action: 'complete', id: first.item.id, token: first.token, result: { items: [] } });
  advance(998);
  expect(platform.operate({ action: 'claim' })).toBe(null);
  advance(1);
  const second = platform.operate({ action: 'claim' }) as FlowLease;
  expect(second.item.flowId).toBe(flows[1].id);
  expect(platform.operate(test)).toBe(null);
  platform.operate({ action: 'complete', id: second.item.id, token: second.token, result: { items: [] } });
  advance(1000);
  const claimed = platform.operate(test) as RunnerTestLease;
  expect(claimed.connections[0].parameter).toBe('gmail');
  platform.operate({ action: 'test-release', id: test.id, token: test.token });
  expect(snapshot().queues).toHaveLength(0);
});
it('upgrades the untouched starter flow without rewriting old runner versions or repeatedly disabling user schedules', () => {
  const { store, snapshot } = fixture(), current = snapshot();
  const flow = current.flows[0], runner = current.runners[0];
  const removed = flow.definition.stages.splice(1, 1)[0];
  flow.definition.stages[0].next = flow.definition.stages[1].id;
  flow.definition.stages[0].ingestIntervalSeconds = 60; flow.definition.enabled = true;
  runner.versions[0].definition.source = legacyGmailSource;
  delete runner.versions[0].definition.connections;
  const originalHash = createHash('sha256').update(JSON.stringify(runner.versions[0].definition)).digest('hex');
  runner.versions[0].hash = originalHash;
  writeFlowConfigFixture(store, 'Flow', JSON.stringify(flow));
  writeFlowConfigFixture(store, 'Runner', JSON.stringify(runner));
  store.db.prepare("DELETE FROM resources WHERE kind='Runner' AND id=?").run(removed.runnerId);
  store.db.prepare("DELETE FROM flow_platform WHERE kind='Migration' AND id='gmail-fanout-v2'").run();
  const upgraded = new FlowPlatform(store);
  const result = upgraded.snapshot();
  expect(result.flows[0].definition.stages[0].ingestIntervalSeconds).toBe(0);
  expect(result.flows[0].definition.stages[1].name).toBe('Read email');
  expect(result.runners[0].versions[0]).toMatchObject({ hash: originalHash, definition: { source: legacyGmailSource } });
  expect(result.runners[0].versions.some(version => version.definition.source === gmailSource)).toBe(true);
  const edited = result.flows[0];
  edited.definition.enabled = true; edited.definition.stages[0].ingestIntervalSeconds = 120;
  upgraded.operate({ action: 'flow-save', id: edited.id, revision: edited.revision, definition: edited.definition });
  expect(new FlowPlatform(store).snapshot().flows[0].definition.stages[0].ingestIntervalSeconds).toBe(120);
});
it('moves a legacy flow timer to its ingest stage without enabling or resetting it on reopen', () => {
  const { store, snapshot } = fixture(), flow = snapshot().flows[0];
  delete flow.definition.stages[0].ingestIntervalSeconds;
  const legacy = { ...flow, definition: { ...flow.definition, enabled: true, intervalSeconds: 180 } };
  writeFlowConfigFixture(store, 'Flow', JSON.stringify(legacy));
  const updated = new FlowPlatform(store).snapshot().flows[0];
  expect(updated.definition).not.toHaveProperty('intervalSeconds');
  expect(updated.definition.enabled).toBe(true);
  expect(updated.definition.stages[0].ingestIntervalSeconds).toBe(180);
  expect(new FlowPlatform(store).snapshot().flows[0].revision).toBe(updated.revision);
});
it('reports connection-wide and flow-scoped running counts against the actual shared concurrency limit', () => {
  const { platform, snapshot, publish } = fixture(), connectionId = randomUUID();
  platform.operate({ action: 'connection-save', id: connectionId, name: 'Gmail', revision: 0, concurrency: 4, minIntervalMs: 0 });
  platform.operate({ action: 'flow-create' });
  const [flow, other] = snapshot().flows;
  platform.operate({ action: 'flow-save', id: other.id, revision: other.revision,
    definition: { ...other.definition, enabled: true } });
  flow.definition.stages[1].concurrency = 2;
  platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
  for (const id of [flow.definition.stages[0].runnerId, flow.definition.stages[1].runnerId, other.definition.stages[0].runnerId]) {
    const runner = snapshot().runners.find(runner => runner.id === id)!;
    platform.operate({ action: 'runner-save', id, revision: runner.revision,
      definition: { ...runner.versions[0].definition, connections: [{ connectionId, parameter: 'gmail' }] } });
    publish(snapshot().runners.find(runner => runner.id === id)!);
  }
  const activity = () => platform.operate({ action: 'snapshot', flowId: flow.id }) as FlowSnapshot;
  platform.operate({ action: 'enqueue', id: flow.id });
  const ingest = platform.operate({ action: 'claim' }) as FlowLease;
  platform.operate({ action: 'complete', id: ingest.item.id, token: ingest.token,
    result: { items: [{ sourceId: 'one' }, { sourceId: 'two' }] } });
  const first = platform.operate({ action: 'claim' }) as FlowLease;
  const second = platform.operate({ action: 'claim' }) as FlowLease;
  platform.operate({ action: 'enqueue', id: other.id });
  const foreign = platform.operate({ action: 'claim' }) as FlowLease;
  const test = { action: 'test-claim', id: randomUUID(), token: 's'.repeat(64), runnerId: first.stage.runnerId, version: first.runner.version };
  expect(platform.operate(test)).toBeTruthy();
  expect(activity().flowActivity?.currentlyExecuting).toBe(2);
  expect(activity().connectionActivity).toEqual([{ id: connectionId, name: 'Gmail', totalExecuting: 4, flowExecuting: 2, concurrency: 4 }]);
  platform.operate({ action: 'complete', id: first.item.id, token: first.token, result: { items: [] } });
  platform.operate({ action: 'complete', id: second.item.id, token: second.token, error: 'Synthetic failure' });
  expect(activity().flowActivity?.currentlyExecuting).toBe(0);
  expect(activity().connectionActivity[0]).toMatchObject({ totalExecuting: 2, flowExecuting: 0 });
  platform.operate({ action: 'test-release', id: test.id, token: test.token });
  platform.operate({ action: 'complete', id: foreign.item.id, token: foreign.token, result: { items: [] } });
  expect(activity().connectionActivity[0].totalExecuting).toBe(0);
});
it('manually processes an ingest once and then one queued transform item, archiving successful items outside live queues', () => {
  const { platform, snapshot, publish } = fixture(false);
  snapshot().runners.forEach(publish);
  const flow = snapshot().flows[0], ingest = flow.definition.stages[0], transform = flow.definition.stages[1];
  const process = (stageId: string) => platform.operate({ action: 'process-claim', flowId: flow.id, stageId }) as FlowLease;
  const live = (stageId: string) => (platform.operate({ action: 'snapshot', flowId: flow.id, stageId }) as FlowSnapshot).items;
  const first = process(ingest.id);
  expect(first.item.stageId).toBe(ingest.id);
  expect(flow.definition.enabled).toBe(false);
  expect(ingest.ingestIntervalSeconds).toBe(0);
  platform.operate({ action: 'complete', id: first.item.id, token: first.token,
    result: { items: [{ sourceId: 'one' }, { sourceId: 'two' }] }, logs: 'Ingest finished' });
  expect(live(ingest.id)).toHaveLength(0);
  expect(live(transform.id)).toHaveLength(2);
  expect(snapshot().items.find(item => item.id === first.item.id)).toMatchObject({ state: 'succeeded', logs: 'Ingest finished' });
  expect(snapshot().stageCounts.some(count => count.state === 'succeeded')).toBe(false);
  const next = process(transform.id);
  expect(live(transform.id).filter(item => item.state === 'running')).toHaveLength(1);
  expect(live(transform.id).filter(item => item.state === 'queued')).toHaveLength(1);
  expect(() => process(transform.id)).toThrow('busy or throttled');
  platform.operate({ action: 'complete', id: next.item.id, token: next.token, result: { items: [] } });
  const last = process(transform.id);
  platform.operate({ action: 'complete', id: last.item.id, token: last.token, error: 'Synthetic failure' });
  expect(live(transform.id)).toHaveLength(1);
  expect(live(transform.id)[0].state).toBe('quarantined');
  expect(() => process(transform.id)).toThrow('No queued item');
  const edited = snapshot().flows[0];
  edited.definition.stages = edited.definition.stages.filter(stage => stage.id !== transform.id);
  edited.definition.stages[0].next = edited.definition.stages[1].id;
  expect(() => platform.operate({ action: 'flow-save', id: edited.id, revision: edited.revision,
    definition: edited.definition })).toThrow('Resolve quarantined items');
});
it('does not leave an unexpected ingest queued after a manual Process is blocked by a shared connection', () => {
  const { platform, snapshot, publish } = fixture(false), connectionId = randomUUID();
  platform.operate({ action: 'connection-save', id: connectionId, name: 'Gmail', revision: 0, concurrency: 1, minIntervalMs: 0 });
  platform.operate({ action: 'flow-create' });
  const flows = snapshot().flows;
  for (const flow of flows) {
    const runner = snapshot().runners.find(runner => runner.id === flow.definition.stages[0].runnerId)!;
    platform.operate({ action: 'runner-save', id: runner.id, revision: runner.revision,
      definition: { ...runner.versions[0].definition, connections: [{ connectionId, parameter: 'gmail' }] } });
    publish(snapshot().runners.find(item => item.id === runner.id)!);
  }
  platform.operate({ action: 'process-claim', flowId: flows[0].id, stageId: flows[0].definition.stages[0].id });
  const before = snapshot().queues;
  for (let click = 0; click < 5; click++) {
    expect(() => platform.operate({ action: 'process-claim', flowId: flows[1].id, stageId: flows[1].definition.stages[0].id })).toThrow('busy or throttled');
  }
  expect(snapshot().items.filter(item => item.flowId === flows[1].id)).toHaveLength(0);
  expect(snapshot().queues).toEqual(before);
});
it.each(['master', 'stage'])('does not let %s-paused queue entries block enabled flows or explicit tests sharing a connection', pause => {
  const { platform, snapshot, publish, advance } = fixture(false), connectionId = randomUUID();
  platform.operate({ action: 'connection-save', id: connectionId, name: 'Shared', revision: 0, concurrency: 1, minIntervalMs: 1000 });
  platform.operate({ action: 'flow-create' });
  const [paused, automatic] = snapshot().flows;
  for (const flow of [paused, automatic]) {
    const runner = snapshot().runners.find(runner => runner.id === flow.definition.stages[0].runnerId)!;
    platform.operate({ action: 'runner-save', id: runner.id, revision: runner.revision,
      definition: { ...runner.versions[0].definition, connections: [{ connectionId, parameter: 'gmail' }] } });
    publish(snapshot().runners.find(entry => entry.id === runner.id)!);
    platform.operate({ action: 'enqueue', id: flow.id });
    advance(1);
  }
  platform.operate({ action: 'flow-save', id: automatic.id, revision: automatic.revision,
    definition: { ...automatic.definition, enabled: true } });
  if (pause === 'stage') {
    paused.definition.enabled = true; paused.definition.stages[0].enabled = false;
    platform.operate({ action: 'flow-save', id: paused.id, revision: paused.revision, definition: paused.definition });
  }
  const lease = platform.operate({ action: 'claim' }) as FlowLease;
  expect(lease.item.flowId).toBe(automatic.id);
  const runner = snapshot().runners.find(entry => entry.id === paused.definition.stages[0].runnerId)!;
  const test = { action: 'test-claim', id: randomUUID(), runnerId: runner.id, version: runner.publishedVersion!, token: 'r'.repeat(64) };
  expect(platform.operate(test)).toBeNull();
  platform.operate({ action: 'complete', id: lease.item.id, token: lease.token, result: { items: [] } });
  expect(platform.operate(test)).toBeNull();
  advance(1000);
  expect(platform.operate(test)).toBeTruthy();
  platform.operate({ action: 'test-release', id: test.id, token: test.token });
  expect(snapshot().items.filter(item => item.flowId === paused.id && item.state === 'queued')).toHaveLength(1);
  expect(platform.operate({ action: 'claim' })).toBeNull();
});
it('wires Gmail starter drafts once without changing old versions or undoing an explicit user binding removal', () => {
  const { platform, snapshot } = fixture(), connectionId = randomUUID();
  const gmailRunners = () => snapshot().runners.filter(runner => ['List messages', 'Read email'].includes(runner.name));
  const originals = gmailRunners().map(runner => runner.versions[0]);
  platform.operate({ action: 'connection-save', id: connectionId, name: 'Gmail', revision: 0, concurrency: 1, minIntervalMs: 0 });
  platform.operate({ action: 'gmail-bootstrap', connectionId });
  for (const [index, runner] of gmailRunners().entries()) {
    expect(runner.versions[0]).toEqual(originals[index]);
    expect(runner.publishedVersion).toBe(null);
    expect(runner.versions[1].definition.connections).toEqual([{ connectionId, parameter: 'gmail' }]);
  }
  platform.operate({ action: 'gmail-bootstrap', connectionId });
  expect(snapshot().runners[0].versions).toHaveLength(2);
  const runner = snapshot().runners[0];
  platform.operate({ action: 'runner-save', id: runner.id, revision: runner.revision,
    definition: { ...runner.versions[1].definition, connections: [] } });
  platform.operate({ action: 'gmail-bootstrap', connectionId });
  expect(snapshot().runners[0].versions.at(-1)?.definition.connections).toEqual([]);
});
it('preserves custom starter edits and the published selection when adding the Gmail connection', () => {
  const { platform, snapshot, publish } = fixture(), connectionId = randomUUID();
  const original = snapshot().runners[0]; publish(original);
  const current = snapshot().runners[0], source = current.versions[0].definition.source + '\n// User adjustment';
  platform.operate({ action: 'runner-save', id: current.id, revision: current.revision,
    definition: { ...current.versions[0].definition, source } });
  platform.operate({ action: 'connection-save', id: connectionId, name: 'Gmail', revision: 0, concurrency: 1, minIntervalMs: 0 });
  platform.operate({ action: 'gmail-bootstrap', connectionId });
  const updated = snapshot().runners[0];
  expect(updated.publishedVersion).toBe(1);
  expect(updated.versions.at(-1)?.definition).toMatchObject({
    source, connections: [{ connectionId, parameter: 'gmail' }],
  });
});

import { beforeAll, expect, it } from 'vitest';
import { openStore } from '../src/store';
import { loadKinds } from '../src/kinds/loader';
import { FlowPlatform } from '../src/flows';
import { createGmailFlowFixture, writeFlowConfigFixture } from './flowConfigFixture';
import type { FlowLease, FlowSnapshot, IngestScan } from '../src/flowPolicy';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { gmailSource, gmailIndexedSource } from '../src/flowTemplates';

beforeAll(() => loadKinds());

it.each([
  { origin: false, next: false },
  { origin: true, next: false },
  { origin: false, next: true },
])('respects source-ID deduplication in later indexed scans (origin=$origin, next=$next)', async ({ origin, next }) => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-optional-index-')), filename = join(directory, 'store.sqlite');
  let now = Date.now(), store = openStore(filename), platform = new FlowPlatform(store, () => now);
  createGmailFlowFixture(store);
  try {
    const initial = platform.snapshot(), flow = initial.flows[0], [ingest, dedup, read] = flow.definition.stages;
    ingest.deduplicateBySourceId = origin; dedup.deduplicateBySourceId = next;
    ingest.settings.batchSize = 1;
    platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
    for (const runner of initial.runners) {
      platform.operate({ action: 'runner-image', id: runner.id, version: 1, hash: runner.versions[0].hash,
        image: 'sha256:' + 'f'.repeat(64) });
      platform.operate({ action: 'runner-publish', id: runner.id, version: 1,
        revision: platform.snapshot().runners.find(candidate => candidate.id === runner.id)!.revision });
    }
    const claim = (stageId: string) => platform.operate({ action: 'process-claim', flowId: flow.id, stageId }) as FlowLease;
    const firstPayload = { sourceId: 'mail-123', title: 'Original subject', body: 'Original content' };
    const updatedPayload = { ...firstPayload, title: 'Updated subject', body: 'Updated content' };
    const newPayload = { sourceId: 'mail-456', title: 'New subject' };
    const first = claim(ingest.id), firstScan = first.item.payload.indexScan as IngestScan;
    platform.operate({ action: 'complete', id: first.item.id, token: first.token, result: { items: [], indexPage: {
      scanId: firstScan.id, nextPageToken: null,
      entries: [{ sourceId: firstPayload.sourceId, sortAt: firstScan.windowStart + 1000, payload: firstPayload }],
    } } });
    const accepted = claim(dedup.id);
    platform.operate({ action: 'complete', id: accepted.item.id, token: accepted.token, result: { items: [accepted.item.payload] } });
    const reading = claim(read.id);
    platform.operate({ action: 'complete', id: reading.item.id, token: reading.token, result: { items: [] } });
    now += 60000;
    const later = claim(ingest.id), scan = later.item.payload.indexScan as IngestScan;
    expect(later.item.runId).not.toBe(first.item.runId);
    expect(scan.id).not.toBe(firstScan.id);
    const entry = (payload: Record<string, unknown>, offset: number) => ({
      sourceId: String(payload.sourceId), sortAt: scan.windowStart + offset, payload,
    });
    const page = { action: 'complete', id: later.item.id, token: later.token, result: { items: [], indexPage: {
      scanId: scan.id, entries: [entry(firstPayload, 1000)], nextPageToken: 'next-page',
    } } };
    platform.operate(page);
    expect(platform.snapshot({ flowId: flow.id, stageId: dedup.id }).items).toHaveLength(0);
    store.close(); store = openStore(filename); platform = new FlowPlatform(store, () => now);
    expect(() => platform.operate(page)).toThrow('Stale');
    expect(() => platform.operate({ action: 'retry', id: later.item.id })).toThrow('Only quarantined');
    const continuation = claim(ingest.id);
    expect(continuation.item.runId).toBe(later.item.runId);
    expect(continuation.item.payload.indexScan).toEqual({ ...scan, pageToken: 'next-page' });
    platform.operate({ action: 'complete', id: continuation.item.id, token: continuation.token, error: 'Transient scan failure' });
    platform.operate({ action: 'retry', id: continuation.item.id });
    const retry = claim(ingest.id);
    expect(retry.item.id).toBe(continuation.item.id);
    const completion = { action: 'complete', id: retry.item.id, token: retry.token, result: { items: [], indexPage: {
      scanId: scan.id, entries: [entry(updatedPayload, 1000), entry(newPayload, 2000)], nextPageToken: null,
    } } };
    platform.operate(completion);
    const queued = platform.snapshot({ flowId: flow.id, stageId: dedup.id }).items;
    expect(queued.map(item => item.payload)).toEqual([origin || next ? newPayload : updatedPayload]);
    expect(platform.snapshot({ flowId: flow.id }).ingestCheckpoint).toMatchObject({
      acceptedCount: origin || next ? 2 : 1, lastSourceId: origin || next ? newPayload.sourceId : updatedPayload.sourceId,
    });
    const duplicates = platform.snapshot({ flowId: flow.id, stageId: next ? dedup.id : ingest.id, deadLetterQueue: 'Duplicates' }).items;
    expect(duplicates.map(item => item.payload)).toEqual(origin || next ? [firstPayload] : []);
    store.close(); store = openStore(filename); platform = new FlowPlatform(store, () => now);
    expect(() => platform.operate(completion)).toThrow('Stale');
    expect(() => platform.operate({ action: 'retry', id: retry.item.id })).toThrow('Only quarantined');
    expect(platform.snapshot({ flowId: flow.id, stageId: dedup.id }).items).toEqual(queued);
    expect(platform.snapshot({ flowId: flow.id, stageId: next ? dedup.id : ingest.id, deadLetterQueue: 'Duplicates' }).items).toEqual(duplicates);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

it('keeps early ID acceptance and Duplicates durable while the original read is in flight or retried', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-dedup-index-')), filename = join(directory, 'store.sqlite');
  let store = openStore(filename), platform = new FlowPlatform(store);
  createGmailFlowFixture(store);
  try {
    const initial = platform.snapshot(), flow = initial.flows[0], [ingest, dedup, read] = flow.definition.stages;
    for (const runner of initial.runners) {
      platform.operate({ action: 'runner-image', id: runner.id, version: 1, hash: runner.versions[0].hash,
        image: 'sha256:' + 'f'.repeat(64) });
      platform.operate({ action: 'runner-publish', id: runner.id, version: 1,
        revision: platform.snapshot().runners.find(candidate => candidate.id === runner.id)!.revision });
    }
    const claim = (stageId: string) => platform.operate({ action: 'process-claim', flowId: flow.id, stageId }) as FlowLease;
    const scan = () => {
      const lease = claim(ingest.id), scan = lease.item.payload.indexScan as IngestScan;
      const payload = { sourceId: 'connection:one', messageId: 'one', title: 'Listed subject' };
      platform.operate({ action: 'complete', id: lease.item.id, token: lease.token, result: { items: [],
        indexPage: { scanId: scan.id, nextPageToken: null, entries: [payload, payload].map(payload => ({
          sourceId: payload.sourceId, sortAt: scan.windowStart + 1000, payload,
        })) } } });
    };
    scan();
    expect(platform.snapshot({ flowId: flow.id, stageId: dedup.id }).items).toHaveLength(1);
    const accepted = claim(dedup.id);
    platform.operate({ action: 'complete', id: accepted.item.id, token: accepted.token, result: { items: [accepted.item.payload] } });
    const reading = claim(read.id);
    store.close(); store = openStore(filename); platform = new FlowPlatform(store);
    scan();
    expect(platform.snapshot({ flowId: flow.id, stageId: read.id }).items).toHaveLength(1);
    expect(platform.snapshot({ flowId: flow.id }).ingestCheckpoint?.acceptedCount).toBe(1);
    const duplicates = platform.snapshot({ flowId: flow.id, stageId: dedup.id, deadLetterQueue: 'Duplicates' }).items;
    expect(duplicates).toHaveLength(2);
    expect(duplicates.every(item => item.payload.title === 'Listed subject' && item.error === null && item.bugId === null)).toBe(true);
    expect(store.listDocuments({ kind: 'Topic' })).toHaveLength(0);
    platform.operate({ action: 'complete', id: reading.item.id, token: reading.token, error: 'Synthetic transient read failure' });
    platform.operate({ action: 'retry', id: reading.item.id });
    store.close(); store = openStore(filename); platform = new FlowPlatform(store);
    const retry = claim(read.id);
    expect(retry.item.id).toBe(reading.item.id);
    expect(retry.item.payload).toEqual(reading.item.payload);
    platform.operate({ action: 'complete', id: retry.item.id, token: retry.token, result: { items: [retry.item.payload] } });
    expect(platform.snapshot({ flowId: flow.id, stageId: read.id }).items).toHaveLength(0);
    expect(platform.snapshot({ flowId: flow.id, stageId: dedup.id, deadLetterQueue: 'Duplicates' }).items).toHaveLength(2);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

it('prepares an indexed upgrade as a draft and preserves the authored legacy query when that draft is published', () => {
  const store = openStore(':memory:');
  try {
    let platform = new FlowPlatform(store);
    createGmailFlowFixture(store);
    const initial = platform.snapshot(), runner = initial.runners[0], flow = initial.flows[0], image = 'sha256:' + 'd'.repeat(64);
    runner.versions[0].definition.source = gmailSource;
    delete runner.versions[0].definition.ingestMode;
    runner.versions[0].hash = createHash('sha256').update(JSON.stringify(runner.versions[0].definition)).digest('hex');
    runner.versions[0].image = image; runner.publishedVersion = 1;
    flow.definition.stages[0].settings = { query: 'in:inbox newer_than:7d', batchSize: 10 };
    writeFlowConfigFixture(store, 'Runner', JSON.stringify(runner));
    writeFlowConfigFixture(store, 'Flow', JSON.stringify(flow));
    store.db.prepare("DELETE FROM flow_platform WHERE kind='Migration' AND id='gmail-oldest-index-v1'").run();
    platform = new FlowPlatform(store);
    const upgraded = platform.snapshot().runners[0], draft = upgraded.versions.at(-1)!;
    expect(upgraded.publishedVersion).toBe(1);
    expect(draft.definition).toMatchObject({ source: gmailIndexedSource, ingestMode: 'indexed' });
    expect(platform.snapshot().flows[0].definition.stages[0].settings.query).toBe('in:inbox newer_than:7d');
    platform.operate({ action: 'runner-image', id: runner.id, version: draft.version, hash: draft.hash, image });
    platform.operate({ action: 'runner-tested', id: runner.id, version: draft.version, image, passed: true });
    const beforePublish = platform.snapshot().flows[0], document = store.getDocument({ kind: 'Flow', id: flow.id });
    platform.operate({ action: 'runner-publish', id: runner.id, version: draft.version, revision: platform.snapshot().runners[0].revision });
    expect(platform.snapshot().runners[0].publishedVersion).toBe(draft.version);
    expect(platform.snapshot().flows[0]).toEqual(beforePublish);
    expect(store.getDocument({ kind: 'Flow', id: flow.id })).toEqual(document);
  } finally { store.close(); }
});

it('waits for all pages, resumes after restart, then hands off the oldest unseen titles exactly once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-index-'));
  let store = openStore(join(directory, 'store.sqlite'));
  let now = Date.now(), platform = new FlowPlatform(store, () => now);
  createGmailFlowFixture(store);
  const snapshot = () => platform.operate({ action: 'snapshot' }) as FlowSnapshot;
  const claim = () => platform.operate({ action: 'claim' }) as FlowLease;
  try {
    let flow = snapshot().flows[0];
    flow.definition.enabled = true;
    flow.definition.stages[0].settings.batchSize = 2;
    platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
    const runner = snapshot().runners[0], version = runner.versions[0], image = 'sha256:' + 'a'.repeat(64);
    platform.operate({ action: 'runner-image', id: runner.id, version: 1, hash: version.hash, image });
    platform.operate({ action: 'runner-tested', id: runner.id, version: 1, image, passed: true });
    platform.operate({ action: 'runner-publish', id: runner.id, version: 1, revision: snapshot().runners[0].revision });
    flow = snapshot().flows[0];
    const ingest = flow.definition.stages[0], next = flow.definition.stages[1];
    store.db.prepare('INSERT INTO flow_receipts VALUES(?,?,?)').run(flow.id, next.id, 'already-queued');
    platform.operate({ action: 'enqueue', id: flow.id });
    const first = claim(), scan = first.item.payload.indexScan as IngestScan;
    const entry = (sourceId: string, offset: number) => ({
      sourceId, sortAt: scan.windowStart + offset, payload: { sourceId, messageId: sourceId, title: `Title ${sourceId}` },
    });
    const page = (lease: FlowLease, entries: ReturnType<typeof entry>[], token: string | null) => ({
      action: 'complete', id: lease.item.id, token: lease.token,
      result: { items: [], indexPage: { scanId: scan.id, entries, nextPageToken: token } }, logs: '',
    });
    platform.operate(page(first, [entry('newest', 3000), entry('already-queued', 1)], 'second-page'));
    expect(snapshot().items.filter(item => item.stageId === next.id)).toHaveLength(0);
    store.close();
    store = openStore(join(directory, 'store.sqlite')); platform = new FlowPlatform(store, () => now);
    now += 1000;
    const second = claim();
    expect(second.item.payload.indexScan).toEqual({ ...scan, pageToken: 'second-page' });
    expect(second.runner.version).toBe(first.runner.version);
    const complete = page(second, [entry('tie-b', 1000), entry('tie-a', 1000)], null);
    platform.operate(complete);
    expect(() => platform.operate(complete)).toThrow('Stale');
    const queued = snapshot().items.filter(item => item.stageId === next.id);
    expect(queued.map(item => item.payload.sourceId).sort()).toEqual(['tie-a', 'tie-b']);
    expect(queued.every(item => String(item.payload.title).startsWith('Title'))).toBe(true);
    const checkpoint = store.db.prepare("SELECT body FROM flow_platform WHERE kind='IngestCheckpoint' AND id=?").get(flow.id)!;
    expect(JSON.parse(String(checkpoint.body))).toMatchObject({ acceptedCount: 3, lastSourceId: 'tie-b', lastSortAt: scan.windowStart + 1000 });
    // A later poll must not re-list accepted IDs, even though no Email topic exists yet.
    platform.operate({ action: 'enqueue', id: flow.id });
    const later = claim(), laterScan = later.item.payload.indexScan as IngestScan;
    platform.operate({ action: 'complete', id: later.item.id, token: later.token, logs: '',
      result: { items: [], indexPage: { scanId: laterScan.id,
        entries: [entry('tie-a', 1000), entry('tie-b', 1000), entry('newest', 3000)], nextPageToken: null } } });
    expect(snapshot().items.filter(item => item.stageId === next.id)).toHaveLength(3);
    expect(snapshot().items.filter(item => item.stageId === next.id && item.payload.sourceId === 'newest')).toHaveLength(1);
    platform.operate({ action: 'enqueue', id: flow.id });
    const empty = claim(), emptyScan = empty.item.payload.indexScan as IngestScan;
    platform.operate({ action: 'complete', id: empty.item.id, token: empty.token,
      result: { items: [], indexPage: { scanId: emptyScan.id, entries: [], nextPageToken: null } } });
    expect(platform.snapshot({ flowId: flow.id }).ingestCheckpoint).toMatchObject({ acceptedCount: 4, lastSourceId: 'newest' });
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});
it('restarts an expired page token inside the same window without emitting a partial index', () => {
  const store = openStore(':memory:');
  try {
    const platform = new FlowPlatform(store);
    createGmailFlowFixture(store);
    const initial = platform.snapshot(), runner = initial.runners[0], flow = initial.flows[0];
    const image = 'sha256:' + 'c'.repeat(64);
    platform.operate({ action: 'runner-image', id: runner.id, version: 1, hash: runner.versions[0].hash, image });
    platform.operate({ action: 'runner-tested', id: runner.id, version: 1, image, passed: true });
    platform.operate({ action: 'runner-publish', id: runner.id, version: 1, revision: platform.snapshot().runners[0].revision });
    const first = platform.operate({ action: 'process-claim', flowId: flow.id, stageId: flow.definition.stages[0].id }) as FlowLease;
    const scan = first.item.payload.indexScan as IngestScan;
    platform.operate({ action: 'complete', id: first.item.id, token: first.token,
      result: { items: [], indexPage: { scanId: scan.id, entries: [], nextPageToken: 'expired-token' } } });
    const second = platform.operate({ action: 'claim' }) as FlowLease;
    platform.operate({ action: 'complete', id: second.item.id, token: second.token,
      result: { items: [], indexPage: { scanId: scan.id, entries: [], nextPageToken: null, restart: true } } });
    const resumed = platform.operate({ action: 'claim' }) as FlowLease;
    expect(resumed.item.payload.indexScan).toMatchObject({ windowStart: scan.windowStart, windowEnd: scan.windowEnd,
      pageToken: null, restartCount: 1 });
    expect((resumed.item.payload.indexScan as IngestScan).id).not.toBe(scan.id);
    expect(platform.snapshot().items.filter(item => item.stageId === flow.definition.stages[1].id)).toHaveLength(0);
  } finally { store.close(); }
});

it('durably authorizes only one manual batch across pages and restart, leaving all ten downstream items paused', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wm-manual-index-'));
  const filename = join(directory, 'store.sqlite');
  let store = openStore(filename), platform = new FlowPlatform(store);
  createGmailFlowFixture(store);
  try {
    const { flows: [flow], runners } = platform.snapshot(), [ingest, read] = flow.definition.stages;
    ingest.enabled = false; read.enabled = false;
    platform.operate({ action: 'flow-save', id: flow.id, revision: flow.revision, definition: flow.definition });
    for (const runner of runners) {
      platform.operate({ action: 'runner-image', id: runner.id, version: 1, hash: runner.versions[0].hash,
        image: 'sha256:' + 'e'.repeat(64) });
      platform.operate({ action: 'runner-publish', id: runner.id, version: 1,
        revision: platform.snapshot().runners.find(entry => entry.id === runner.id)!.revision });
    }
    // An ordinary queued poll is not permission to execute a paused flow.
    platform.operate({ action: 'enqueue', id: flow.id });
    expect(platform.operate({ action: 'claim' })).toBeNull();
    const first = platform.operate({ action: 'process-claim', flowId: flow.id, stageId: ingest.id }) as FlowLease;
    const scan = first.item.payload.indexScan as IngestScan;
    const entry = (index: number) => ({ sourceId: `mail-${index}`, sortAt: scan.windowStart + index,
      payload: { sourceId: `mail-${index}`, title: `Title ${index}` } });
    platform.operate({ action: 'complete', id: first.item.id, token: first.token, result: { items: [], indexPage: {
      scanId: scan.id, entries: Array.from({ length: 5 }, (_, index) => entry(index)), nextPageToken: 'next',
    } } });
    expect(platform.snapshot().items.filter(item => item.stageId === read.id)).toHaveLength(0);
    store.close();
    store = openStore(filename); platform = new FlowPlatform(store);
    const second = platform.operate({ action: 'claim' }) as FlowLease;
    expect(second.item.runId).toBe(first.item.runId);
    expect(second.item.payload.indexScan).toMatchObject({ id: scan.id, pageToken: 'next', batchSize: 10 });
    platform.operate({ action: 'complete', id: second.item.id, token: second.token, result: { items: [], indexPage: {
      scanId: scan.id, entries: Array.from({ length: 8 }, (_, index) => entry(index + 5)), nextPageToken: null,
    } } });
    const downstream = platform.snapshot().items.filter(item => item.stageId === read.id);
    expect(downstream).toHaveLength(10);
    expect(downstream.every(item => item.state === 'queued')).toBe(true);
    expect(new Set(downstream.map(item => item.payload.sourceId)).size).toBe(10);
    expect(platform.snapshot({ flowId: flow.id }).ingestCheckpoint?.acceptedCount).toBe(10);
    expect(platform.operate({ action: 'claim' })).toBeNull();
    platform.operate({ action: 'enqueue', id: flow.id });
    expect(platform.operate({ action: 'claim' })).toBeNull();
    const unapproved = store.db.prepare(`SELECT COUNT(*) AS count FROM flow_platform WHERE kind='Item'
      AND json_extract(body,'$.manualIngestBatch')=1 AND json_extract(body,'$.state')='queued'`).get()!;
    expect(unapproved.count).toBe(0);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

it('does not advance or emit on an invalid page and resumes the same scan after a failure', () => {
  const store = openStore(':memory:');
  try {
    const platform = new FlowPlatform(store);
    createGmailFlowFixture(store);
    const initial = platform.snapshot(), runner = initial.runners[0], flow = initial.flows[0], image = 'sha256:' + 'b'.repeat(64);
    platform.operate({ action: 'runner-image', id: runner.id, version: 1, hash: runner.versions[0].hash, image });
    platform.operate({ action: 'runner-tested', id: runner.id, version: 1, image, passed: true });
    platform.operate({ action: 'runner-publish', id: runner.id, version: 1, revision: platform.snapshot().runners[0].revision });
    const first = platform.operate({ action: 'process-claim', flowId: flow.id, stageId: flow.definition.stages[0].id }) as FlowLease;
    const scan = first.item.payload.indexScan as IngestScan;
    expect(() => platform.operate({ action: 'complete', id: first.item.id, token: first.token, result: {
      items: [], indexPage: { scanId: scan.id, nextPageToken: null,
        entries: [{ sourceId: 'outside', sortAt: scan.windowStart - 1, payload: { sourceId: 'outside' } }] },
    } })).toThrow('outside');
    expect(store.db.prepare('SELECT COUNT(*) AS count FROM flow_ingest_index').get()!.count).toBe(0);
    platform.operate({ action: 'complete', id: first.item.id, token: first.token, error: 'Transient Gmail failure' });
    platform.operate({ action: 'retry', id: first.item.id });
    const retry = platform.operate({ action: 'claim' }) as FlowLease;
    expect(retry.item.payload.indexScan).toEqual(scan);
    platform.operate({ action: 'complete', id: retry.item.id, token: retry.token,
      result: { items: [], indexPage: { scanId: scan.id, entries: [], nextPageToken: null } } });
    expect(platform.snapshot().items.filter(item => item.stageId === flow.definition.stages[1].id)).toHaveLength(0);
  } finally { store.close(); }
});

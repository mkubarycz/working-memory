import { fetch as authenticatedFetch } from '../../tests/authenticatedFixture';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openStore, type Store, type DocumentChange } from '../src/store';
import { startServer, type RunningServer } from '../../tests/authenticatedFixture';
import { loadKinds } from '../src/kinds/loader';
import { ControlPlaneClient } from '../../tests/authenticatedFixture';
import { parseDocumentChanges, type DocumentChanges } from '../../shared/documentChanges';
import { FlowPlatform } from '../src/flows';
import { passThroughSource } from '../src/flowTemplates';
import { randomUUID } from 'node:crypto';

let store: Store;
let server: RunningServer | undefined;
const clients: ControlPlaneClient[] = [];

beforeAll(async () => { await loadKinds(); });
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(clients.splice(0).map((client) => client.dispose()));
  await server?.close();
  server = undefined;
  store?.close();
});

describe('committed document changes', () => {
  it('discards outer rollbacks and keeps successful writes around caught nested rollbacks', () => {
    store = openStore(':memory:');
    const first = store.createDocument({ kind: 'Topic', spec: { title: 'First' } });
    const changed = vi.fn((_changes: DocumentChange[]) => store.db.isTransaction);
    store.onDocumentsChanged(changed);
    expect(() => store.transaction(() => {
      store.updateDocument({ id: first.metadata.id, expectedResourceVersion: first.metadata.resourceVersion,
        spec: { title: 'Outer rollback' } });
      store.createDocument({ kind: 'Topic', spec: { title: 'Ghost' } });
      throw new Error('Roll back outer');
    })).toThrow('Roll back outer');
    expect(changed).not.toHaveBeenCalled();
    expect(store.getDocument({ id: first.metadata.id })).toEqual(first);
    expect(store.getResourceVersion()).toBe(first.metadata.resourceVersion);
    const committed = store.transaction(() => {
      const updated = store.updateDocument({ id: first.metadata.id,
        expectedResourceVersion: first.metadata.resourceVersion, spec: { title: 'Committed' } });
      expect(() => store.transaction(() => {
        store.createDocument({ kind: 'Topic', spec: { title: 'Nested ghost' } });
        store.updateDocument({ id: first.metadata.id, expectedResourceVersion: updated.metadata.resourceVersion,
          spec: { title: 'Nested rollback' } });
        throw new Error('Roll back nested');
      })).toThrow('Roll back nested');
      expect(() => store.updateDocument({ id: first.metadata.id, expectedResourceVersion: 999, spec: {} }))
        .toThrow('Conflict');
      expect(store.getDocument({ id: first.metadata.id })).toEqual(updated);
      const second = store.transaction(() => store.createDocument({ kind: 'Topic', spec: { title: 'Second' } }));
      expect(changed).not.toHaveBeenCalled();
      return [updated, second];
    });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.calls[0][0]).toEqual(committed.map(document => ({
      id: document.metadata.id, kind: 'Topic', resourceVersion: document.metadata.resourceVersion, deleted: false,
    })));
    expect(changed.mock.calls[0][0].map(change => change.resourceVersion))
      .toEqual([first.metadata.resourceVersion + 1, first.metadata.resourceVersion + 2]);
    expect(changed.mock.results.map(result => result.value)).toEqual([false]);
    expect(store.listDocuments({ kind: 'Topic' })).toHaveLength(2);
    expect(store.getResourceVersion()).toBe(committed[1].metadata.resourceVersion);
  });

  it('delivers reentrant commits to all listeners in resource-version order', () => {
    store = openStore(':memory:');
    store.onDocumentsChanged(changes => {
      if (changes[0].resourceVersion === 1) store.createDocument({ kind: 'Topic', spec: { title: 'Reentrant' } });
    });
    const changed = vi.fn();
    store.onDocumentsChanged(changed);
    store.createDocument({ kind: 'Topic', spec: { title: 'First commit' } });
    expect(changed.mock.calls.flatMap(([changes]) => changes.map((change: DocumentChange) => change.resourceVersion)))
      .toEqual([1, 2]);
  });

  it('rejects unmanaged document-writing transactions instead of emitting uncommitted changes', () => {
    store = openStore(':memory:');
    const changed = vi.fn();
    store.onDocumentsChanged(changed);
    store.db.exec('SAVEPOINT unmanaged');
    try {
      expect(() => store.createDocument({ kind: 'Topic' })).toThrow('must use Store.transaction()');
      expect(store.getResourceVersion()).toBe(0);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      store.db.exec('ROLLBACK TO unmanaged; RELEASE unmanaged');
    }
    store.createDocument({ kind: 'Topic' });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('discards earlier Runner writes when a production Flow transaction fails and publishes a successful retry', () => {
    store = openStore(':memory:');
    const platform = new FlowPlatform(store);
    const connection = store.createDocument({ kind: 'Connection', spec: { name: 'Disposable Working Memory' } });
    const type = store.createDocument({ kind: 'TopicType', spec: { label: 'Email' } });
    const runners = [passThroughSource, 'module.exports = async () => ({ items: [] });'].map((source, index) =>
      store.createDocument({ kind: 'Runner', spec: { definition: {
        name: `Creation ${index}`, description: '', source, timeoutMs: 30000, connections: [],
      } } }));
    for (const runner of runners) store.createDocument({ kind: 'Flow', spec: { definition: {
      name: `Flow ${runner.metadata.id}`, enabled: false, stages: [{
        id: randomUUID(), name: 'Document Creation', runnerId: runner.metadata.id, topicTypeId: type.metadata.id,
        connectionId: null, next: null, settings: {}, concurrency: 1, minIntervalMs: 0,
        ingestIntervalSeconds: 0, x: 0, y: 0,
      }],
    } } });
    const version = store.getResourceVersion();
    const changed = vi.fn((_changes: DocumentChange[]) => store.db.isTransaction);
    store.onDocumentsChanged(changed);
    expect(() => platform.prepareDocumentCreation(connection.metadata.id)).toThrow('custom code or bindings');
    expect(changed).not.toHaveBeenCalled();
    expect(store.getResourceVersion()).toBe(version);
    expect(runners.map(runner => store.getDocument({ id: runner.metadata.id }))).toEqual(runners);
    const definition = runners[1].spec.definition as Record<string, unknown>;
    store.updateDocument({ id: runners[1].metadata.id, expectedResourceVersion: runners[1].metadata.resourceVersion,
      spec: { ...runners[1].spec, definition: { ...definition, source: passThroughSource } } });
    changed.mockClear();
    platform.prepareDocumentCreation(connection.metadata.id);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.calls[0][0]).toEqual(runners.map((runner, index) => ({
      id: runner.metadata.id, kind: 'Runner', resourceVersion: version + 2 + index, deleted: false,
    })));
    expect(changed.mock.results.map(result => result.value)).toEqual([false]);
    for (const runner of runners) {
      const current = store.getDocument({ id: runner.metadata.id })!;
      expect((current.status.versions as unknown[]).slice(0, (runner.status.versions as unknown[]).length))
        .toEqual(runner.status.versions);
    }
  });

  it('suppresses unchanged client heartbeats and reports a legacy backend explicitly', async () => {
    store = openStore(':memory:');
    const reader = new ControlPlaneClient({ resolveUrl: () => 'http://127.0.0.1:7717/mcp' });
    clients.push(reader);
    const controller = new AbortController();
    const changed = vi.fn();
    let requests = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      requests += 1;
      if (requests === 4) {
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      }
      return new Response(JSON.stringify({ resourceVersion: 8, reset: requests === 1, changes: [] }));
    }));
    await expect(reader.watchDocumentChanges(changed, controller.signal)).rejects.toThrow('Aborted');
    expect(changed).toHaveBeenCalledTimes(1);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
    await expect(reader.watchDocumentChanges(changed, new AbortController().signal))
      .rejects.toThrow('upgrading the selected Working Memory data-tier instance');
  });

  it('emits create, atomic update, delete and restore only after commit', () => {
    store = openStore(':memory:');
    const changed = vi.fn();
    const stop = store.onDocumentsChanged(changed);
    const first = store.createDocument({ kind: 'Topic', spec: { title: 'First' } });
    const second = store.createDocument({ kind: 'Topic', spec: { title: 'Second' } });
    changed.mockClear();
    expect(() => store.updateDocuments([
      { id: first.metadata.id, expectedResourceVersion: first.metadata.resourceVersion, spec: { title: 'Changed' } },
      { id: second.metadata.id, expectedResourceVersion: 999, spec: {} },
    ])).toThrow('Conflict');
    expect(changed).not.toHaveBeenCalled();
    expect(store.getResourceVersion()).toBe(second.metadata.resourceVersion);
    expect(store.getDocument({ id: first.metadata.id })?.spec.title).toBe('First');
    const batch = store.updateDocuments([first, second].map((doc) => ({
      id: doc.metadata.id, expectedResourceVersion: doc.metadata.resourceVersion, spec: { title: 'Updated' },
    })));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.calls[0][0]).toHaveLength(2);
    expect(store.getDocument({ id: first.metadata.id })?.spec.title).toBe('Updated');
    const deleted = store.deleteDocument({ id: first.metadata.id });
    expect(changed.mock.calls.at(-1)?.[0][0]).toMatchObject({ deleted: true, resourceVersion: deleted.metadata.resourceVersion });
    store.restoreDocument({ id: first.metadata.id });
    expect(changed.mock.calls.at(-1)?.[0][0]).toMatchObject({ deleted: false });
    stop();
    const count = changed.mock.calls.length;
    store.updateDocument({ id: second.metadata.id, expectedResourceVersion: batch[1].metadata.resourceVersion, spec: {} });
    expect(changed).toHaveBeenCalledTimes(count);
  });

  it('waits without reading documents until a commit, then returns only change metadata', async () => {
    store = openStore(':memory:');
    server = await startServer({ port: 0, store });
    const initial = parseDocumentChanges(await (await authenticatedFetch(`${server.url}/changes`)).json());
    expect(initial).toEqual({ resourceVersion: 0, reset: true, changes: [] });
    const read = vi.spyOn(store, 'listDocuments');
    let settled = false;
    const waiting = authenticatedFetch(`${server.url}/changes?since=0`).then(async (response) => {
      settled = true;
      return parseDocumentChanges(await response.json());
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(settled).toBe(false);
    expect(read).not.toHaveBeenCalled();
    const doc = store.createDocument({ kind: 'Topic', spec: { title: 'Private body' } });
    expect(await waiting).toEqual({
      resourceVersion: doc.metadata.resourceVersion,
      reset: false,
      changes: [{
        id: doc.metadata.id, kind: 'Topic',
        resourceVersion: doc.metadata.resourceVersion, deleted: false,
      }],
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('replays missed changes and resets cursors outside bounded history', async () => {
    store = openStore(':memory:');
    server = await startServer({ port: 0, store });
    for (let index = 0; index < 260; index += 1) store.createDocument({ kind: 'Topic' });
    const missed = parseDocumentChanges(await (await authenticatedFetch(`${server.url}/changes?since=258`)).json());
    expect(missed.reset).toBe(false);
    expect(missed.changes.map((change) => change.resourceVersion)).toEqual([259, 260]);
    for (const since of [0, 999]) {
      expect(parseDocumentChanges(await (await authenticatedFetch(`${server.url}/changes?since=${since}`)).json()))
        .toEqual({ resourceVersion: 260, reset: true, changes: [] });
    }
    expect((await authenticatedFetch(`${server.url}/changes?since=bad`)).status).toBe(400);
  });

  it('delivers external MCP writes to a watching client and aborts on disposal', async () => {
    store = openStore(':memory:');
    store.createDocument({ kind: 'TopicType', spec: { label: 'Topic' } });
    server = await startServer({ port: 0, store });
    const writer = new ControlPlaneClient({ resolveUrl: () => `${server!.url}/mcp` });
    const reader = new ControlPlaneClient({ resolveUrl: () => `${server!.url}/mcp` });
    clients.push(writer, reader);
    const changes: DocumentChanges[] = [];
    const controller = new AbortController();
    const watching = reader.watchDocumentChanges((change) => changes.push(change), controller.signal);
    const stopped = watching.catch((error) => { if (error.name !== 'AbortError') throw error; });
    await vi.waitFor(() => expect(changes).toHaveLength(1));
    const created = await writer.topicCreate({ title: 'External change' });
    await vi.waitFor(() => expect(changes.some((notice) =>
      notice.changes.some((change) => change.id === created.id && change.kind === 'Topic'))).toBe(true));
    await reader.dispose();
    await stopped;
  });
});

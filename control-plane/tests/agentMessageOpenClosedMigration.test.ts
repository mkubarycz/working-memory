import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store';
import { loadKinds } from '../src/kinds/loader';

const directories: string[] = [];
beforeAll(async () => loadKinds());
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function oldDatabase() {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const directory = mkdtempSync(join(tmpdir(), 'working-memory-open-closed-'));
  directories.push(directory);
  const file = join(directory, 'store.sqlite');
  const store = openStore(file);
  const actor = store.createDocument({ kind: 'Agent', spec: { name: 'Historical author' } });
  const type = store.createDocument({ kind: 'TopicType', spec: { label: 'Topic' } });
  const topic = store.createDocument({ kind: 'Topic', spec: { title: 'Untouched Topic', body: '# Original Topic', topicType: type.metadata.id } });
  const source = '# Authored\r\n\n**Keep exactly.** ' + 'x'.repeat(1128);
  const ordinary = store.createDocument({ kind: 'AgentMessage', labels: { keep: 'yes' }, spec: {
    agent_id: actor.metadata.id, title: 'Review authored source', description: source,
    category: 'approval', topics: [topic.metadata.id], provenance: { source: 'original author' },
    decision: { outcome: 'approved', decided_by: 'Reviewer', reason: 'Communication only' },
  } });
  const reminder = (due_at: number) => store.createDocument({ kind: 'AgentMessage', spec: {
    agent_id: actor.metadata.id, title: 'Reminder', description: source, category: 'reminder',
    due_at, recommended_action: 'Review the source.',
  } });
  const due = reminder(1_799_999_900);
  const future = reminder(1_800_000_100);
  const deleted = store.deleteDocument({ id: reminder(1_799_999_900).metadata.id });
  const closed = store.createDocument({ kind: 'AgentMessage', spec: {
    agent_id: actor.metadata.id, title: 'Closed history', description: source, category: 'completion', status: 'resolved',
  } });
  const ids = [ordinary.metadata.id, due.metadata.id, future.metadata.id, deleted.metadata.id];
  for (const id of ids) store.db.prepare("UPDATE resources SET spec=json_set(spec,'$.status','acknowledged','$.attention',json('false')) WHERE id=?").run(id);
  store.db.prepare('UPDATE resources SET resource_version=9333 WHERE id=?').run(ordinary.metadata.id);
  store.db.prepare("UPDATE store_meta SET value=20 WHERE key='resource_version'").run();
  store.db.prepare("DELETE FROM resource_migrations WHERE name='agent-message-open-closed'").run();
  const originals = ids.map(id => store.getDocument({ id, includeDeleted: true })!);
  store.close();
  return { file, ids, originals, topic, actor, closed, source };
}
it('upgrades old acknowledged records through openStore once, preserving author/history and publishing monotonic versions', () => {
  const old = oldDatabase();
  const store = openStore(old.file);
  let version: number;
  try {
    old.originals.forEach((previous, index) => {
      const current = store.getDocument({ id: previous.metadata.id, includeDeleted: true })!;
      expect(current.spec).toEqual({ ...previous.spec, status: 'open', attention: index === 1 });
      expect(current.spec.description).toBe(old.source);
      expect(current.metadata).toEqual({ ...previous.metadata, resourceVersion: expect.any(Number) });
      expect(current.metadata.resourceVersion).toBeGreaterThan(9333);
    });
    expect(store.getDocument({ id: old.topic.metadata.id })).toEqual(old.topic);
    expect(store.getDocument({ id: old.actor.metadata.id })).toEqual(old.actor);
    expect(store.getDocument({ id: old.closed.metadata.id })).toEqual(old.closed);
    expect(store.db.prepare("SELECT id FROM resources WHERE resource_version>9333 ORDER BY resource_version").all().map(row => row.id))
      .toEqual(old.ids);
    expect(store.db.prepare("SELECT version FROM resource_migrations WHERE name='agent-message-open-closed'").get()?.version).toBe(1);
    version = store.getResourceVersion();
    expect(() => store.updateDocument({ id: old.ids[0], expectedResourceVersion: store.getDocument({ id: old.ids[0] })!.metadata.resourceVersion,
      spec: { ...store.getDocument({ id: old.ids[0] })!.spec, status: 'acknowledged' } })).toThrow('retired');
  } finally { store.close(); }
  const reopened = openStore(old.file);
  try { expect(reopened.getResourceVersion()).toBe(version!); }
  finally { reopened.close(); }
});
it('rolls back every conversion, counter and migration marker if any row fails', () => {
  const old = oldDatabase();
  const db = new DatabaseSync(old.file);
  db.exec(`CREATE TRIGGER fail_open_closed BEFORE UPDATE OF spec ON resources
    WHEN OLD.id='${old.ids[1]}' BEGIN SELECT RAISE(ABORT,'injected migration failure'); END`);
  db.close();
  expect(() => openStore(old.file)).toThrow('migration rolled back');
  const inspect = new DatabaseSync(old.file);
  try {
    expect(inspect.prepare("SELECT COUNT(*) AS count FROM resources WHERE json_extract(spec,'$.status')='acknowledged'").get()?.count).toBe(4);
    expect(inspect.prepare("SELECT value FROM store_meta WHERE key='resource_version'").get()?.value).toBe(20);
    expect(inspect.prepare("SELECT version FROM resource_migrations WHERE name='agent-message-open-closed'").get()).toBeUndefined();
  } finally { inspect.close(); }
});

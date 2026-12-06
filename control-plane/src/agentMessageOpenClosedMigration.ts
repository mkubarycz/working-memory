import type { DatabaseSync } from 'node:sqlite';

export function migrateAgentMessageOpenClosed(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('CREATE TABLE IF NOT EXISTS resource_migrations (name TEXT PRIMARY KEY, version INTEGER NOT NULL)');
    const done = db.prepare("SELECT version FROM resource_migrations WHERE name = 'agent-message-open-closed'").get();
    if (done) {
      if (done.version !== 1) throw new Error(`Unsupported agent-message-open-closed migration version: ${done.version}`);
      db.exec('COMMIT');
      return;
    }
    const rows = db.prepare(`SELECT id FROM resources WHERE kind = 'AgentMessage'
      AND json_extract(spec, '$.status') = 'acknowledged' ORDER BY rowid`).all();
    const maximum = db.prepare('SELECT COALESCE(MAX(resource_version), 0) AS version FROM resources').get();
    db.prepare("UPDATE store_meta SET value = MAX(value, ?) WHERE key = 'resource_version'").run(Number(maximum?.version ?? 0));
    const update = db.prepare(`UPDATE resources SET spec = CASE
      WHEN json_extract(spec, '$.category') = 'reminder' THEN json_set(spec, '$.status', 'open', '$.attention',
        json(CASE WHEN deleted_at IS NULL AND json_extract(spec, '$.due_at') <= ? THEN 'true' ELSE 'false' END))
      ELSE json_set(spec, '$.status', 'open') END, resource_version = ? WHERE id = ?`);
    const now = Math.floor(Date.now() / 1000);
    for (const row of rows) {
      db.prepare("UPDATE store_meta SET value = value + 1 WHERE key = 'resource_version'").run();
      const version = db.prepare("SELECT value FROM store_meta WHERE key = 'resource_version'").get();
      update.run(now, Number(version?.value), String(row.id));
    }
    db.prepare("INSERT INTO resource_migrations(name,version) VALUES ('agent-message-open-closed',1)").run();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw new Error(`AgentMessage open/closed migration rolled back: ${error instanceof Error ? error.message : String(error)}`);
  }
}

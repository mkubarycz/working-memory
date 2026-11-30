import type { DatabaseSync } from 'node:sqlite';
import type { ExecutionQueueEntry, QueueSettings } from './flowPolicy.js';

export interface ExecutionQueueResource extends QueueSettings { key: string }

/** Admission and terminal transitions share the owning job's transaction. */
export class ExecutionQueues {
  constructor(private readonly db: DatabaseSync, private readonly clock: () => number) {
    db.exec(`CREATE TABLE IF NOT EXISTS execution_queue_entries (
      queue_key TEXT NOT NULL,job_id TEXT NOT NULL,state TEXT NOT NULL,
      created_at INTEGER NOT NULL,started_at INTEGER,deadline INTEGER NOT NULL,
      PRIMARY KEY(queue_key,job_id));
      CREATE INDEX IF NOT EXISTS idx_execution_queue_state ON execution_queue_entries(queue_key,state,created_at);
      CREATE TABLE IF NOT EXISTS execution_queue_starts(queue_key TEXT PRIMARY KEY,at INTEGER NOT NULL);`);
  }
  enqueue(jobId: string, resources: ExecutionQueueResource[], createdAt: number, deadline: number): void {
    const keys = new Set(resources.map(resource => resource.key));
    for (const row of this.db.prepare("SELECT queue_key FROM execution_queue_entries WHERE job_id=? AND state='queued'").all(jobId)) {
      if (!keys.has(String(row.queue_key))) this.db.prepare('DELETE FROM execution_queue_entries WHERE queue_key=? AND job_id=?').run(row.queue_key, jobId);
    }
    for (const resource of resources) {
      this.db.prepare(`INSERT INTO execution_queue_entries VALUES(?,?,'queued',?,NULL,?)
        ON CONFLICT(queue_key,job_id) DO NOTHING`).run(resource.key, jobId, createdAt, deadline);
    }
  }
  acquire(jobId: string, resources: ExecutionQueueResource[], deadline: number, eligibleJobIds?: ReadonlySet<string>): boolean {
    const now = this.clock();
    for (const resource of resources) {
      const active = this.db.prepare(`SELECT COUNT(*) AS count FROM execution_queue_entries
        WHERE queue_key=? AND state='running'`).get(resource.key);
      if (Number(active?.count) >= resource.concurrency) return false;
      const first = this.db.prepare(`SELECT job_id FROM execution_queue_entries WHERE queue_key=? AND state='queued'
        ORDER BY created_at,job_id`).all(resource.key).find(row => !eligibleJobIds || eligibleJobIds.has(String(row.job_id)));
      if (first?.job_id !== jobId) return false;
      const last = this.db.prepare('SELECT at FROM execution_queue_starts WHERE queue_key=?').get(resource.key);
      if (last && now - Number(last.at) < resource.minIntervalMs) return false;
    }
    for (const resource of resources) {
      this.db.prepare("UPDATE execution_queue_entries SET state='running',started_at=?,deadline=? WHERE queue_key=? AND job_id=?")
        .run(now, deadline, resource.key, jobId);
      this.db.prepare('INSERT INTO execution_queue_starts VALUES(?,?) ON CONFLICT(queue_key) DO UPDATE SET at=excluded.at')
        .run(resource.key, now);
    }
    return true;
  }
  restore(jobId: string, resources: ExecutionQueueResource[], startedAt: number, deadline: number): void {
    for (const resource of resources) {
      this.db.prepare("UPDATE execution_queue_entries SET state='running',started_at=?,deadline=? WHERE queue_key=? AND job_id=? AND state='queued'")
        .run(startedAt, deadline, resource.key, jobId);
      this.db.prepare(`INSERT INTO execution_queue_starts VALUES(?,?) ON CONFLICT(queue_key)
        DO UPDATE SET at=MAX(at,excluded.at)`).run(resource.key, startedAt);
    }
  }
  finish(jobId: string, state: 'succeeded' | 'quarantined' | 'cancelled'): void {
    this.db.prepare("UPDATE execution_queue_entries SET state=? WHERE job_id=? AND state IN ('queued','running')").run(state, jobId);
  }
  retry(jobId: string): void {
    this.db.prepare("DELETE FROM execution_queue_entries WHERE job_id=? AND state NOT IN ('queued','running')").run(jobId);
  }
  inspect(): ExecutionQueueEntry[] {
    return this.db.prepare(`SELECT queue_key,job_id,state,created_at,started_at,deadline FROM execution_queue_entries
      WHERE state IN ('queued','running') ORDER BY created_at,rowid`).all().map(row => ({
      key: String(row.queue_key), jobId: String(row.job_id), state: row.state === 'running' ? 'running' : 'queued',
      createdAt: Number(row.created_at), startedAt: row.started_at === null ? null : Number(row.started_at), deadline: Number(row.deadline),
    }));
  }
}

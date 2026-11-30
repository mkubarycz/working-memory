import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { DocumentEnvelope } from './store.js';
import { flowDefinitionSchema, runnerDefinitionSchema, queueSettingsSchema,
  type Flow, type Runner, type RunnerVersion, type RunnerDefinition, type ConnectionQueue, type OAuthConnection } from './flowPolicy.js';

export const flowKinds = ['Flow', 'Runner', 'Connection'] as const;
export type FlowKind = typeof flowKinds[number];
export function isFlowKind(kind: string): kind is FlowKind {
  return flowKinds.some(value => value === kind);
}
export const oauthConfigSchema = z.object({
  clientId: z.string().max(1000),
  authorizationUrl: z.url().startsWith('https://'),
  tokenUrl: z.url().startsWith('https://'),
  scopes: z.string().min(1).max(4000),
}).strict();
export const connectionImportSchema = z.object({ connections: z.array(oauthConfigSchema.extend({
  id: z.string().uuid(), name: z.string().trim().min(1).max(100), connected: z.boolean(),
}).strict()).max(1000) }).strict();
export const flowSpecSchema = z.object({ definition: flowDefinitionSchema }).strict();
export const runnerSpecSchema = z.object({
  definition: runnerDefinitionSchema,
  publishedVersion: z.number().int().positive().nullable().default(null),
}).strict();
export const connectionSpecSchema = z.object({
  name: z.string().trim().min(1).max(100), ...queueSettingsSchema.shape,
  oauth: oauthConfigSchema.optional(),
  workingMemory: z.object({ clientId: z.string().uuid().optional() }).strict().optional(),
}).strict().refine(value => !(value.oauth && value.workingMemory), 'Choose one Connection type.');
const persistedRunnerDefinitionSchema = runnerDefinitionSchema.required({ description: true, timeoutMs: true });
export const runnerVersionSchema = z.object({
  // Existing hashes cover the authored JSON key order; validation must not reorder captured definitions.
  version: z.number().int().positive(), definition: z.custom<RunnerDefinition>(value =>
    persistedRunnerDefinitionSchema.safeParse(value).success),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  image: z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable(),
  tested: z.boolean().optional(), buildLogs: z.string().max(32000).optional(),
  buildError: z.string().max(4000).optional(), testLogs: z.string().max(32000).optional(),
  testError: z.string().max(4000).optional(),
}).strict();
export const runnerStatusSchema = z.object({ versions: z.array(runnerVersionSchema).min(1) }).strict();
export const connectionStatusSchema = z.object({ connected: z.boolean().default(false) }).strict();
export const emptyFlowStatusSchema = z.object({}).strict();
export const flowSpecSchemas = { Flow: flowSpecSchema, Runner: runnerSpecSchema, Connection: connectionSpecSchema };
export const flowStatusSchemas = { Flow: emptyFlowStatusSchema, Runner: runnerStatusSchema, Connection: connectionStatusSchema };
export const definitionHash = (definition: unknown): string =>
  createHash('sha256').update(JSON.stringify(definition)).digest('hex');
const equal = isDeepStrictEqual;

export function projectFlow(document: DocumentEnvelope): Flow {
  return { id: document.metadata.id, revision: document.metadata.resourceVersion,
    definition: flowSpecSchema.parse(document.spec).definition };
}
export function projectRunner(document: DocumentEnvelope): Runner {
  const spec = runnerSpecSchema.parse(document.spec);
  return { id: document.metadata.id, revision: document.metadata.resourceVersion, name: spec.definition.name,
    publishedVersion: spec.publishedVersion, versions: runnerStatusSchema.parse(document.status).versions };
}
export function projectConnection(document: DocumentEnvelope): ConnectionQueue {
  const { name, concurrency, minIntervalMs } = connectionSpecSchema.parse(document.spec);
  return { id: document.metadata.id, revision: document.metadata.resourceVersion, name, concurrency, minIntervalMs };
}
export function projectOAuthConnection(document: DocumentEnvelope): OAuthConnection {
  const spec = connectionSpecSchema.parse(document.spec);
  if (!spec.oauth) throw new Error(`Connection ${document.metadata.id} has no OAuth configuration. Import its local definition.`);
  return { id: document.metadata.id, name: spec.name, ...spec.oauth,
    connected: connectionStatusSchema.parse(document.status).connected };
}
export function projectFlowDocument(document: DocumentEnvelope): Flow | Runner | ConnectionQueue {
  if (document.kind === 'Flow') return projectFlow(document);
  if (document.kind === 'Runner') return projectRunner(document);
  return projectConnection(document);
}

function documents(db: DatabaseSync, kind: string): DocumentEnvelope[] {
  return db.prepare('SELECT * FROM resources WHERE kind=? AND deleted_at IS NULL ORDER BY rowid').all(kind)
    .map(row => ({ kind, metadata: { id: String(row.id), resourceVersion: Number(row.resource_version),
      labels: JSON.parse(String(row.labels)), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), deletedAt: null },
    spec: JSON.parse(String(row.spec)), status: JSON.parse(String(row.status)) }));
}
function requireReference(db: DatabaseSync, id: string, kind: string): void {
  if (!db.prepare('SELECT 1 FROM resources WHERE id=? AND kind=? AND deleted_at IS NULL').get(id, kind)) {
    throw new Error(`Unknown ${kind} reference: ${id}.`);
  }
}
function pendingItems(db: DatabaseSync, flowId: string): Array<{ stageId: string; state: string }> {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='flow_platform'").get()) return [];
  return db.prepare(`SELECT body FROM flow_platform WHERE kind='Item' AND json_extract(body,'$.flowId')=?
    AND json_extract(body,'$.state') IN ('queued','running','quarantined')`).all(flowId)
    .map(row => JSON.parse(String(row.body)));
}

/** Common Store boundary: used by domain MCP, generic CRUD and runtime controllers. */
export function prepareFlowDocument(db: DatabaseSync, kind: FlowKind, rawSpec: Record<string, unknown>,
  rawStatus: Record<string, unknown> | undefined, existing?: DocumentEnvelope | null, reviewedTopologyMigration = false):
  { spec: Record<string, unknown>; status: Record<string, unknown> } {
  const spec = flowSpecSchemas[kind].parse(rawSpec);
  let status: Record<string, unknown>;
  if (kind === 'Runner') {
    const desired = runnerSpecSchema.parse(spec);
    const previous = existing ? projectRunner(existing) : undefined;
    let versions: RunnerVersion[];
    if (rawStatus && Object.keys(rawStatus).length) {
      versions = runnerStatusSchema.parse(rawStatus).versions;
    } else {
      versions = previous?.versions ?? [];
      if (!equal(versions.at(-1)?.definition, desired.definition)) {
        versions = [...versions, { version: (versions.at(-1)?.version ?? 0) + 1,
          definition: desired.definition, hash: definitionHash(desired.definition), image: null }];
      }
    }
    for (const [index, version] of versions.entries()) {
      if (version.version !== index + 1 || version.hash !== definitionHash(version.definition)) {
        throw new Error('Runner versions must be sequential with matching definition hashes.');
      }
      const old = previous?.versions[index];
      if (old && (!equal(old.definition, version.definition) || old.hash !== version.hash
        || old.image !== null && old.image !== version.image)) {
        throw new Error('Saved runner definitions, hashes and built images are immutable.');
      }
      for (const binding of version.definition.connections ?? []) requireReference(db, binding.connectionId, 'Connection');
    }
    if (previous && versions.length < previous.versions.length) throw new Error('Saved runner versions cannot be removed.');
    if (!equal(versions.at(-1)?.definition, desired.definition)) throw new Error('Runner spec must match its latest saved version.');
    if (desired.publishedVersion !== null && !versions.find(version => version.version === desired.publishedVersion)?.image) {
      throw new Error('Build a staged image before publishing.');
    }
    status = { versions };
  } else if (kind === 'Connection') {
    const next = connectionSpecSchema.parse(spec);
    const previous = existing ? connectionSpecSchema.parse(existing.spec) : undefined;
    status = connectionStatusSchema.parse(rawStatus ?? existing?.status ?? {});
    if (previous && (!equal(previous.oauth, next.oauth) || !equal(previous.workingMemory, next.workingMemory))) status = { connected: false };
  } else {
    const next = flowSpecSchema.parse(spec).definition;
    for (const stage of next.stages) {
      requireReference(db, stage.runnerId, 'Runner');
      if (stage.connectionId) requireReference(db, stage.connectionId, 'Connection');
      if (stage.topicTypeId) requireReference(db, stage.topicTypeId, 'TopicType');
    }
    status = emptyFlowStatusSchema.parse(rawStatus ?? {});
    if (existing) {
      const previous = projectFlow(existing).definition;
      const pending = pendingItems(db, existing.metadata.id);
      const retained = new Set(next.stages.map(stage => stage.id));
      if (pending.some(item => item.state === 'quarantined' && !retained.has(item.stageId))) {
        throw new Error('Resolve quarantined items before removing their stage.');
      }
      if (!reviewedTopologyMigration && pending.some(item => item.state !== 'quarantined')
        && !equal(previous.stages.map(stage => [stage.id, stage.next]), next.stages.map(stage => [stage.id, stage.next]))) {
        throw new Error('Drain queued/running items before changing the pipeline topology.');
      }
    }
  }
  return { spec, status };
}

export function guardFlowDeletion(db: DatabaseSync, target: DocumentEnvelope): void {
  if (!isFlowKind(target.kind) && target.kind !== 'TopicType') return;
  const id = target.metadata.id;
  for (const flow of documents(db, 'Flow').map(projectFlow)) {
    if (flow.id === id && pendingItems(db, id).length) throw new Error('Resolve pending flow items before deleting this Flow.');
    if (flow.definition.stages.some(stage => stage.runnerId === id || stage.connectionId === id || stage.topicTypeId === id)) {
      throw new Error(`Flow ${flow.id} still references this document.`);
    }

  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='flow_platform'").get()
    && db.prepare(`SELECT 1 FROM flow_platform WHERE kind='Item'
      AND json_extract(body,'$.state') IN ('queued','running','quarantined')
      AND ? IN (json_extract(body,'$.executionStage.runnerId'),json_extract(body,'$.executionStage.connectionId'),
        json_extract(body,'$.executionStage.topicTypeId')) LIMIT 1`).get(id)) {
    throw new Error('Pending captured flow items still reference this document.');
  }
  for (const runner of documents(db, 'Runner').map(projectRunner)) {
    if (runner.versions.some(version => version.definition.connections?.some(binding => binding.connectionId === id))) {
      throw new Error(`Runner ${runner.id} still references this Connection in a saved version.`);
    }
  }
  if (target.kind === 'Runner'
    && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='flow_platform'").get()
    && db.prepare(`SELECT 1 FROM flow_platform WHERE kind='Test' AND json_extract(body,'$.runnerId')=?
      AND json_extract(body,'$.state') IN ('queued','running') LIMIT 1`).get(id)) {
    throw new Error('Wait for queued/running runner tests before deleting this Runner.');
  }
}

export function reconcileFlowDocumentWrite(db: DatabaseSync, previous: DocumentEnvelope | null,
  document: DocumentEnvelope): string[] {
  if (document.kind === 'Flow' && previous) {
    const before = projectFlow(previous).definition.stages[0], after = projectFlow(document).definition.stages[0];
    if ((before.connectionId !== after.connectionId || !equal(before.settings, after.settings))
      && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='flow_platform'").get()) {
      db.prepare("DELETE FROM flow_platform WHERE kind='Cursor' AND id=?").run(document.metadata.id);
    }
  }
  return [];
}

export function legacyFlowDocument(kind: FlowKind, raw: unknown): { id: string; spec: Record<string, unknown>; status: Record<string, unknown> } {
  const identity = z.object({ id: z.string().uuid(), revision: z.number().int().positive() }).parse(raw);
  if (kind === 'Flow') {
    const value = z.object({ id: z.string().uuid(), revision: z.number().int().positive(),
      definition: z.record(z.string(), z.unknown()) }).strict().parse(raw);
    const { intervalSeconds, ...definition } = value.definition;
    if (intervalSeconds !== undefined) {
      const timer = z.number().int().nonnegative().parse(intervalSeconds);
      const stages = z.array(z.record(z.string(), z.unknown())).parse(definition.stages);
      definition.stages = stages.map((stage, index) => index === 0
        ? { ...stage, ingestIntervalSeconds: stage.ingestIntervalSeconds ?? timer } : stage);
    }
    return { id: identity.id, spec: { definition: flowDefinitionSchema.parse(definition) }, status: {} };
  }
  if (kind === 'Runner') {
    const value = z.object({ id: z.string().uuid(), revision: z.number().int().positive(),
      name: z.string(), publishedVersion: z.number().int().positive().nullable(),
      versions: z.array(runnerVersionSchema).min(1) }).strict().parse(raw);
    if (value.name !== value.versions.at(-1)!.definition.name) throw new Error('Runner name differs from its latest saved definition.');
    return { id: identity.id, spec: { definition: value.versions.at(-1)!.definition,
      publishedVersion: value.publishedVersion }, status: { versions: value.versions } };
  }
  const { id: _id, revision: _revision, ...value } = z.object({
    id: z.string().uuid(), revision: z.number().int().positive(), name: z.string(), ...queueSettingsSchema.shape,
  }).strict().parse(raw);
  return { id: identity.id, spec: connectionSpecSchema.parse(value), status: { connected: false } };
}

export function migrateFlowDocuments(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const done = db.prepare("SELECT version FROM resource_migrations WHERE name='flow-documents'").get();
    if (done) {
      if (done.version !== 1) throw new Error(`Unsupported flow-documents migration version: ${done.version}`);
      db.exec('COMMIT'); return;
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='flow_platform'").get()) {
      const rows = db.prepare("SELECT kind,id,body FROM flow_platform WHERE kind IN ('Connection','Runner','Flow') ORDER BY CASE kind WHEN 'Connection' THEN 0 WHEN 'Runner' THEN 1 ELSE 2 END,rowid").all();
      for (const row of rows) {
        try {
          if (!isFlowKind(String(row.kind))) throw new Error('Unknown configuration kind.');
          const kind = row.kind as FlowKind;
          const value = legacyFlowDocument(kind, JSON.parse(String(row.body)));
          if (value.id !== row.id) throw new Error('Row ID differs from body ID.');
          const prepared = prepareFlowDocument(db, kind, value.spec, value.status);
          const conflict = db.prepare('SELECT kind,spec,status FROM resources WHERE id=?').get(value.id);
          if (conflict) throw new Error(`Resource ID ${value.id} already exists; resolve the conflicting import.`);
          db.prepare("UPDATE store_meta SET value=value+1 WHERE key='resource_version'").run();
          const version = Number(db.prepare("SELECT value FROM store_meta WHERE key='resource_version'").get()!.value);
          const now = Math.floor(Date.now() / 1000);
          db.prepare(`INSERT INTO resources(id,kind,labels,spec,status,created_at,updated_at,deleted_at,resource_version)
            VALUES(?,?,'{}',?,?,?, ?,NULL,?)`).run(value.id, kind, JSON.stringify(prepared.spec), JSON.stringify(prepared.status), now, now, version);
        } catch (error) { throw new Error(`Flow document migration failed for ${row.kind} ${row.id}: ${(error as Error).message}`); }
      }
      // Legacy configuration is an inert import source, never read or written by the runtime.
    }
    db.prepare("INSERT INTO resource_migrations(name,version) VALUES('flow-documents',1)").run();
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

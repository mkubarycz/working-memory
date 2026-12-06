/**
 * SQLite store owner for the control-plane service.
 *
 * The service — not the extension — owns the database handle. On open it puts
 * the database in WAL mode and ensures the resource schema (v1): a single
 * unified `resources` table (k8s-style envelope: kind + spec + status) plus a
 * `store_meta` counter that mints a global, monotonic `resource_version`.
 * Edges / events / FTS and update/delete are later phases.
 *
 * Follows the repo convention (see src/db.ts): `node:sqlite` is required
 * **lazily inside the open function** so a runtime that lacks it surfaces as a
 * caught, explanatory error here instead of crashing at import time. The
 * DatabaseSync API has no `.pragma()` / `.transaction()` helpers, so we use
 * `db.exec('PRAGMA ...')` and hand-rolled `BEGIN IMMEDIATE` / `COMMIT` /
 * `ROLLBACK`. `.all()` / `.get()` type as `unknown`, so results are cast.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ensureSystemImportAgent, migrateAgentMessages } from './agentMessageMigration.js';
import { migrateAgentMessageOpenClosed } from './agentMessageOpenClosedMigration.js';
import { agentMessageSpec, persistedAgentMessageSpec, legacyToMessage, AGENT_MESSAGE_KIND } from './kinds/agentmessage/spec.js';
import { AGENT_KIND, SYSTEM_IMPORT_AGENT_ID, agentSpec, normalizeAgentName } from './kinds/agent/spec.js';
import { ensureHostTaskSchema } from './hostTasks.js';
import { migrateResourceIds } from './resourceIdMigration.js';
import { ensureDocumentSearch, registerDocumentSearchFunctions } from './documentSearch.js';
import { ensureTopicEmbeddingSchema } from './topicEmbeddings.js';
import { migrateLegacyAnalytics } from './legacyAnalyticsMigration.js';
import { stringArray } from './kinds/topic/topic.js';
import { isFlowKind, prepareFlowDocument, guardFlowDeletion, migrateFlowDocuments, reconcileFlowDocumentWrite } from './flowDocuments.js';
export interface DocumentChange {
  id: string;
  kind: string;
  resourceVersion: number;
  deleted: boolean;
}

/** The parsed, caller-facing document envelope. */
export interface DocumentEnvelope {
  kind: string;
  metadata: {
    id: string;
    labels: Record<string, string>;
    createdAt: number;
    updatedAt: number;
    deletedAt: number | null;
    resourceVersion: number;
  };
  spec: Record<string, unknown>;
  status: Record<string, unknown>;
}

export interface CreateDocumentInput {
  kind: string;
  /** Internal stable-ID import/controller path; not exposed by generic MCP create. */
  id?: string;
  labels?: Record<string, string>;
  spec?: Record<string, unknown>;
  /** Optional initial status (controller-owned). Defaults to `{}`. */
  status?: Record<string, unknown>;
}

export interface ListDocumentsInput {
  kind?: string;
  kinds?: string[];
  query?: string;
  omitBody?: boolean;
  includeDeleted?: boolean;
  limit?: number;
  offset?: number;
}

export interface CreationOrderedDocument {
  document: DocumentEnvelope;
  /** SQLite insertion sequence; immutable for the lifetime of the stored row. */
  creationSequence: number;
}

export interface GetDocumentInput {
  id?: string;
  kind?: string;
  omitBody?: boolean;
  /**
   * When true, a by-id read also matches a soft-deleted row.
   */
  includeDeleted?: boolean;
}

export interface UpdateDocumentInput {
  id: string;
  /** Internal ws-topic-transfer copy only; ordinary assignments still consume prior backlogs. */
  topicTransferMode?: 'copy';
  /** Internal reviewed Gmail receipt/routing migration, never an authored CRUD option. */
  reviewedFlowTopologyMigration?: boolean;
  /** The resource_version the caller believes is current (CAS guard). */
  expectedResourceVersion: number;
  /**
   * The already-parsed, already-merged full spec to persist. The
   * `wm-document-update` tool computes this by shallow-merging the caller's
   * partial patch onto the current spec and validating the result; the store
   * always writes the full spec it's handed.
   */
  spec: Record<string, unknown>;
  /**
   * Optional new labels (replace-if-provided). When omitted the `labels` column
   * is left unchanged; when provided it replaces the whole labels object.
   */
  labels?: Record<string, string>;
  /**
   * Optional new status (controller-owned). The human `wm-document-update` tool
   * never passes this; it's reserved for controllers doing status writes.
   */
  status?: Record<string, unknown>;
}

export interface DeleteDocumentInput {
  id: string;
  /**
   * Optional CAS guard. When provided, the soft-delete only happens if the live
   * row still carries this version (a mismatch throws `ConflictError`). When
   * omitted, the current live row is soft-deleted unconditionally. Delete is a
   * terminal op with low lost-update risk, so the guard is opt-in.
   */
  expectedResourceVersion?: number;
}

export interface RestoreDocumentInput {
  id: string;
}

export interface Attachment {
  id: string;
  sha256: string;
  mimeType: string;
  filename: string;
  data: Uint8Array;
  createdAt: number;
}

export interface CreateAttachmentInput {
  mimeType: string;
  filename: string;
  data: Uint8Array;
}

/**
 * Thrown when a live row with the given id exists but its `resource_version`
 * doesn't match the caller's `expected` (a stale writer). Carries the current
 * version so the caller can report it and prompt a re-fetch + retry.
 */
export class ConflictError extends Error {
  readonly id: string;
  readonly expectedResourceVersion: number;
  readonly currentResourceVersion: number;
  constructor(id: string, expectedResourceVersion: number, currentResourceVersion: number) {
    super(
      `Conflict updating document ${id}: expected resourceVersion ` +
        `${expectedResourceVersion} but current is ${currentResourceVersion}.`,
    );
    this.name = 'ConflictError';
    this.id = id;
    this.expectedResourceVersion = expectedResourceVersion;
    this.currentResourceVersion = currentResourceVersion;
  }
}

/** Thrown when no live (non-deleted) row exists for the given id. */
export class NotFoundError extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`No live document with id ${id}.`);
    this.name = 'NotFoundError';
    this.id = id;
  }
}

export interface Store {
  getResourceVersion(): number;
  onDocumentsChanged(listener: (changes: DocumentChange[]) => void): () => void;
  /** Run synchronous writes atomically; nested calls use savepoints. Notify only after the outer commit. */
  transaction<T>(action: () => T): T;
  /**
   * Soft-delete a document by stamping `deleted_at` (bumps the global
   * `resource_version`). **Kind-agnostic** — no kind lookup / spec validation,
   * so legacy or unregistered-kind documents are deletable. `expectedResourceVersion`
   * is optional: when provided it CAS-guards (throws `ConflictError` on a version
   * mismatch), when omitted the current live row is soft-deleted unconditionally.
   * Throws `NotFoundError` when no live row exists (unknown or already-deleted id).
   */
  deleteDocument(input: DeleteDocumentInput): DocumentEnvelope;
  /**
   * Restore a soft-deleted document by clearing `deleted_at` (bumps the global
   * `resource_version`). Kind-agnostic. Throws `NotFoundError` when no
   * soft-deleted row exists for the id (unknown or already-live).
   */
  restoreDocument(input: RestoreDocumentInput): DocumentEnvelope;
  readonly db: DatabaseSync;
  readonly path: string;
  /** Store a binary attachment, deduplicated by SHA-256. */
  createAttachment(input: CreateAttachmentInput): Attachment;
  /** Fetch a binary attachment by its immutable id. */
  getAttachment(id: string): Attachment | null;
  /** Insert a new document; bumps the global `resource_version`. */
  createDocument(input: CreateDocumentInput): DocumentEnvelope;
  /** List non-deleted documents (newest first), optionally filtered by kind. */
  listDocuments(input?: ListDocumentsInput): DocumentEnvelope[];
  /** List live documents by immutable creation time and insertion sequence, newest first. */
  listDocumentsByCreation(input?: ListDocumentsInput): CreationOrderedDocument[];
  /** Fetch one document by id (optionally scoped by kind). Live rows
   * only unless `includeDeleted` is set (used to locate a doc for undelete). */
  getDocument(input: GetDocumentInput): DocumentEnvelope | null;
  /**
   * Compare-and-swap update of a document's spec (and optionally labels,
   * status). Bumps the global `resource_version` and conditionally writes only
   * when the row's current version matches `expectedResourceVersion`.
   * `labels` are replace-if-provided (omitted → column unchanged). Throws
   * `ConflictError` on a version mismatch and `NotFoundError` when no live row
   * exists.
   */
  updateDocument(input: UpdateDocumentInput, validatePreconditions?: () => void): DocumentEnvelope;
  /** Atomically apply multiple CAS updates; any failure rolls back the entire batch. */
  updateDocuments(inputs: UpdateDocumentInput[]): DocumentEnvelope[];
  close(): void;
}

/** Raw row shape as stored in the `resources` table. */
interface ResourceRow {
  id: string;
  kind: string;
  labels: string;
  spec: string;
  status: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  resource_version: number;
}

interface CreationOrderedResourceRow extends ResourceRow {
  creation_sequence: number;
}

interface AttachmentRow {
  id: string;
  sha256: string;
  mime_type: string;
  filename: string;
  data: Uint8Array;
  created_at: number;
}

function loadSqlite(): typeof import('node:sqlite') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('node:sqlite');
  } catch (err) {
    throw new Error(
      'node:sqlite is unavailable in this runtime (need Node >= 22.5, ' +
        'possibly launched with --experimental-sqlite). ' +
        `Original error: ${(err as Error).message}`,
    );
  }
}

/** Current unix time in whole seconds (the store's timestamp unit). */
function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** Idempotently create the resource schema (safe to run on every open). */
function ensureSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS resources (
      id               TEXT PRIMARY KEY,
      kind             TEXT NOT NULL,
      labels           TEXT NOT NULL DEFAULT '{}',
      spec             TEXT NOT NULL DEFAULT '{}',
      status           TEXT NOT NULL DEFAULT '{}',
      agent_name_key   TEXT,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL,
      deleted_at       INTEGER,
      resource_version INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS store_meta (
      key   TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    );

    INSERT OR IGNORE INTO store_meta (key, value) VALUES ('resource_version', 0);

    CREATE INDEX IF NOT EXISTS idx_resources_kind ON resources (kind);

    -- Ascending keys scanned backwards also give descending implicit rowid ties.
    CREATE INDEX IF NOT EXISTS idx_resources_live_kind_updated
      ON resources (kind, updated_at) WHERE deleted_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_agent_message_pending_deadline
      ON resources (kind, json_extract(spec, '$.due_at'), id)
      WHERE kind = 'AgentMessage' AND deleted_at IS NULL
        AND json_extract(spec, '$.category') = 'reminder'
        AND json_extract(spec, '$.status') = 'open'
        AND json_extract(spec, '$.attention') = 0;

    CREATE TABLE IF NOT EXISTS attachments (
      id         TEXT PRIMARY KEY,
      sha256     TEXT NOT NULL UNIQUE,
      mime_type  TEXT NOT NULL,
      filename   TEXT NOT NULL,
      data       BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
}

/** Safely JSON-parse a stored object column, defaulting to `{}` on any error. */
function parseObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function rowToEnvelope(row: ResourceRow): DocumentEnvelope {
  return {
    kind: row.kind,
    metadata: {
      id: row.id,
      labels: parseObject(row.labels) as Record<string, string>,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at ?? null,
      resourceVersion: row.resource_version,
    },
    spec: parseObject(row.spec),
    status: parseObject(row.status),
  };
}

function rowToAttachment(row: AttachmentRow): Attachment {
  return {
    id: row.id,
    sha256: row.sha256,
    mimeType: row.mime_type,
    filename: row.filename,
    data: row.data,
    createdAt: row.created_at,
  };
}

/**
 * Open (creating if needed) the control-plane SQLite store, enable WAL, and
 * ensure the resource schema. Pass `':memory:'` for an ephemeral database.
 */
export function openStore(dbFilePath: string): Store {
  const sqlite = loadSqlite();

  if (dbFilePath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbFilePath), { recursive: true });
  }

  const db = new sqlite.DatabaseSync(dbFilePath);
  // No `.pragma()` helper on DatabaseSync — use exec (repo convention).
  db.exec('PRAGMA journal_mode = WAL');
  ensureSchema(db);
  try {
    registerDocumentSearchFunctions(db);
    migrateAgentMessageOpenClosed(db);
    migrateAgentMessages(db);
    migrateResourceIds(db);
    migrateLegacyAnalytics(db);
    migrateFlowDocuments(db);
    ensureHostTaskSchema(db);
    ensureDocumentSearch(db);
    ensureTopicEmbeddingSchema(db);
  }
  catch (error) { db.close(); throw error; }

  const canonicalKind = (kind: string | undefined) => kind === 'Alert' ? AGENT_MESSAGE_KIND : kind;

  function validateAgent(spec: Record<string, unknown>, excludeId?: string): Record<string, unknown> {
    const parsed = agentSpec.parse(spec);
    if (normalizeAgentName(parsed.name) === 'system import' && excludeId !== SYSTEM_IMPORT_AGENT_ID) {
      throw new Error('System Import is reserved for historical and compatibility messages.');
    }
    if (excludeId === SYSTEM_IMPORT_AGENT_ID && parsed.name !== 'System Import') {
      throw new Error('The System Import agent cannot be renamed.');
    }
    const existing = db.prepare(`SELECT id FROM resources WHERE kind = 'Agent' AND deleted_at IS NULL
      AND agent_name_key = ? AND id != ?`)
      .get(normalizeAgentName(parsed.name), excludeId ?? '') as { id: string } | undefined;
    if (existing) throw new Error(`Agent name "${parsed.name}" is already registered as ${existing.id}. Look it up with ws-agent-read and reuse its ID.`);
    return parsed;
  }

  function validateMessage(spec: Record<string, unknown>, excludeId?: string, allowLegacySource = false): Record<string, unknown> {
    if (spec.status === 'acknowledged') throw new Error('Acknowledgement is retired. Leave the message open or resolve it to close the card.');
    const previous = excludeId ? getDocument({ id: excludeId, includeDeleted: true }) : null;
    const source = previous?.spec.legacy_source as Record<string, unknown> | undefined;
    // Only an unchanged migrated body may retain historical whitespace.
    const preserveBody = source?.migration_version === 3 && spec.description === previous?.spec.description;
    const parsed = (preserveBody ? persistedAgentMessageSpec : agentMessageSpec).parse(spec);
    const agent = getDocument({ id: parsed.agent_id });
    if (agent?.kind !== AGENT_KIND) throw new Error(`Unknown live registered Agent: ${parsed.agent_id}. Register with ws-agent-create first.`);
    if (previous && parsed.agent_id !== previous.spec.agent_id) throw new Error('AgentMessage sender agent_id is immutable.');
    const senderName = previous?.spec.agent_name ?? agentSpec.parse(agent.spec).name;
    if (parsed.agent_name !== undefined && parsed.agent_name !== senderName) {
      throw new Error('AgentMessage agent_name is server-owned and immutable; provide only your registered agent_id.');
    }
    parsed.agent_name = String(senderName);
    if (parsed.card?.type === 'placement' && (parsed.topics.length !== 1 || parsed.category !== 'request')) {
      throw new Error('Placement cards require one source Topic and the request category.');
    }
    if (parsed.card?.type === 'placement' && parsed.dedupe_key !== `topic-placement:${parsed.topics[0]}`) {
      throw new Error('Placement cards require their source Topic dedupe_key.');
    }
    if (parsed.category === 'reminder') {
      if (parsed.due_at === undefined) throw new Error('Reminder AgentMessages require due_at in Unix seconds.');
      if (!parsed.recommended_action.trim()) throw new Error('Reminder AgentMessages require a specific recommended_action.');
      parsed.attention = parsed.status === 'open' && parsed.due_at <= nowSeconds();
    } else if (parsed.due_at !== undefined) {
      throw new Error('Only reminder AgentMessages may have due_at.');
    }
    // Historical messages may retain references to deleted topics.
    const historical = !!source && source.row !== null && typeof source.row === 'object' && !Array.isArray(source.row);
    if (parsed.status !== 'open' && parsed.attention) {
      throw new Error('Only open AgentMessages may require attention.');
    }
    if (parsed.attention && (parsed.category === 'completion' || !parsed.recommended_action.trim())) {
      throw new Error('Attention requires a specific recommended_action and cannot be used for completion messages.');
    }
    if (parsed.decision) {
      if (parsed.category !== 'approval') throw new Error('Only approval AgentMessages may record an informational decision.');
      const old = previous?.spec.decision as typeof parsed.decision | undefined;
      if (parsed.decision.decided_at !== undefined && parsed.decision.decided_at !== old?.decided_at) {
        throw new Error('decision.decided_at is server-owned; omit it when recording a decision.');
      }
      const unchanged = old && old.outcome === parsed.decision.outcome &&
        old.decided_by === parsed.decision.decided_by && old.reason === parsed.decision.reason;
      parsed.decision.decided_at = unchanged && old.decided_at !== undefined ? old.decided_at : nowSeconds();
    }
    if (new Set(parsed.topics).size !== parsed.topics.length ||
        new Set(parsed.relations.map((ref) => `${ref.kind}:${ref.id}`)).size !== parsed.relations.length) {
      throw new Error('Duplicate AgentMessage topic or object relation.');
    }
    for (const id of parsed.topics) {
      const target = getDocument({ id, kind: 'Topic' });
      const preservedHistoricalReference = historical && (previous!.spec.topics as string[]).includes(id);
      if (!target && !preservedHistoricalReference) throw new Error(`AgentMessage topic relation "${id}" must identify one live Topic.`);
    }
    for (const ref of parsed.relations) {
      const target = getDocument({ id: ref.id });
      if (!target || target.kind !== canonicalKind(ref.kind) || ref.id === excludeId) {
        throw new Error(`Invalid AgentMessage relation ${ref.kind}/${ref.id}: expected a live, non-self document of that kind.`);
      }
    }
    if (excludeId) {
      if (JSON.stringify(previous?.spec.legacy_source) !== JSON.stringify(parsed.legacy_source)) {
        throw new Error('AgentMessage legacy_source is immutable.');
      }
      if (parsed.dedupe_key !== undefined && parsed.status !== 'resolved') {
        const owner = db.prepare(`SELECT id FROM resources
          WHERE kind = 'AgentMessage' AND deleted_at IS NULL
            AND json_extract(spec, '$.status') != 'resolved'
            AND json_extract(spec, '$.dedupe_key') = ? AND id != ?`)
          .get(parsed.dedupe_key, excludeId) as { id: string } | undefined;
        if (owner) throw new Error(`AgentMessage dedupe_key "${parsed.dedupe_key}" is already active on ${owner.id}; resolve or delete that message first.`);
      }
    } else if (parsed.legacy_source !== undefined && !allowLegacySource) {
      throw new Error('legacy_source is reserved for the automatic Alert migration.');
    }
    return parsed;
  }

  function guardMessageReferences(id: string): void {
    const target = getDocument({ id });
    if (!target) return;
    for (const doc of listDocuments({ kind: AGENT_MESSAGE_KIND, includeDeleted: target.kind === AGENT_KIND })) {
      if (doc.spec.agent_id === id || (doc.spec.relations as Array<{ id: string }>).some((ref) => ref.id === id) ||
          (target.kind === 'Topic' && (doc.spec.topics as string[]).includes(id))) {
        throw new Error(`Cannot delete document ${id}: referenced by AgentMessage ${doc.metadata.id}. Unlink it first.`);
      }
    }
  }

  const changeListeners = new Set<(changes: DocumentChange[]) => void>();
  const transactionChanges: DocumentChange[][] = [];
  const committedChanges: DocumentChange[][] = [];
  let notifying = false;

  function publishChanges(changes: DocumentChange[]): void {
    if (!changes.length) return;
    committedChanges.push(changes.sort((a, b) => a.resourceVersion - b.resourceVersion));
    if (notifying) return;
    notifying = true;
    try {
      // A listener can write again; finish delivering this commit before the next one.
      while (committedChanges.length) {
        const batch = committedChanges.shift()!;
        for (const listener of changeListeners) {
          try {
            listener(batch);
          } catch (error) {
            console.error('[store] Document-change listener failed after commit:', error);
          }
        }
      }
    } finally {
      notifying = false;
    }
  }

  function transaction<T>(action: () => T): T {
    const parent = transactionChanges.at(-1);
    if (!parent && db.isTransaction) {
      throw new Error('Document-writing transactions must use Store.transaction().');
    }
    const savepoint = `store_transaction_${transactionChanges.length}`;
    db.exec(parent ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    const changes: DocumentChange[] = [];
    transactionChanges.push(changes);
    let result: T;
    try {
      result = action();
      db.exec(parent ? `RELEASE ${savepoint}` : 'COMMIT');
    } catch (error) {
      db.exec(parent ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      throw error;
    } finally {
      transactionChanges.pop();
    }
    if (parent) parent.push(...changes);
    else publishChanges(changes);
    return result;
  }

  function notifyDocumentsChanged(documents: DocumentEnvelope[]): void {
    if (!documents.length) return;
    const changes = documents.map(({ kind, metadata }): DocumentChange => ({
      id: metadata.id,
      kind,
      resourceVersion: metadata.resourceVersion,
      deleted: metadata.deletedAt !== null,
    }));
    transactionChanges.at(-1)!.push(...changes);
  }

  function createAttachment(input: CreateAttachmentInput): Attachment {
    const data = Buffer.from(input.data);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const existing = db
      .prepare('SELECT * FROM attachments WHERE sha256 = ?')
      .get(sha256) as unknown as AttachmentRow | undefined;
    if (existing) {
      return rowToAttachment(existing);
    }

    const id = randomUUID();
    const createdAt = nowSeconds();
    db.prepare(
      `INSERT INTO attachments (id, sha256, mime_type, filename, data, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, sha256, input.mimeType, input.filename, data, createdAt);
    return { id, sha256, mimeType: input.mimeType, filename: input.filename, data, createdAt };
  }

  function getAttachment(id: string): Attachment | null {
    const row = db
      .prepare('SELECT * FROM attachments WHERE id = ?')
      .get(id) as unknown as AttachmentRow | undefined;
    return row ? rowToAttachment(row) : null;
  }

  function createDocument(input: CreateDocumentInput): DocumentEnvelope {
    if (isFlowKind(input.kind)) {
      input = { ...input, ...prepareFlowDocument(db, input.kind, input.spec ?? {}, input.status) };
    }
    if (input.id !== undefined && !isFlowKind(input.kind)) throw new Error('Stable-ID creation is reserved for flow configuration imports.');
    if (input.kind === 'Workstream' && input.spec?.title === 'Inbox' && input.spec.pinned === false) {
      throw new Error('Inbox is always pinned.');
    }
    const legacyInput = input.kind === 'Alert';
    if (legacyInput) {
      const source = input.spec ?? {};
      if (source.agent_id === undefined) {
        transaction(() => {
          if (ensureSystemImportAgent(db)) notifyDocumentsChanged([getDocument({ id: SYSTEM_IMPORT_AGENT_ID })!]);
        });
      }
      input = {
        ...input, kind: AGENT_MESSAGE_KIND,
        spec: { ...legacyToMessage(source), legacy_source: { adapter: 'Alert', spec: source } },
      };
    }
    if (input.kind === AGENT_KIND) input = { ...input, spec: validateAgent(input.spec ?? {}) };
    if (input.kind === AGENT_MESSAGE_KIND) {
      if (input.status !== undefined && Object.keys(input.status).length) throw new Error('AgentMessage envelope status must be empty.');
      input = { ...input, spec: validateMessage(input.spec ?? {}, undefined, legacyInput) };
      if (input.spec!.dedupe_key !== undefined && input.spec!.status !== 'resolved') {
        const row = db.prepare(`SELECT * FROM resources WHERE kind = 'AgentMessage'
          AND deleted_at IS NULL AND json_extract(spec, '$.status') != 'resolved'
          AND json_extract(spec, '$.dedupe_key') = ?`)
          .get(input.spec!.dedupe_key as string) as unknown as ResourceRow | undefined;
        if (row) {
          const previous = rowToEnvelope(row);
          const stable = (value: unknown): string => {
            if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
            if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, val]) => `${JSON.stringify(key)}:${stable(val)}`).join(',')}}`;
            return JSON.stringify(value);
          };
          const { legacy_source: _legacy, status: _status, attention: _attention, agent_name: _senderName, ...previousSpec } = previous.spec;
          const { legacy_source: _requestedLegacy, status: _requestedStatus, attention: _requestedAttention, agent_name: _requestedSenderName, ...requestedSpec } = input.spec!;
          const authored = (value: Record<string, unknown>) => {
            if (!value.decision || typeof value.decision !== 'object') return value;
            const { decided_at: _time, ...decision } = value.decision as Record<string, unknown>;
            return { ...value, decision };
          };
          if (stable(authored(previousSpec)) !== stable(authored(requestedSpec)) ||
              stable(input.labels ?? {}) !== stable(previous.metadata.labels)) {
            throw new Error(`AgentMessage dedupe_key "${input.spec!.dedupe_key}" conflicts with existing message ${row.id}.`);
          }
          return previous;
        }
      }
    }
    const now = nowSeconds();
    const id = input.id ?? randomUUID();
    const labels = input.labels ?? {};
    const spec = input.spec ?? {};
    const status = input.status ?? {};
    const labelsJson = JSON.stringify(labels);
    const specJson = JSON.stringify(spec);
    const statusJson = JSON.stringify(status);

    return transaction(() => {
      db.prepare(
        "UPDATE store_meta SET value = value + 1 WHERE key = 'resource_version'",
      ).run();
      const counter = db
        .prepare("SELECT value FROM store_meta WHERE key = 'resource_version'")
        .get() as unknown as { value: number } | undefined;
      const resourceVersion = counter?.value ?? 0;

      db.prepare(
        `INSERT INTO resources
           (id, kind, labels, spec, status, agent_name_key, created_at, updated_at, deleted_at, resource_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      ).run(id, input.kind, labelsJson, specJson, statusJson,
        input.kind === AGENT_KIND ? normalizeAgentName(String(spec.name)) : null, now, now, resourceVersion);

      const document: DocumentEnvelope = {
        kind: input.kind,
        metadata: {
          id,
          labels: labels as Record<string, string>,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          resourceVersion,
        },
        spec,
        status,
      };
      notifyDocumentsChanged([document]);
      return document;
    });
  }

  const metadataColumns = "id, kind, labels, status, agent_name_key, created_at, updated_at, deleted_at, resource_version, json_remove(spec, '$.body') AS spec";

  function orderedDocuments(input: ListDocumentsInput, order: 'updated_at' | 'created_at'): CreationOrderedDocument[] {
    const kind = canonicalKind(input.kind);
    const kinds = kind ? [kind] : input.kinds?.map(value => canonicalKind(value) ?? value);
    if (input.limit === 0 || kinds?.length === 0) return [];
    const columns = input.omitBody ? metadataColumns : '*';
    const needle = input.query?.trim() ? input.query.toLowerCase() : undefined;
    const predicate = `${input.includeDeleted ? '1=1' : 'deleted_at IS NULL'}${
      kinds ? ` AND kind IN (${kinds.map(() => '?').join(',')})` : ''}`;
    // Sort only row identities for substring reads; hydrate until the matched page is full.
    const rows = db.prepare(`SELECT ${needle ? '' : `${columns}, `}rowid AS creation_sequence FROM resources
      WHERE ${predicate} ORDER BY ${order} DESC, rowid DESC LIMIT ? OFFSET ?`)
      .iterate(...(kinds ?? []), needle ? -1 : input.limit ?? -1, needle ? 0 : input.offset ?? 0);
    const hydrate = needle ? db.prepare(`SELECT ${columns}, rowid AS creation_sequence FROM resources WHERE rowid = ?`) : undefined;
    const documents: CreationOrderedDocument[] = [];
    let skipped = 0;
    for (const identity of rows) {
      const row = (hydrate ? hydrate.get(identity.creation_sequence) : identity) as unknown as CreationOrderedResourceRow | undefined;
      if (!row) throw new Error('A document disappeared during an ordered read.');
      const document = rowToEnvelope(row);
      if (needle && !JSON.stringify(document).toLowerCase().includes(needle)) continue;
      if (needle && skipped++ < Math.max(0, input.offset ?? 0)) continue;
      documents.push({ document, creationSequence: Number(row.creation_sequence) });
      if (needle && input.limit !== undefined && input.limit >= 0 && documents.length >= input.limit) break;
    }
    return documents;
  }

  function listDocuments(input: ListDocumentsInput = {}): DocumentEnvelope[] {
    return orderedDocuments(input, 'updated_at').map(({ document }) => document);
  }

  function listDocumentsByCreation(
    input: ListDocumentsInput = {},
  ): CreationOrderedDocument[] {
    return orderedDocuments(input, 'created_at');
  }

  function getDocument(input: GetDocumentInput): DocumentEnvelope | null {
    input = { ...input, kind: canonicalKind(input.kind) };
    const columns = input.omitBody ? metadataColumns : '*';
    // `includeDeleted` drops the live-only filter so a soft-deleted row can be
    // located for restoration. Defaults to live-only.
    const deletedClause = input.includeDeleted === true ? '' : ' AND deleted_at IS NULL';
    let row: ResourceRow | undefined;
    if (input.id) {
      row = db.prepare(`SELECT ${columns} FROM resources WHERE id = ?${deletedClause}${input.kind ? ' AND kind = ?' : ''}`)
        .get(...(input.kind ? [input.id, input.kind] : [input.id])) as ResourceRow | undefined;
    }
    return row ? rowToEnvelope(row) : null;
  }

  function normalizeTopicAssignment(
    existing: DocumentEnvelope | null,
    spec: Record<string, unknown>,
    transferMode?: UpdateDocumentInput['topicTransferMode'],
  ): Record<string, unknown> {
    if (existing?.kind !== 'Topic' || transferMode === 'copy') return spec;
    const previous = new Set(stringArray(existing.spec.workstreams));
    const requested = stringArray(spec.workstreams);
    if (!requested.some(id => !previous.has(id))) return spec;
    // A new assignment consumes prior backlog memberships, not ordinary memberships
    // or newly selected backlogs. Unrelated edits must not reorganize existing topics.
    const workstreams = requested.filter(id => {
      if (!previous.has(id)) return true;
      const workstream = getDocument({ id, kind: 'Workstream', omitBody: true });
      return workstream?.spec.title !== 'Inbox' && workstream?.spec.pinned !== true;
    });
    if (workstreams.length === requested.length) return spec;
    return {
      ...spec,
      workstreams,
      ...(Array.isArray(spec.focusedWorkstreams) ? {
        focusedWorkstreams: stringArray(spec.focusedWorkstreams).filter(id => workstreams.includes(id)),
      } : {}),
    };
  }

  function updateDocument(input: UpdateDocumentInput, validatePreconditions?: () => void): DocumentEnvelope {
    const existing = getDocument({ id: input.id });
    if (existing && isFlowKind(existing.kind)) {
      input = { ...input, ...prepareFlowDocument(db, existing.kind, input.spec, input.status, existing, input.reviewedFlowTopologyMigration) };
    }
    input = { ...input, spec: normalizeTopicAssignment(existing, input.spec, input.topicTransferMode) };
    if (existing?.kind === 'Workstream' && existing.spec.title === 'Inbox') {
      if (input.spec.title !== 'Inbox') throw new Error('The Inbox workstream cannot be renamed.');
    }
    if (existing?.kind === 'Workstream' && existing.spec.title !== 'Inbox' && input.spec.title === 'Inbox') {
      throw new Error('Inbox is reserved for the Inbox workstream. Use a different name.');
    }
    if (existing?.kind === 'Workstream' && input.spec.title === 'Inbox' && input.spec.pinned === false) {
      throw new Error('Inbox is always pinned.');
    }
    if (existing?.kind === AGENT_KIND) input = { ...input, spec: validateAgent(input.spec, input.id) };
    if (existing?.kind === AGENT_MESSAGE_KIND) {
      input = { ...input, spec: validateMessage(input.spec, input.id) };
      if (input.status !== undefined && Object.keys(input.status).length) throw new Error('AgentMessage envelope status must be empty.');
    }
    const now = nowSeconds();
    const specJson = JSON.stringify(input.spec);
    const hasStatus = input.status !== undefined;
    const hasLabels = input.labels !== undefined;

    return transaction(() => {
      validatePreconditions?.();
      db.prepare(
        "UPDATE store_meta SET value = value + 1 WHERE key = 'resource_version'",
      ).run();
      const counter = db
        .prepare("SELECT value FROM store_meta WHERE key = 'resource_version'")
        .get() as unknown as { value: number } | undefined;
      const next = counter?.value ?? 0;

      // Build the SET clause from the always-written columns plus any optional
      // replace-if-provided columns (labels / status). Params are pushed
      // in the same order as the `?` placeholders, followed by the CAS WHERE
      // params. `changes === 0` means either a version mismatch or no live row.
      const setCols = ['spec = ?', 'updated_at = ?', 'resource_version = ?'];
      const params: unknown[] = [specJson, now, next];
      if (existing?.kind === AGENT_KIND) {
        setCols.push('agent_name_key = ?');
        params.push(normalizeAgentName(String(input.spec.name)));
      }
      if (hasLabels) {
        setCols.push('labels = ?');
        params.push(JSON.stringify(input.labels));
      }
      if (hasStatus) {
        setCols.push('status = ?');
        params.push(JSON.stringify(input.status));
      }
      params.push(input.id, input.expectedResourceVersion);

      const sql = `UPDATE resources
             SET ${setCols.join(', ')}
           WHERE id = ? AND resource_version = ? AND deleted_at IS NULL`;
      const result = db.prepare(sql).run(...(params as never[]));

      if (Number(result.changes) === 0) {
        // Distinguish not-found from version-mismatch by reading the live row.
        const live = db
          .prepare('SELECT resource_version FROM resources WHERE id = ? AND deleted_at IS NULL')
          .get(input.id) as unknown as { resource_version: number } | undefined;
        if (!live) {
          throw new NotFoundError(input.id);
        }
        throw new ConflictError(input.id, input.expectedResourceVersion, live.resource_version);
      }

      const updated = db
        .prepare('SELECT * FROM resources WHERE id = ?')
        .get(input.id) as unknown as ResourceRow;
      const reconciled = reconcileFlowDocumentWrite(db, existing, rowToEnvelope(updated));
      const document = rowToEnvelope(updated);
      notifyDocumentsChanged([document, ...reconciled.map(id => getDocument({ id })!)]);
      return document;
    });
  }

  function updateDocuments(inputs: UpdateDocumentInput[]): DocumentEnvelope[] {
    if (new Set(inputs.map((input) => input.id)).size !== inputs.length) {
      throw new Error('Batch update contains duplicate document ids.');
    }
    const now = nowSeconds();
    return transaction(() => {
      const updated: DocumentEnvelope[] = [];
      const reconciledDocuments: DocumentEnvelope[] = [];
      for (const requested of inputs) {
        let input = requested;
        const document = getDocument({ id: input.id });
        if (document && isFlowKind(document.kind)) {
          input = { ...input, ...prepareFlowDocument(db, document.kind, input.spec, input.status, document) };
        }
        input = { ...input, spec: normalizeTopicAssignment(document, input.spec, input.topicTransferMode) };
        if (document?.kind === AGENT_KIND) input.spec = validateAgent(input.spec, input.id);
        if (document?.kind === AGENT_MESSAGE_KIND) {
          input.spec = validateMessage(input.spec, input.id);
          if (input.status !== undefined && Object.keys(input.status).length) throw new Error('AgentMessage envelope status must be empty.');
        }
        const live = db
          .prepare('SELECT resource_version FROM resources WHERE id = ? AND deleted_at IS NULL')
          .get(input.id) as unknown as { resource_version: number } | undefined;
        if (!live) throw new NotFoundError(input.id);
        if (live.resource_version !== input.expectedResourceVersion) {
          throw new ConflictError(input.id, input.expectedResourceVersion, live.resource_version);
        }

        db.prepare("UPDATE store_meta SET value = value + 1 WHERE key = 'resource_version'").run();
        const counter = db
          .prepare("SELECT value FROM store_meta WHERE key = 'resource_version'")
          .get() as unknown as { value: number } | undefined;
        const next = counter?.value ?? 0;
        const setCols = ['spec = ?', 'updated_at = ?', 'resource_version = ?'];
        const params: unknown[] = [JSON.stringify(input.spec), now, next];
        if (document?.kind === AGENT_KIND) {
          setCols.push('agent_name_key = ?');
          params.push(normalizeAgentName(String(input.spec.name)));
        }
        if (input.labels !== undefined) {
          setCols.push('labels = ?');
          params.push(JSON.stringify(input.labels));
        }
        if (input.status !== undefined) {
          setCols.push('status = ?');
          params.push(JSON.stringify(input.status));
        }
        params.push(input.id, input.expectedResourceVersion);
        const result = db.prepare(
          `UPDATE resources SET ${setCols.join(', ')}
           WHERE id = ? AND resource_version = ? AND deleted_at IS NULL`,
        ).run(...(params as never[]));
        if (Number(result.changes) === 0) {
          throw new ConflictError(input.id, input.expectedResourceVersion, live.resource_version);
        }
        const row = db.prepare('SELECT * FROM resources WHERE id = ?').get(input.id) as unknown as ResourceRow;
        const reconciled = reconcileFlowDocumentWrite(db, document, rowToEnvelope(row));
        updated.push(rowToEnvelope(row));
        reconciledDocuments.push(...reconciled.map(id => getDocument({ id })!));
      }
      notifyDocumentsChanged([...updated, ...reconciledDocuments]);
      return updated;
    });
  }

  function deleteDocument(input: DeleteDocumentInput): DocumentEnvelope {
    if (input.id === SYSTEM_IMPORT_AGENT_ID) throw new Error('The System Import agent cannot be deleted.');
    const target = getDocument({ id: input.id });
    if (target) guardFlowDeletion(db, target);
    if (target?.kind === AGENT_MESSAGE_KIND) validateMessage(target.spec, input.id);
    guardMessageReferences(input.id);
    const now = nowSeconds();
    const hasExpected = input.expectedResourceVersion !== undefined;

    return transaction(() => {
      db.prepare(
        "UPDATE store_meta SET value = value + 1 WHERE key = 'resource_version'",
      ).run();
      const counter = db
        .prepare("SELECT value FROM store_meta WHERE key = 'resource_version'")
        .get() as unknown as { value: number } | undefined;
      const next = counter?.value ?? 0;

      // Stamp deleted_at only on a live row. When an expected version is given,
      // it's part of the WHERE (CAS); otherwise we soft-delete unconditionally.
      const sql = hasExpected
        ? `UPDATE resources
             SET deleted_at = ?, updated_at = ?, resource_version = ?
           WHERE id = ? AND deleted_at IS NULL AND resource_version = ?`
        : `UPDATE resources
             SET deleted_at = ?, updated_at = ?, resource_version = ?
           WHERE id = ? AND deleted_at IS NULL`;
      const result = hasExpected
        ? db
            .prepare(sql)
            .run(now, now, next, input.id, input.expectedResourceVersion as number)
        : db.prepare(sql).run(now, now, next, input.id);

      if (Number(result.changes) === 0) {
        // Distinguish not-found from version-mismatch by reading the live row.
        // A mismatch is only possible when an expected version was supplied.
        const live = db
          .prepare('SELECT resource_version FROM resources WHERE id = ? AND deleted_at IS NULL')
          .get(input.id) as unknown as { resource_version: number } | undefined;
        if (!live) {
          throw new NotFoundError(input.id);
        }
        throw new ConflictError(
          input.id,
          input.expectedResourceVersion as number,
          live.resource_version,
        );
      }

      const deleted = db
        .prepare('SELECT * FROM resources WHERE id = ?')
        .get(input.id) as unknown as ResourceRow;
      const document = rowToEnvelope(deleted);
      notifyDocumentsChanged([document]);
      return document;
    });
  }

  function restoreDocument(input: RestoreDocumentInput): DocumentEnvelope {
    const deleted = getDocument({ id: input.id, includeDeleted: true });
    if (deleted && isFlowKind(deleted.kind)) prepareFlowDocument(db, deleted.kind, deleted.spec, deleted.status, deleted);
    if (deleted?.kind === AGENT_KIND) validateAgent(deleted.spec, input.id);
    const restoredSpec = deleted?.kind === AGENT_MESSAGE_KIND ? validateMessage(deleted.spec, input.id, true) : null;
    const now = nowSeconds();

    return transaction(() => {
      db.prepare(
        "UPDATE store_meta SET value = value + 1 WHERE key = 'resource_version'",
      ).run();
      const counter = db
        .prepare("SELECT value FROM store_meta WHERE key = 'resource_version'")
        .get() as unknown as { value: number } | undefined;
      const next = counter?.value ?? 0;

      // Clear deleted_at only on a currently soft-deleted row.
      const result = db
        .prepare(
          `UPDATE resources
             SET deleted_at = NULL, updated_at = ?, resource_version = ?,
                 agent_name_key = CASE WHEN kind = 'Agent' THEN ? ELSE agent_name_key END,
                 spec = COALESCE(?, spec)
           WHERE id = ? AND deleted_at IS NOT NULL`,
        )
        .run(now, next,
          deleted?.kind === AGENT_KIND ? normalizeAgentName(String(deleted.spec.name)) : null,
          restoredSpec ? JSON.stringify(restoredSpec) : null,
          input.id);

      if (Number(result.changes) === 0) {
        // No soft-deleted row for this id: unknown id or it's already live.
        throw new NotFoundError(input.id);
      }

      // getDocument filters out deleted rows, but this row is now live; still,
      // read it directly by id to build the restored envelope.
      const restored = db
        .prepare('SELECT * FROM resources WHERE id = ?')
        .get(input.id) as unknown as ResourceRow;
      const document = rowToEnvelope(restored);
      notifyDocumentsChanged([document]);
      return document;
    });
  }

  return {
    db,
    path: dbFilePath,
    getResourceVersion() {
      const row = db.prepare("SELECT value FROM store_meta WHERE key = 'resource_version'").get() as { value: number };
      return row.value;
    },
    onDocumentsChanged(listener) {
      changeListeners.add(listener);
      return () => { changeListeners.delete(listener); };
    },
    transaction,
    createAttachment,
    getAttachment,
    createDocument,
    listDocuments,
    listDocumentsByCreation,
    getDocument,
    updateDocument,
    updateDocuments,
    deleteDocument,
    restoreDocument,
    close(): void {
      changeListeners.clear();
      db.close();
    },
  };
}

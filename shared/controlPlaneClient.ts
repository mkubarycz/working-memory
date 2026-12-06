/**
 * Extension-host MCP client for the Working Memory control-plane (WM 13.0
 * "blackboard-tab").
 *
 * The Blackboard tab is the agentic-first test harness for the document store:
 * it reads documents through the SAME MCP surface an agent uses — the
 * control-plane's Streamable-HTTP `/mcp` endpoint — rather than the journal DB,
 * a REST side-channel, or VS Code's `lm.invokeTool` plumbing. Reading through
 * the real `wm-document-read` tool means a bug in the
 * tool handler, its Zod schema, or the transport shows up HERE instead of being
 * masked. Using our own SDK `Client` (not VS Code's MCP client) isolates our
 * server so a broken Blackboard points at our code, not the editor's.
 *
 * Everything here is best-effort: when the daemon isn't running (no port file)
 * or a call fails, we return a typed "unavailable" result so the UI can render
 * an empty state. A dropped connection resets the lazy-singleton client so the
 * next call reconnects. The module is VS Code-free so it can be unit-tested
 * against an ephemeral in-process server.
 *
 * The SDK ships dual CJS/ESM behind an `exports` map. Node16 module resolution
 * selects its public CommonJS entry points for the shared/control-plane build.
 */

import * as os from 'node:os';
import { readFileSync } from 'node:fs';
import { Client, StreamableHTTPClientTransport, SdkHttpError } from '@modelcontextprotocol/client';
import { closeMcpSession, sessionLifecycleFetch, staleSessionRejected } from './mcpLifecycle';
import { parseDocumentChanges, type DocumentChanges } from './documentChanges';
import { abortable } from './abort';
import { SEMANTIC_SEARCH_INFERENCE_TIMEOUT_MS } from '../control-plane/src/embeddingContract';
import { topicPlacementSchema, topicPlacementApplySchema, type TopicPlacement, type TopicPlacementApply } from '../control-plane/src/topicPlacementContract';
import { agentMessageCardSchema, placementCardRefreshInputSchema, type AgentMessageCard, type PlacementCardChoice } from '../control-plane/src/agentMessageCardContract';
import { isDocumentSearchResult, type DocumentSearchInput, type DocumentSearchResult } from './documentSearch';
import {
  controlPlanePortFilePath,
  parsePortInfo,
  resolveControlPlaneHome,
} from '../shared/controlPlaneShared';

/** Client identity advertised to the control-plane during the MCP handshake. */
const CLIENT_NAME = 'working-memory-extension';
const RETRYABLE_READ_TOOLS = new Set([
  'wm-document-read',
  'wm-document-search',
  'wm-document-query',
  'wm-embeddings-status',
  'wm-embeddings-dashboard',
  'wm-related-topics',
  'wm-topic-suggest-placement',
  'wm-semantic-search',
  'wm-semantic-status',
  'ws-workstream-read', 'ws-containerclaim-read', 'ws-topic-read', 'ws-topictype-read', 'ws-config-read',
  'ws-agent-read', 'ws-agent-message-read', 'ws-alert-read', 'ws-commandjournal-read',
]);
const CLIENT_VERSION = '0.1.0';

/**
 * The document envelope as returned by the control-plane store — mirrored here
 * (the extension build and the control-plane build are separate TS programs).
 * Kept structurally identical to `control-plane/src/store.ts::DocumentEnvelope`.
 */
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

/** Result of `listDocuments` — `available:false` means the daemon is down / a call failed. */
export interface ListDocumentsResult {
  available: boolean;
  documents: DocumentEnvelope[];
  /** Present when `available` is false. */
  error?: string;
}

/** Result of `getDocument` — `document:null` means "not found" when available. */
export interface GetDocumentResult {
  available: boolean;
  document: DocumentEnvelope | null;
  error?: string;
}

export interface GetDocumentInput {
  id?: string;

  kind?: string;
  /**
   * When true, a by-id read also returns a soft-deleted document. Used to
   * locate a workstream document by id in order to undelete it (restore is by
   * id, but callers only know the id). Defaults to false (live rows only).
   */
  includeDeleted?: boolean;
}

/**
 * Result of a write (`createDocument`/`updateDocument`/`deleteDocument`).
 *
 * Mirrors the read-result pattern's `available` flag but adds a third state so
 * callers can tell a dead daemon apart from a tool-level rejection:
 *   - `available:false`               → daemon unreachable / transport failed
 *     (same meaning as the read results). `error` carries the transport error.
 *   - `available:true`, `document:null`, `error` set → the tool ran but
 *     REJECTED the write (unknown id, version conflict, spec validation, …).
 *     The control-plane's `asError` returns a plain-text message, surfaced here.
 *   - `available:true`, `document` set → success; `document` is the envelope.
 */
export interface WriteDocumentResult {
  available: boolean;
  document: DocumentEnvelope | null;
  error?: string;
}

export interface CreateDocumentInput {
  kind: string;

  labels?: Record<string, string>;
  spec?: Record<string, unknown>;
}

export interface UpdateDocumentInput {
  id: string;
  expectedResourceVersion: number;
  spec?: Record<string, unknown>;

  labels?: Record<string, string>;
}

export interface DeleteDocumentInput {
  id: string;
  restore?: boolean;
  expectedResourceVersion?: number;
}

/**
 * The authored workstream lifecycle status (a `spec` field), mirroring migration
 * 014 and the control-plane Workstream kind enum. Legacy 'open' is NOT part of
 * this enum — it only ever existed as a pre-migration DB value.
 */
export type WorkstreamLifecycleStatus = 'queue' | 'progress' | 'backlog' | 'closed';

/**
 * The legacy workstream shape returned by the control-plane `ws-*` domain API
 * (mapped from a Workstream document by the kind's `Workstream` POCO). This
 * client OWNS the type: the extension-host consumers (LM tools, panel, commands)
 * speak this shape and no longer reach through the retired
 * `src/domain/workstreams.ts` mapping. Kept structurally identical to
 * `control-plane/src/kinds/workstream/workstream.ts::IWorkstream`.
 */
export interface Workstream {
  /** Document ID. Distinct from the legacy integer rowid. */
  id: string;

  title: string;
  status: WorkstreamLifecycleStatus;
  closure: string | null;
  /** Stable sort position within the current Active lifecycle section. */
  position?: number;
  pinned?: boolean;
  includeClosedTopics?: boolean;
  opened_at: number;
  updated_at: number;
  closed_at: number | null;
  /** CAS counter from the envelope, for a subsequent update. */
  resourceVersion: number;
}

/**
 * Thrown by the typed `ws-*` domain methods (`wsRead`/`wsCreate`/`wsUpdate`/
 * `wsDelete`) when the daemon is unreachable or a tool result is flagged
 * `isError` (unknown id, version conflict, spec validation, …). Unlike the
 * generic `wm-document-*` helpers — which return an `{ available }` result
 * wrapper so the Blackboard can render an empty state — the domain methods
 * return the mapped value directly, so failures MUST throw. The control-plane's
 * plain-text `asError` message is preserved so conflicts / not-found surface
 * clearly to the caller (the LM-tool `safe()` wrapper, panel refresh, commands).
 */
export class ControlPlaneClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ControlPlaneClientError';
  }
}

export interface WsReadInput {

  id?: string;
  query?: string;
  limit?: number;
}

export interface WsCreateInput {

  title: string;
  status?: string;
  closure?: string;
  pinned?: boolean;
  includeClosedTopics?: boolean;
}

export interface WsUpdateInput {
  id: string;
  title?: string;
  status?: string;
  closure?: string;
  position?: number;
  pinned?: boolean;
  includeClosedTopics?: boolean;
}

export interface WsReorderInput {
  updates: Array<{
    id: string;
    status: 'queue' | 'progress' | 'backlog';
    position: number;
  }>;
}

export interface WsDeleteInput {
  id: string;
  restore?: boolean;
}

export interface DockerRuntimeSpec {
  type: 'docker';
  buildContext?: string;
  dockerfile?: string;
  imageSource?: 'registry';
  restartPolicy?: 'unless-stopped';
  memoryMb?: number;
  cpus?: number;
  environment?: Record<string, string>;
  network?: string;
  imageName: string;
  containerName: string;
  hostPort: number;
  containerPort: number;
  healthPath: string;
  entryPath: string;
  volumes?: Array<{ name: string; mountPath: string }>;
  additionalPorts?: Array<{ hostPort: number; containerPort: number; protocol: 'tcp' | 'udp'; hostIp?: '127.0.0.1' | '0.0.0.0' }>;
}

export interface AppMcpEndpoint {
  transport: 'streamable-http';
  url: string;
}

export interface ApplicationContractMetadata {
  id: string;
  contractVersion: string;
  discovery: { toolName: string; url?: string };
  capabilities: string[];
  dataOwnership: 'application';
  healthUrl?: string;
  uiUrl?: string;
  httpUrl?: string;
}

export interface ContainerClaim {
  id: string;

  title: string;
  repository: string;
  sourceRevision?: string;
  runtime?: DockerRuntimeSpec;
  mcp?: AppMcpEndpoint;
  application?: ApplicationContractMetadata;
  desktop?: ContainerAppPresentation;
  created_at: number;
  updated_at: number;
  resourceVersion: number;
}

export interface ContainerAppPresentation {
  icon?: string;
  embeddable?: boolean;
}

export interface ContainerClaimReadInput {

  id?: string;
  query?: string;
  limit?: number;
}

export interface ContainerClaimCreateInput {

  title: string;
  repository: string;
  sourceRevision?: string;
  runtime?: DockerRuntimeSpec;
  mcp?: AppMcpEndpoint;
  application?: ApplicationContractMetadata;
  desktop?: ContainerAppPresentation;
}

export interface ContainerClaimUpdateInput {
  id: string;
  title?: string;
  repository?: string;
  sourceRevision?: string | null;
  runtime?: DockerRuntimeSpec | null;
  mcp?: AppMcpEndpoint | null;
  application?: ApplicationContractMetadata | null;
  desktop?: ContainerAppPresentation | null;
}

/**
 * The topic shape returned by the control-plane `ws-topic-*` domain API (mapped
 * from a Topic document by the kind's `Topic` POCO). This client OWNS the type,
 * exactly as it owns {@link Workstream}: the extension-host topic consumers (LM
 * tools, panel, commands, the topic virtual doc) speak this shape and no longer
 * reach through the journal `topics` table (WM 13.0 "topic-consumer-repoint").
 * Kept structurally identical to
 * `control-plane/src/kinds/topic/topic.ts::ITopic`.
 *
 * Two relational fields are flat id arrays (spec refs), NOT the journal's rich
 * join rows:
 *   - `workstreams` — the member workstream ids. Per-workstream focus is a
 *     separate `focusedWorkstreams` subset (there is no per-link `focused` flag
 *     the way the journal join row carried one).
 *   - `focusedWorkstreams` — the subset of `workstreams` for which this topic is
 *     focused/pinned. A workstream's focused topics = topics whose
 *     `focusedWorkstreams` includes that workstream's id.
 *   - `parents` — the parent topic ids (the topic DAG).
 */
export interface Topic {
  /** Document ID. */
  id: string;

  title: string;
  body: string;
  status: 'open' | 'closed';
  topicType: string;
  /** Parent topic ids (the topic DAG). */
  parents: string[];
  /** Member workstream ids (topic↔workstream membership). */
  workstreams: string[];
  /** Subset of `workstreams` this topic is focused/pinned in (per-workstream focus). */
  focusedWorkstreams: string[];
  created_at: number;
  updated_at: number;
  /** CAS counter from the envelope, for a subsequent update. */
  resourceVersion: number;
}

export type TopicMetadata = Omit<Topic, 'body'>;

export type TopicMetadataReadInput = TopicReadInput & { metadataOnly: true; query?: never };

export interface TopicReadInput {

  id?: string;
  query?: string;
  /** Filter to topics whose `workstreams` membership includes this id. */
  workstream?: string;
  limit?: number;
}

export interface TopicCreateInput {

  title: string;
  body?: string;
  status?: string;
  topicType?: string;
  parents?: string[];
  workstreams?: string[];
  focusedWorkstreams?: string[];
}

export interface TopicUpdateInput {
  id: string;
  title?: string;
  body?: string;
  status?: string;
  topicType?: string;
  parents?: string[];
  workstreams?: string[];
  focusedWorkstreams?: string[];
}

export interface TopicTransferInput {
  id: string;
  sourceWorkstream?: string;
  targetWorkstream: string;
  move?: boolean;
}

export interface TopicCloseTreeInput {
  id: string;
  includeSharedDescendants?: boolean;
  dryRun?: boolean;
}

export interface TopicCloseTreeResult {
  root: { id: string;  title: string; resourceVersion: number };
  dryRun: boolean;
  includeSharedDescendants: boolean;
  matchedCount: number;
  matchedIds: string[];
  closedCount: number;
  closedIds: string[];
  alreadyClosedCount: number;
  alreadyClosedIds: string[];
  skippedSharedCount: number;
  skippedSharedIds: string[];
}

export interface TopicType {
  id: string;

  label: string;
  icon: string;
  description: string;
  body_template: string;
  created_at: number;
  updated_at: number;
  /** CAS counter from the envelope, for a subsequent update. */
  resourceVersion: number;
}

export interface TopicTypeReadInput {

  id?: string;
  query?: string;
  limit?: number;
}

export interface TopicTypeUpdateInput {
  id: string;
  label?: string;
  icon?: string;
  description?: string;
  body_template?: string;
}

export interface TopicTypeCreateInput {

  label: string;
  icon: string;
  description: string;
  body_template?: string;
}

/** A named bag of string key-value pairs (`data`), identified by id. */
export interface Config {
  id: string;

  name: string;
  /** The key-value pairs. Values are always strings. */
  data: Record<string, string>;
  status: string;
  created_at: number;
  updated_at: number;
  /** CAS counter from the envelope, for a subsequent update. */
  resourceVersion: number;
}

export interface ConfigReadInput {

  id?: string;
  query?: string;
  limit?: number;
}

export interface ConfigCreateInput {

  name?: string;
  data: Record<string, string>;
  status?: string;
}

export interface ConfigUpdateInput {
  id: string;
  name?: string;
  /** Key-value pairs to MERGE onto the existing map. */
  data?: Record<string, string>;
  status?: string;
}

export interface ConfigDeleteInput {
  id: string;
  restore?: boolean;
}

export interface TopicDeleteInput {
  id: string;
  restore?: boolean;
}

export interface TopicAttachWorkstreamInput {
  id: string;
  workstream: string;
}

export interface TopicDetachWorkstreamInput {
  id: string;
  workstream: string;
}

export interface TopicSetFocusInput {
  id: string;
  workstream: string;
}

export interface TopicClearFocusInput {
  id: string;
  workstream: string;
}

/**
 * The alert shape returned by the control-plane `ws-alert-read` domain API
 * (mapped from an Alert document by the kind's `Alert` POCO). This client OWNS
 * the type, exactly as it owns {@link Workstream} and {@link Topic}: the
 * extension-host consumers (panel bubble aggregation) speak this shape and no
 * longer reach through the journal `alerts` table for the control-plane cards.
 * Kept structurally identical to
 * `control-plane/src/kinds/alert/alert.ts::IAlert`.
 *
 * `topics` is a flat topic-id reference array (`spec.topics`) — the same id
 * space the Topic membership uses — so a card's bubble can be computed by
 * matching an alert's `topics` against a topic (or workstream member) id.
 */
/** @deprecated External compatibility only; use AgentMessage. */
export interface Alert {
  /** Document ID. Alerts use their document ID. */
  id: string;

  title: string;
  description: string;
  recommended_action: string;
  /** Authored lifecycle status; `closed` alerts are excluded from bubbles. */
  status: 'alert' | 'informational' | 'closed';
  dedupe_key: string | null;
  created_by: string;
  /** Referenced topic ids (the same id space as Topic membership). */
  topics: string[];
  created_at: number;
  updated_at: number;
  /** CAS counter from the envelope, for a subsequent update. */
  resourceVersion: number;
}

export interface AlertReadInput {
  id?: string;
  query?: string;
  limit?: number;
}

/**
 * Fields for `ws-alert-update` (identified by `id`; only the provided fields are
 * sent). Mirrors {@link TopicUpdateInput}: a partial patch the control-plane
 * merges + re-validates before a compare-and-swap write.
 */
export interface AlertUpdateInput {
  id: string;
  status?: 'alert' | 'informational' | 'closed';
  title?: string;
  description?: string;
  recommended_action?: string;
  dedupe_key?: string | null;
  created_by?: string;
  topics?: string[];
}

/**
 * Fields for `ws-alert-create`. Alerts use document IDs — the control-plane returns
 * the created alert (whose `id` is the handle for later update/delete). Only
 * `description` is required by the kind; the rest default server-side.
 */
export interface AlertCreateInput {
  description: string;
  title?: string;
  recommended_action?: string;
  status?: 'alert' | 'informational' | 'closed';
  dedupe_key?: string | null;
  created_by?: string;
  topics?: string[];
}

/** Fields for `ws-alert-delete` (identified by `id`; `restore` undeletes). */
export interface AlertDeleteInput {
  id: string;
  restore?: boolean;
}

export type AgentMessageCategory = 'request' | 'approval' | 'error' | 'completion' | 'reminder';
export interface RegisteredAgent {
  id: string;
  name: string;
  description: string;
  resourceVersion: number;
}
export type AgentMessageSeverity = 'info' | 'warning' | 'error';
export type AgentMessageStatus = 'open' | 'resolved';
export interface AgentMessageRelation { kind: string; id: string }
export interface AgentMessageProvenance {
  agent?: string;
  journal_id?: string;
  run_id?: string;
  session_id?: string;
  url?: string;
  pr?: string;
  source?: string;
}
export interface AgentMessageDecisionInput {
  outcome: 'approved' | 'rejected';
  decided_by: string;
  reason?: string;
}
export interface AgentMessageDecision extends AgentMessageDecisionInput {
  /** Server-recorded Unix epoch seconds; communication, never execution authority. */
  decided_at: number;
}

export interface AgentMessage {
  id: string;
  agent_id: string;
  agent_name: string;

  title: string;
  description: string;
  recommended_action: string;
  category: AgentMessageCategory;
  card?: AgentMessageCard;
  /** Reminder deadline in Unix epoch seconds. */
  due_at?: number;
  severity: AgentMessageSeverity;
  status: AgentMessageStatus;
  attention: boolean;
  topics: string[];
  relations: AgentMessageRelation[];
  provenance?: AgentMessageProvenance;
  decision?: AgentMessageDecision;
  legacy_source?: Record<string, unknown>;
  dedupe_key: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  /** Deletion metadata when supplied by the envelope; distinct from message status. */
  deleted_at?: number | null;
  resourceVersion: number;
}

export interface AgentMessageCreateInput {
  /** Look up/register with agentRead/agentCreate, remember the id, and reuse it. */
  agent_id: string;
  title: string;
  description: string;
  category: AgentMessageCategory;
  card?: AgentMessageCard;
  due_at?: number;
  recommended_action?: string;
  severity?: AgentMessageSeverity;
  status?: AgentMessageStatus;
  attention?: boolean;
  topics?: string[];
  relations?: AgentMessageRelation[];
  provenance?: AgentMessageProvenance;
  decision?: AgentMessageDecisionInput;
  dedupe_key?: string;
  created_by?: string;
}
export interface PlacementCardRefresh {
  result: TopicPlacement;
  message: AgentMessage | null;
  decision?: 'publish' | 'accept';
}
export interface AgentMessageUpdateInput extends Partial<AgentMessageCreateInput> {
  id: string;
  expectedResourceVersion?: number;
}
export interface AgentMessageSnoozeInput {
  id: string;
  due_at: number;
  expectedResourceVersion?: number;
}
export interface AgentMessageReadInput {
  id?: string;
  query?: string;
  limit?: number;
  offset?: number;
  expectedSnapshotVersion?: number;
  includeDeleted?: boolean;
  category?: AgentMessageCategory;
  status?: AgentMessageStatus;
  attention?: boolean;
}
export interface AgentMessagePage {
  count: number;
  messages: AgentMessage[];
  totalCount: number;
  nextOffset: number | null;
  snapshotVersion: number;
}
export interface AgentMessageDeleteInput {
  id: string;
  expectedResourceVersion?: number;
  restore?: boolean;
}

export type CommandJournalStatus =
  | 'running'
  | 'awaiting_confirmation'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export interface CommandJournalScopeRef {
  kind: string;
  id: string;

  title?: string;
}

export interface CommandJournalEntityRef extends CommandJournalScopeRef {
  relation: 'referenced' | 'mutated';
}

export type CommandJournalEvent =
  | { id: string; sequence: number; timestamp: number; type: 'model_turn'; role: 'assistant' | 'system'; iteration: number; assistantText?: string; contentParts?: Array<{ type: 'text' | 'reasoning'; text: string }>; providerResponseId?: string; finishReason?: string; usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }; durationMs: number }
  | ({ id: string; sequence: number; timestamp: number; type: 'tool_call'; modelTurnId: string; callId: string; toolName: string; retryOfCallId?: string; dedupedOfCallId?: string } & ({ arguments: unknown; argumentParseError?: never } | { arguments?: never; argumentParseError: string }))
  | { id: string; sequence: number; timestamp: number; type: 'tool_result'; callId: string; status: 'success' | 'failure' | 'cancelled'; result?: unknown; error?: unknown; durationMs: number }
  | { id: string; sequence: number; timestamp: number; type: 'confirmation_requested'; confirmationId: string; callId?: string; prompt: string; payload?: unknown }
  | { id: string; sequence: number; timestamp: number; type: 'confirmation_resolved'; confirmationId: string; callId?: string; resolution: 'approved' | 'rejected' | 'cancelled' }
  | { id: string; sequence: number; timestamp: number; type: 'run_error'; stage: string; message: string; code?: string; retryable?: boolean; details?: unknown };

export interface CommandJournalCompletion {
  finalAssistantText: string;
  stopReason: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  timing?: { totalMs: number; modelMs?: number; toolsMs?: number };
  mutated: boolean;
  navigationTarget?: CommandJournalScopeRef;
}

export interface CommandJournal {
  id: string;
  resourceVersion: number;
  createdAt: number;
  updatedAt: number;
  schemaVersion: 2;
  status: CommandJournalStatus;
  startedAt: number;
  completedAt?: number;
  provider: { endpoint: string; mode: string; model: string };
  request: {
    userText: string;
    attachments?: CommandJournalAttachment[];
  };
  primaryScope: CommandJournalScopeRef;
  entityRefs: CommandJournalEntityRef[];
  events: CommandJournalEvent[];
  completion?: CommandJournalCompletion;
}

export interface CommandJournalAttachment {
  id: string;
  filename: string;
  mimeType: string;
}

export interface CommandJournalCreateInput {
  startedAt: number;
  provider: CommandJournal['provider'];
  request: CommandJournal['request'];
  primaryScope: CommandJournalScopeRef;
  entityRefs?: CommandJournalEntityRef[];
}

export interface CommandJournalAppendInput {
  id: string;
  expectedResourceVersion: number;
  events: CommandJournalEvent[];
  entityRefs?: CommandJournalEntityRef[];
}

export interface CommandJournalFinalizeInput {
  id: string;
  expectedResourceVersion: number;
  status: Exclude<CommandJournalStatus, 'running' | 'awaiting_confirmation'>;
  completedAt: number;
  completion: CommandJournalCompletion;
  entityRefs?: CommandJournalEntityRef[];
}

export interface CommandJournalToolEventSummary {
  sequence: number;
  timestamp: number;
  toolName: string;
  callId: string;
  status: 'pending' | 'success' | 'failure' | 'cancelled';
}

export interface CommandJournalSummary {
  id: string;
  resourceVersion: number;
  createdAt: number;
  startedAt: number;
  completedAt?: number;
  status: CommandJournalStatus;
  request: CommandJournal['request'];
  primaryScope: CommandJournalScopeRef;
  entityRefs: CommandJournalEntityRef[];
  completion?: Pick<CommandJournalCompletion, 'finalAssistantText' | 'stopReason' | 'mutated' | 'navigationTarget'>;
  eventSummaries: CommandJournalToolEventSummary[];
}

export interface CommandJournalHistoryInput {
  limit?: number;
  cursor?: string;
  primaryScope?: Pick<CommandJournalScopeRef, 'kind' | 'id'>;
  entityRef?: Pick<CommandJournalEntityRef, 'kind' | 'id'> &
    Partial<Pick<CommandJournalEntityRef, 'relation'>>;
}

export interface CommandJournalHistoryPage {
  /** Newest-first; reverse accumulated pages when rendering chronological history. */
  journals: CommandJournalSummary[];
  nextCursor?: string;
}

export interface CommandJournalDetailInput {
  id: string;
}


export interface ControlPlaneClientOptions {
  getToken?: (mcpUrl: string) => string | null;
  onUnauthorized?: (mcpUrl: string, rejectedToken: string | null) => void;
  /**
   * Resolve the `/mcp` URL to connect to, or `null` when the daemon is
   * unavailable. Defaults to reading the discovery port file. Tests inject a
   * fixed URL pointing at an ephemeral in-process server.
   */
  resolveUrl?: () => string | null;
  /**
   * Whether the `WM_CONTROL_PLANE_HOME` env override may steer the default URL
   * resolver. Only true in Development (the F5 sandbox); in Production the env
   * is ignored so a leaked sandbox var can't repoint chat's tools at the
   * sandbox daemon. Ignored when `resolveUrl` is supplied.
   */
  allowEnvOverride?: boolean;
  /**
   * Sink for transport-level errors surfaced by the MCP SDK (SSE stream
   * disconnects, failed reconnection attempts). Best-effort observability only:
   * these fire when the daemon dies while a stream is open and are expected
   * during a control-plane restart/shutdown. Defaults to a no-op (keeps this
   * module VS Code-free / unit-testable).
   */
  onError?: (err: unknown) => void;
}

export class InstanceAuthenticationError extends Error {}

/**
 * One canonical tool as advertised by the control-plane's MCP `tools/list`. The
 * command widget derives its LOCAL tool catalog from these so the control-plane
 * kind files are the single source of truth (WM 14.2.1
 * "derive-local-tools-from-canonical-registry"). `inputSchema` is already JSON
 * Schema (the SDK converts the kind's zod shape), so it maps almost directly
 * into a local `LlamaToolDef.function.parameters`.
 */
export interface CanonicalToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

/**
 * Structured outcome of the generic {@link ControlPlaneClient.callTool} used by
 * the command widget's generic dispatch. Unlike the typed `ws-*` domain methods
 * (which throw), this mirrors the read-result pattern: `ok:false` for a dead
 * daemon OR a tool-level rejection (`isError`), `ok:true` with the parsed JSON
 * payload otherwise.
 */
export interface ToolCallOutcome {
  ok: boolean;
  /** Parsed JSON payload from the tool's text content on success. */
  result?: unknown;
  /** Error message when the daemon is unreachable or the tool rejected the call. */
  error?: string;
}

/** MCP text content shape (a subset of the SDK's `CallToolResult.content`). */
interface TextContentLike {
  type: string;
  text?: string;
}

/**
 * Parse the single text content block of an MCP tool result as JSON. Tool
 * results come back as `{ content: [{ type:'text', text: JSON.stringify(...) }]}`.
 * Returns `null` when there is no parseable text block.
 */
function parseToolText(result: unknown): unknown {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return null;
  }
  const block = (content as TextContentLike[]).find(
    (c) => c && c.type === 'text' && typeof c.text === 'string',
  );
  if (!block || typeof block.text !== 'string') {
    return null;
  }
  try {
    return JSON.parse(block.text);
  } catch {
    return null;
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Extract the plain-text message from a tool result flagged `isError`. The
 * control-plane's `asError` returns `{ isError:true, content:[{type:'text',
 * text:<message>}] }` where `text` is a RAW message string (not JSON), unlike
 * the success path which JSON-encodes the envelope.
 */
function errorTextOf(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) {
    const block = (content as TextContentLike[]).find(
      (c) => c && c.type === 'text' && typeof c.text === 'string',
    );
    if (block && typeof block.text === 'string' && block.text.length > 0) {
      return block.text;
    }
  }
  return 'Control plane returned an error';
}

/**
 * Interpret a document write tool result into a {@link WriteDocumentResult}.
 * `isError` results become an available-but-rejected result carrying the
 * message; a success result is parsed as the envelope JSON.
 */
function interpretWriteResult(result: unknown): WriteDocumentResult {
  if ((result as { isError?: unknown }).isError === true) {
    return { available: true, document: null, error: errorTextOf(result) };
  }
  const parsed = parseToolText(result) as DocumentEnvelope | null;
  if (!parsed || !parsed.metadata || !parsed.kind) {
    return { available: true, document: null, error: 'Malformed control-plane response' };
  }
  return { available: true, document: parsed };
}


/**
 * Default URL resolver: read the discovery port file (`{ port, pid }`) under
 * the control-plane home and return its `/mcp` URL. `null` when the file is
 * missing or malformed (daemon not running yet).
 */
function defaultResolveUrl(allowEnvOverride: boolean): string | null {
  const home = resolveControlPlaneHome({
    platform: process.platform,
    env: process.env,
    homedir: os.homedir(),
    allowEnvOverride,
  });
  const portFile = controlPlanePortFilePath(home);
  let raw: string;
  try {
    raw = readFileSync(portFile, 'utf8');
  } catch {
    return null;
  }
  const info = parsePortInfo(raw);
  if (!info) {
    return null;
  }
  return `http://127.0.0.1:${info.port}/mcp`;
}

/**
 * Lazy-singleton MCP client for the control-plane. Connects on first use and
 * reuses the session across calls; a failed call drops the client so the next
 * one reconnects (handling daemon restarts / dropped connections).
 */
export class ControlPlaneClient {
  private readonly lifetime = new AbortController();

  async watchDocumentChanges(onChange: (change: DocumentChanges) => void, signal: AbortSignal): Promise<void> {
    const mcpUrl = this.resolveUrl();
    if (!mcpUrl) throw new Error('No Working Memory environment is available for live updates.');
    const stopped = AbortSignal.any([signal, this.lifetime.signal]);
    let version: number | undefined;
    while (!stopped.aborted) {
      const url = new URL('/changes', mcpUrl);
      if (version !== undefined) url.searchParams.set('since', String(version));
      const response = await this.fetch(url, { signal: AbortSignal.any([stopped, AbortSignal.timeout(35_000)]) });
      if (!response.ok) {
        throw new Error(response.status === 404
          ? 'Live updates require upgrading the selected Working Memory data-tier instance.'
          : `Working Memory live updates failed: HTTP ${response.status}.`);
      }
      const change = parseDocumentChanges(await response.json());
      if (change.reset || change.resourceVersion !== version) onChange(change);
      version = change.resourceVersion;
    }
  }
  private readonly resolveUrl: () => string | null;
  private readonly onError: (err: unknown) => void;
  private readonly onCleanupError: (err: unknown) => void;
  private readonly getToken: (mcpUrl: string) => string | null;
  private readonly onUnauthorized: (mcpUrl: string, rejectedToken: string | null) => void;
  private authenticationError: string | null = null;
  private client: Client | null = null;
  private readonly staleConnections = new WeakSet<Client>();
  private transport: StreamableHTTPClientTransport | null = null;
  /** In-flight connect, so concurrent calls share one handshake. */
  private connecting: Promise<Client | null> | null = null;
  private disposed = false;
  private disposing: Promise<void> | null = null;
  private readonly closing = new Set<Promise<void>>();

  constructor(options: ControlPlaneClientOptions = {}) {
    this.resolveUrl =
      options.resolveUrl ?? (() => defaultResolveUrl(options.allowEnvOverride ?? false));
    this.onError = options.onError ?? (() => {});
    this.onCleanupError = options.onError ?? (error => {
      console.error('[working-memory-client] Session cleanup failed:', messageOf(error));
    });
    this.getToken = options.getToken ?? (() => {
      let token = process.env.WM_INSTANCE_TOKEN?.trim();
      if (process.env.WM_INSTANCE_TOKEN_FILE) {
        try { token = readFileSync(process.env.WM_INSTANCE_TOKEN_FILE, 'utf8').trim(); }
        catch { throw new InstanceAuthenticationError('Cannot read the instance credential file. Request access through /identity/v1/mcp and store the issued token privately.'); }
      }
      if (token && !/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new InstanceAuthenticationError('Invalid instance credential. Request new access through /identity/v1/mcp.');
      return token || null;
    });
    this.onUnauthorized = options.onUnauthorized ?? (() => {});
  }

  async fetch(input: Parameters<typeof fetch>[0], init: RequestInit = {}): Promise<Response> {
    const mcpUrl = this.resolveUrl();
    if (!mcpUrl) throw new Error('Select a Working Memory instance first.');
    return this.fetchWithToken(mcpUrl, input, init, this.getToken(mcpUrl));
  }

  private async fetchWithToken(mcpUrl: string, input: Parameters<typeof fetch>[0], init: RequestInit, token: string | null): Promise<Response> {
    const url = input instanceof Request ? new URL(input.url) : new URL(input), origin = new URL(mcpUrl).origin;
    if (url.origin !== origin || url.username || url.password || url.hash) {
      throw new Error('Refusing to send instance credentials outside the selected instance.');
    }
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const response = await fetch(input, { ...init, headers, redirect: 'error' });
    if (response.status === 401) {
      this.authenticationError = 'Working Memory sign-in is required. Desktop: sign in to the selected instance. '
        + `Agents: request access or an owner-approved refresh at ${origin}/identity/v1/mcp, then initialize a new MCP session.`;
      this.onUnauthorized(mcpUrl, token);
      throw new InstanceAuthenticationError(this.authenticationError);
    }
    return response;
  }

  /** List documents via `wm-document-read` (list mode), optionally filtered and bounded. */
  async listDocuments(kind?: string, filter: { query?: string; limit?: number } = {}): Promise<ListDocumentsResult> {
    const client = await this.ensureConnected();
    if (!client) {
      return { available: false, documents: [], error: this.authenticationError ?? 'Control plane not running' };
    }
    try {
      const result = await this.retryStaleSession(client, connected => connected.callTool({
        name: 'wm-document-read',
        arguments: { ...(kind ? { kind } : {}), ...filter },
      }), undefined, true);
      const parsed = parseToolText(result) as { documents?: unknown } | null;
      const documents = Array.isArray(parsed?.documents)
        ? (parsed!.documents as DocumentEnvelope[])
        : [];
      return { available: true, documents };
    } catch (err) {
      this.resetConnection();
      return { available: false, documents: [], error: messageOf(err) };
    }
  }

  /** Fetch one document via `wm-document-read` (by id, or id + optional kind). */
  async getDocument(input: GetDocumentInput): Promise<GetDocumentResult> {
    const client = await this.ensureConnected();
    if (!client) {
      return { available: false, document: null, error: this.authenticationError ?? 'Control plane not running' };
    }
    try {
      const result = await this.retryStaleSession(client, connected => connected.callTool({
        name: 'wm-document-read',
        arguments: { ...input },
      }), undefined, true);
      const parsed = parseToolText(result) as { documents?: unknown } | null;
      const documents = Array.isArray(parsed?.documents)
        ? (parsed!.documents as DocumentEnvelope[])
        : [];
      const document = documents[0] ?? null;
      if (!document || !document.metadata || !document.kind) {
        return { available: true, document: null };
      }
      return { available: true, document };
    } catch (err) {
      this.resetConnection();
      return { available: false, document: null, error: messageOf(err) };
    }
  }

  /** Create a document via `wm-document-create`. Returns the created envelope. */
  async createDocument(input: CreateDocumentInput): Promise<WriteDocumentResult> {
    const client = await this.ensureConnected();
    if (!client) {
      return { available: false, document: null, error: this.authenticationError ?? 'Control plane not running' };
    }
    try {
      const args: Record<string, unknown> = { kind: input.kind };
      if (input.labels !== undefined) {
        args.labels = input.labels;
      }
      if (input.spec !== undefined) {
        args.spec = input.spec;
      }
      const result = await this.retryStaleSession(client, connected =>
        connected.callTool({ name: 'wm-document-create', arguments: args }));
      return interpretWriteResult(result);
    } catch (err) {
      this.resetConnection();
      return { available: false, document: null, error: messageOf(err) };
    }
  }

  /**
   * Update a document via `wm-document-update` (versioned compare-and-swap).
   * `spec` is a PARTIAL patch shallow-merged onto the current spec server-side.
   */
  async updateDocument(input: UpdateDocumentInput): Promise<WriteDocumentResult> {
    const client = await this.ensureConnected();
    if (!client) {
      return { available: false, document: null, error: this.authenticationError ?? 'Control plane not running' };
    }
    try {
      const args: Record<string, unknown> = {
        id: input.id,
        expectedResourceVersion: input.expectedResourceVersion,
      };
      if (input.spec !== undefined) {
        args.spec = input.spec;
      }
      if (input.id !== undefined) {
        args.id = input.id;
      }
      if (input.labels !== undefined) {
        args.labels = input.labels;
      }
      const result = await this.retryStaleSession(client, connected =>
        connected.callTool({ name: 'wm-document-update', arguments: args }));
      return interpretWriteResult(result);
    } catch (err) {
      this.resetConnection();
      return { available: false, document: null, error: messageOf(err) };
    }
  }

  /**
   * Soft-delete (or, with `restore:true`, undelete) a document via
   * `wm-document-delete`. `expectedResourceVersion` is an optional CAS guard.
   */
  async deleteDocument(input: DeleteDocumentInput): Promise<WriteDocumentResult> {
    const client = await this.ensureConnected();
    if (!client) {
      return { available: false, document: null, error: this.authenticationError ?? 'Control plane not running' };
    }
    try {
      const args: Record<string, unknown> = { id: input.id };
      if (input.restore !== undefined) {
        args.restore = input.restore;
      }
      if (input.expectedResourceVersion !== undefined) {
        args.expectedResourceVersion = input.expectedResourceVersion;
      }
      const result = await this.retryStaleSession(client, connected =>
        connected.callTool({ name: 'wm-document-delete', arguments: args }));
      return interpretWriteResult(result);
    } catch (err) {
      this.resetConnection();
      return { available: false, document: null, error: messageOf(err) };
    }
  }

  // ----- Canonical tool catalog (command-widget single-source-of-truth) -----
  //
  // The command widget's local model is driven by the SAME tool registry an
  // agent sees. These thin wrappers expose the MCP `tools/list` and generic
  // `tools/call` so the widget can derive + dispatch its catalog at runtime
  // (WM 14.2.1 "derive-local-tools-from-canonical-registry") instead of a
  // hand-written table. Persistence still flows through the control-plane only.

  /**
   * Fetch the control-plane's canonical tool catalog via MCP `tools/list`.
   * Throws a {@link ControlPlaneClientError} when the daemon is unreachable or
   * the request fails (also resetting the connection so the next call
   * reconnects), mirroring the typed domain methods.
   */
  async listTools(signal?: AbortSignal): Promise<CanonicalToolDef[]> {
    signal?.throwIfAborted();
    const client = await abortable(this.ensureConnected(), signal);
    if (!client) {
      throw new ControlPlaneClientError(this.authenticationError ?? 'Control plane not running');
    }
    let res: unknown;
    try {
      res = await abortable(this.retryStaleSession(client, connected => signal
        ? connected.listTools({}, { signal }) : connected.listTools(), signal, true), signal);
    } catch (err) {
      if (!signal?.aborted) this.resetConnection();
      throw new ControlPlaneClientError(messageOf(err));
    }
    const tools = (res as { tools?: unknown }).tools;
    if (!Array.isArray(tools)) {
      return [];
    }
    return tools
      .map((t) => {
        const tool = t as { name?: unknown; description?: unknown; inputSchema?: unknown; annotations?: unknown };
        const annotations = tool.annotations && typeof tool.annotations === 'object'
          ? tool.annotations as Record<string, unknown> : undefined;
        return {
          name: typeof tool.name === 'string' ? tool.name : '',
          description: typeof tool.description === 'string' ? tool.description : undefined,
          inputSchema:
            tool.inputSchema && typeof tool.inputSchema === 'object'
              ? (tool.inputSchema as Record<string, unknown>)
              : undefined,
          ...(annotations ? { annotations: {
            ...(typeof annotations.readOnlyHint === 'boolean' ? { readOnlyHint: annotations.readOnlyHint } : {}),
            ...(typeof annotations.destructiveHint === 'boolean' ? { destructiveHint: annotations.destructiveHint } : {}),
          } } : {}),
        };
      })
      .filter((t) => t.name.length > 0);
  }

  /**
   * Generic `tools/call` used by the command widget's generic dispatch: invoke
   * any canonical `ws-*`/`wm-*` tool by name. Never throws — a dead daemon or an
   * `isError` result comes back as `{ ok:false, error }`; a success parses the
   * tool's single text content block as JSON into `result`.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolCallOutcome> {
    signal?.throwIfAborted();
    const client = await abortable(this.ensureConnected(), signal);
    if (!client) {
      return { ok: false, error: this.authenticationError ?? 'Control plane not running' };
    }
    let result: unknown;
    try {
      const request = { name, arguments: args };
      const timeout = name === 'wm-semantic-search' ? SEMANTIC_SEARCH_INFERENCE_TIMEOUT_MS + 10_000 : undefined;
      result = await abortable(this.retryStaleSession(client, connected => signal || timeout
        ? connected.callTool(request, { ...(signal ? { signal } : {}), ...(timeout ? { timeout } : {}) }) : connected.callTool(request),
      signal, RETRYABLE_READ_TOOLS.has(name)), signal);
    } catch (err) {
      if (!signal?.aborted) this.resetConnection();
      return { ok: false, error: messageOf(err) };
    }
    if ((result as { isError?: unknown }).isError === true) {
      return { ok: false, error: errorTextOf(result) };
    }
    const parsed = parseToolText(result);
    return { ok: true, result: parsed ?? result };
  }

  // ----- Workstream domain API (`ws-*`) -------------------------------------
  //
  // Typed wrappers over the control-plane's Workstream kind API. Each parses the
  // tool's JSON text result (`result.content[0].text` → JSON.parse) into the
  // owned {@link Workstream} shape and THROWS {@link ControlPlaneClientError} on
  // a dead daemon, a dropped connection, or an `isError` tool result — so the
  // extension-host consumers get the mapped value directly (no `available`
  // wrapper) and surface failures through their existing try/catch paths.

  /**
   * Call a `ws-*` (namespaced domain) tool and return its raw result, throwing a
   * typed {@link ControlPlaneClientError} when the daemon is unreachable, the
   * transport drops (also resetting the connection so the next call reconnects),
   * or the tool result is flagged `isError`.
   */
  async topicSuggestPlacement(id: string): Promise<TopicPlacement> {
    return topicPlacementSchema.parse(parseToolText(await this.callDomainTool('wm-topic-suggest-placement', { id })));
  }

  async topicRefreshPlacementCard(id: string, expectedResourceVersion: number, choice?: PlacementCardChoice): Promise<PlacementCardRefresh> {
    try {
      const response = ControlPlaneClient.parsePlacementCardRefresh(parseToolText(await this.callDomainTool(
        'wm-topic-refresh-placement-card', placementCardRefreshInputSchema.parse({ id, expectedResourceVersion, ...choice }),
      )));
      if (choice && response.decision !== choice.decision) throw new ControlPlaneClientError('Update the backend to support explicit placement review choices.');
      return response;
    } catch (error) {
      if (error instanceof ControlPlaneClientError && /unknown tool|tool.*not found|method not found/i.test(error.message)) {
        throw new ControlPlaneClientError('Placement cards are unsupported by this backend. Update the selected backend.');
      }
      throw error;
    }
  }

  static parsePlacementCardRefresh(value: unknown): PlacementCardRefresh {
    if (!value || typeof value !== 'object' || !('result' in value) || !('message' in value)) {
      throw new ControlPlaneClientError('Malformed placement card response. Update the selected backend.');
    }
    const result = topicPlacementSchema.parse(value.result);
    const message = value.message === null ? null : ControlPlaneClient.parseAgentMessageEnvelope(value.message);
    return {
      result,
      message: message && message.deleted_at !== undefined && message.deleted_at !== null ? null : message,
      ...('decision' in value && (value.decision === 'publish' || value.decision === 'accept') ? { decision: value.decision } : {}),
    };
  }

  async topicApplyPlacement(input: TopicPlacementApply): Promise<DocumentEnvelope> {
    const parsed = parseToolText(await this.callDomainTool('wm-topic-apply-placement', topicPlacementApplySchema.parse(input)));
    const document = parsed as DocumentEnvelope | null;
    if (!document || document.kind !== 'Topic' || document.metadata?.id !== input.id
      || !Number.isInteger(document.metadata.resourceVersion) || !document.spec) {
      throw new ControlPlaneClientError('Malformed topic placement response');
    }
    return document;
  }

  private async callDomainTool(
    name: string,
    args: Record<string, unknown> | ((client: Client) => Record<string, unknown>),
    signal?: AbortSignal,
  ): Promise<unknown> {
    signal?.throwIfAborted();
    const client = await abortable(this.ensureConnected(), signal);
    if (!client) {
      throw new ControlPlaneClientError(this.authenticationError ?? 'Control plane not running');
    }
    let result: unknown;
    try {
      const call = (connected: Client) => {
        const request = { name, arguments: typeof args === 'function' ? args(connected) : args };
        return signal ? connected.callTool(request, { signal }) : connected.callTool(request);
      };
      result = await abortable(this.retryStaleSession(client, call, signal, RETRYABLE_READ_TOOLS.has(name)), signal);
    } catch (err) {
      if (!signal?.aborted) this.resetConnection();
      throw new ControlPlaneClientError(messageOf(err));
    }
    if ((result as { isError?: unknown }).isError === true) {
      throw new ControlPlaneClientError(errorTextOf(result));
    }
    return result;
  }

  private async retryStaleSession<T>(
    client: Client,
    call: (connected: Client) => Promise<T>,
    signal?: AbortSignal,
    readOnly = false,
  ): Promise<T> {
    try { return await call(client); }
    catch (error) {
      signal?.throwIfAborted();
      // Writes are safe to retry only when this request was explicitly rejected before dispatch.
      const stale = readOnly && this.staleConnections.has(client)
        || error instanceof SdkHttpError && staleSessionRejected(error);
      if (!stale || this.disposed) throw error;
      this.staleConnections.add(client);
      // Another concurrent call may already have replaced this expired connection.
      if (this.client === client) this.resetConnection();
      const connected = await abortable(this.ensureConnected(), signal);
      if (!connected) throw error;
      return call(connected);
    }
  }

  /** Parse a `ws-*` success result into the owned {@link Workstream} shape. */
  private parseWorkstream(result: unknown): Workstream {
    const parsed = parseToolText(result) as Workstream | null;
    if (!parsed || typeof parsed.id !== 'string') {
      throw new ControlPlaneClientError('Malformed control-plane workstream response');
    }
    return parsed;
  }

  /**
   * Read workstreams via `ws-workstream-read`. A by-id read yields a 0-or-1
   * element array; list mode (no id) returns all live workstreams, optionally
   * filtered by `query` / capped by `limit`.
   */
  async wsRead(input: WsReadInput = {}): Promise<Workstream[]> {
    const args: Record<string, unknown> = {};
    if (input.id !== undefined) {
      args.id = input.id;
    }
    if (input.query !== undefined) {
      args.query = input.query;
    }
    if (input.limit !== undefined) {
      args.limit = input.limit;
    }
    const result = await this.callDomainTool('ws-workstream-read', args);
    const parsed = parseToolText(result) as { workstreams?: unknown } | null;
    const list = Array.isArray(parsed?.workstreams) ? parsed!.workstreams : [];
    return list as Workstream[];
  }

  async searchDocuments(input: DocumentSearchInput): Promise<DocumentSearchResult> {
    const result = parseToolText(await this.callDomainTool('wm-document-search', { ...input }));
    if (!isDocumentSearchResult(result)) throw new ControlPlaneClientError('Malformed control-plane search response');
    return result;
  }

  /** Create a workstream via `ws-workstream-create`. Returns the created workstream. */
  async wsCreate(input: WsCreateInput): Promise<Workstream> {
    const args: Record<string, unknown> = { title: input.title };
    if (input.pinned !== undefined) args.pinned = input.pinned;
    if (input.includeClosedTopics !== undefined) args.includeClosedTopics = input.includeClosedTopics;
    if (input.status !== undefined) {
      args.status = input.status;
    }
    if (input.closure !== undefined) {
      args.closure = input.closure;
    }
    return this.parseWorkstream(await this.callDomainTool('ws-workstream-create', args));
  }

  /**
   * Update a workstream via `ws-workstream-update` (identified by `id`; only the
   * changed fields are sent). The control-plane reads the current doc for its CAS guard.
   */
  async wsUpdate(input: WsUpdateInput): Promise<Workstream> {
    const args: Record<string, unknown> = { id: input.id };
    if (input.pinned !== undefined) args.pinned = input.pinned;
    if (input.includeClosedTopics !== undefined) args.includeClosedTopics = input.includeClosedTopics;
    if (input.title !== undefined) {
      args.title = input.title;
    }
    if (input.status !== undefined) {
      args.status = input.status;
    }
    if (input.closure !== undefined) {
      args.closure = input.closure;
    }
    if (input.position !== undefined) {
      args.position = input.position;
    }
    return this.parseWorkstream(await this.callDomainTool('ws-workstream-update', args));
  }

  async wsReorder(input: WsReorderInput): Promise<Workstream[]> {
    const result = await this.callDomainTool('ws-workstream-reorder', { updates: input.updates });
    const parsed = parseToolText(result);
    if (!Array.isArray(parsed)) {
      throw new ControlPlaneClientError('Malformed control-plane workstream reorder response');
    }
    return parsed as Workstream[];
  }

  /**
   * Soft-delete (or, with `restore: true`, undelete) a workstream via
   * `ws-workstream-delete` (identified by `id`). Returns `{ ok, id }`.
   */
  async wsDelete(input: WsDeleteInput): Promise<{ ok: boolean; id: string }> {
    const args: Record<string, unknown> = { id: input.id };
    if (input.restore !== undefined) {
      args.restore = input.restore;
    }
    const result = await this.callDomainTool('ws-workstream-delete', args);
    const parsed = parseToolText(result) as { ok?: unknown; id?: unknown } | null;
    return {
      ok: parsed?.ok === true,
      id: typeof parsed?.id === 'string' ? parsed.id : input.id,
    };
  }

  // ----- ContainerClaim domain API -----------------------------------------

  private parseContainerClaim(result: unknown): ContainerClaim {
    const parsed = parseToolText(result) as ContainerClaim | null;
    if (!parsed || typeof parsed.id !== 'string' || typeof parsed.id !== 'string') {
      throw new ControlPlaneClientError('Malformed control-plane container claim response');
    }
    return parsed;
  }

  async containerClaimRead(input: ContainerClaimReadInput = {}, signal?: AbortSignal): Promise<ContainerClaim[]> {
    const result = await this.callDomainTool('ws-containerclaim-read', { ...input }, signal);
    const parsed = parseToolText(result) as { claims?: unknown } | null;
    return (Array.isArray(parsed?.claims) ? parsed.claims : []) as ContainerClaim[];
  }

  async containerClaimCreate(input: ContainerClaimCreateInput): Promise<ContainerClaim> {
    return this.parseContainerClaim(
      await this.callDomainTool('ws-containerclaim-create', { ...input }),
    );
  }

  async containerClaimUpdate(input: ContainerClaimUpdateInput): Promise<ContainerClaim> {
    return this.parseContainerClaim(
      await this.callDomainTool('ws-containerclaim-update', { ...input }),
    );
  }

  // ----- Topic domain API (`ws-topic-*`) ------------------------------------
  //
  // Typed wrappers over the control-plane's Topic kind API (WM 13.0
  // "topic-consumer-repoint"), mirroring the ws-workstream-* methods above: each
  // parses the tool's JSON text result into the owned {@link Topic} shape and
  // THROWS {@link ControlPlaneClientError} on a dead daemon, a dropped
  // connection, or an `isError` tool result. Workstream membership + parents are
  // flat id arrays on the returned Topic; attach/detach edit membership.

  /** Parse a `ws-topic-*` success result into the owned {@link Topic} shape. */
  private parseTopic(result: unknown): Topic {
    const parsed = parseToolText(result) as Topic | null;
    if (!parsed || typeof parsed.id !== 'string') {
      throw new ControlPlaneClientError('Malformed control-plane topic response');
    }
    // Defensive defaults for the flat id-array spec refs (an older/partial
    // serialization may omit them).
    if (!Array.isArray(parsed.workstreams)) {
      parsed.workstreams = [];
    }
    if (!Array.isArray(parsed.focusedWorkstreams)) {
      parsed.focusedWorkstreams = [];
    }
    return parsed;
  }

  /**
   * Read topics via `ws-topic-read`. A by-id read yields a 0-or-1 element
   * array; list mode (no id) returns all live topics, optionally filtered
   * by `query` (substring), `workstream` (membership), and capped by `limit`.
   */
  async topicRead(input: TopicMetadataReadInput): Promise<TopicMetadata[]>;
  async topicRead(input?: TopicReadInput): Promise<Topic[]>;
  async topicRead(input: TopicReadInput | TopicMetadataReadInput = {}): Promise<Topic[] | TopicMetadata[]> {
    const metadataOnly = 'metadataOnly' in input && input.metadataOnly;
    const args: Record<string, unknown> = {};
    if (input.id !== undefined) {
      args.id = input.id;
    }
    if (input.query !== undefined) {
      args.query = input.query;
    }
    if (input.workstream !== undefined) {
      args.workstream = input.workstream;
    }
    if (input.limit !== undefined) {
      args.limit = input.limit;
    }
    const result = await this.callDomainTool('ws-topic-read', metadataOnly ? connected => {
      const capability = connected.getServerCapabilities()?.experimental?.['working-memory/topic-metadata'];
      return capability && 'version' in capability && capability.version === 1 ? { ...args, metadataOnly: true } : args;
    } : args);
    const parsed = parseToolText(result) as { topics?: unknown } | null;
    const list = Array.isArray(parsed?.topics) ? parsed!.topics : [];
    if (metadataOnly) return (list as Topic[]).map(({ body: _body, ...metadata }) => metadata);
    return list as Topic[];
  }

  /** Create a topic via `ws-topic-create`. Returns the created topic. */
  async topicCreate(input: TopicCreateInput): Promise<Topic> {
    const args: Record<string, unknown> = { title: input.title };
    if (input.body !== undefined) {
      args.body = input.body;
    }
    if (input.status !== undefined) {
      args.status = input.status;
    }
    if (input.topicType !== undefined) {
      args.topicType = input.topicType;
    }
    if (input.parents !== undefined) {
      args.parents = input.parents;
    }
    if (input.workstreams !== undefined) {
      args.workstreams = input.workstreams;
    }
    if (input.focusedWorkstreams !== undefined) {
      args.focusedWorkstreams = input.focusedWorkstreams;
    }
    return this.parseTopic(await this.callDomainTool('ws-topic-create', args));
  }

  /**
   * Update a topic via `ws-topic-update` (identified by `id`; only the changed
   * fields are sent). The control-plane reads the current doc for its CAS guard.
   * Note `parents` / `workstreams` are REPLACEMENT arrays when provided.
   */
  async topicUpdate(input: TopicUpdateInput): Promise<Topic> {
    const args: Record<string, unknown> = { id: input.id };
    if (input.title !== undefined) {
      args.title = input.title;
    }
    if (input.body !== undefined) {
      args.body = input.body;
    }
    if (input.status !== undefined) {
      args.status = input.status;
    }
    if (input.topicType !== undefined) {
      args.topicType = input.topicType;
    }
    if (input.parents !== undefined) {
      args.parents = input.parents;
    }
    if (input.workstreams !== undefined) {
      args.workstreams = input.workstreams;
    }
    if (input.focusedWorkstreams !== undefined) {
      args.focusedWorkstreams = input.focusedWorkstreams;
    }
    return this.parseTopic(await this.callDomainTool('ws-topic-update', args));
  }

  /** Atomically copy or move a topic and its descendant closure between workstreams. */
  async topicTransfer(input: TopicTransferInput): Promise<Topic[]> {
    const result = await this.callDomainTool('ws-topic-transfer', {
      id: input.id,
      ...(input.sourceWorkstream ? { sourceWorkstream: input.sourceWorkstream } : {}),
      targetWorkstream: input.targetWorkstream,
      move: input.move ?? false,
    });
    const parsed = parseToolText(result);
    if (!Array.isArray(parsed)) {
      throw new ControlPlaneClientError('Malformed control-plane topic transfer response');
    }
    return parsed as Topic[];
  }

  /** Atomically close a topic and its eligible descendant closure. */
  async topicCloseTree(input: TopicCloseTreeInput): Promise<TopicCloseTreeResult> {
    const parsed = parseToolText(await this.callDomainTool('ws-topic-close-tree', {
      id: input.id,
      includeSharedDescendants: input.includeSharedDescendants ?? false,
      dryRun: input.dryRun ?? false,
    })) as TopicCloseTreeResult | null;
    if (!parsed || typeof parsed.matchedCount !== 'number' || !Array.isArray(parsed.matchedIds)) {
      throw new ControlPlaneClientError('Malformed control-plane topic close-tree response');
    }
    return parsed;
  }

  /**
   * Soft-delete (or, with `restore: true`, undelete) a topic via
   * `ws-topic-delete` (identified by `id`). Returns `{ ok, id }`.
   */
  async topicDelete(input: TopicDeleteInput): Promise<{ ok: boolean; id: string }> {
    const args: Record<string, unknown> = { id: input.id };
    if (input.restore !== undefined) {
      args.restore = input.restore;
    }
    const result = await this.callDomainTool('ws-topic-delete', args);
    const parsed = parseToolText(result) as { ok?: unknown; id?: unknown } | null;
    return {
      ok: parsed?.ok === true,
      id: typeof parsed?.id === 'string' ? parsed.id : input.id,
    };
  }

  // ----- TopicType domain API (`ws-topictype-*`) ----------------------------
  //
  // Typed wrappers over the control-plane's TopicType kind API, mirroring the
  // ws-topic-* methods: each parses the tool's JSON text result into the owned
  // {@link TopicType} shape and THROWS {@link ControlPlaneClientError} on a dead
  // daemon, a dropped connection, or an `isError` tool result. Used to render +
  // SAVE `working-memory:/topic-type/<id>.md` docs control-plane-only.

  /**
   * Read topic types via `ws-topictype-read`. A by-id read yields a
   * 0-or-1 element array; list mode (no id) returns all live topic types.
   */
  async topicTypeRead(input: TopicTypeReadInput = {}): Promise<TopicType[]> {
    const args: Record<string, unknown> = {};
    if (input.id !== undefined) {
      args.id = input.id;
    }
    if (input.query !== undefined) {
      args.query = input.query;
    }
    if (input.limit !== undefined) {
      args.limit = input.limit;
    }
    const result = await this.callDomainTool('ws-topictype-read', args);
    const parsed = parseToolText(result) as { topicTypes?: unknown } | null;
    const list = Array.isArray(parsed?.topicTypes) ? parsed!.topicTypes : [];
    return list as TopicType[];
  }

  /** Create a topic type via `ws-topictype-create`. Returns the created type. */
  async topicTypeCreate(input: TopicTypeCreateInput): Promise<TopicType> {
    const args: Record<string, unknown> = {
      label: input.label,
      icon: input.icon,
      description: input.description,
    };
    if (input.body_template !== undefined) {
      args.body_template = input.body_template;
    }
    return this.parseTopicType(
      await this.callDomainTool('ws-topictype-create', args),
    );
  }

  /**
   * Update a topic type via `ws-topictype-update` (identified by `id`; only
   * the changed fields are sent). The control-plane reads the current doc for
   * its CAS guard. Returns the updated topic type.
   */
  async topicTypeUpdate(input: TopicTypeUpdateInput): Promise<TopicType> {
    const args: Record<string, unknown> = { id: input.id };
    if (input.label !== undefined) {
      args.label = input.label;
    }
    if (input.icon !== undefined) {
      args.icon = input.icon;
    }
    if (input.description !== undefined) {
      args.description = input.description;
    }
    if (input.body_template !== undefined) {
      args.body_template = input.body_template;
    }
    return this.parseTopicType(
      await this.callDomainTool('ws-topictype-update', args),
    );
  }

  /** Parse a `ws-topictype-*` success result into the owned {@link TopicType} shape. */
  private parseTopicType(result: unknown): TopicType {
    const parsed = parseToolText(result) as TopicType | null;
    if (!parsed || typeof parsed.id !== 'string') {
      throw new ControlPlaneClientError(
        'Malformed control-plane topic type response',
      );
    }
    return parsed;
  }

  // ----- Config domain API (`ws-config-*`) ----------------------------------
  //
  // Typed wrappers over the control-plane's Config kind API, mirroring the
  // ws-topictype-* methods: each parses the tool's JSON text result into the
  // owned {@link Config} shape and THROWS {@link ControlPlaneClientError} on a
  // dead daemon, a dropped connection, or an `isError` tool result.

  /**
   * Read configs via `ws-config-read`. A by-id read yields a 0-or-1 element
   * array; list mode (no id) returns all live configs.
   */
  async configRead(input: ConfigReadInput = {}): Promise<Config[]> {
    const args: Record<string, unknown> = {};
    if (input.id !== undefined) {
      args.id = input.id;
    }
    if (input.query !== undefined) {
      args.query = input.query;
    }
    if (input.limit !== undefined) {
      args.limit = input.limit;
    }
    const result = await this.callDomainTool('ws-config-read', args);
    const parsed = parseToolText(result) as { configs?: unknown } | null;
    const list = Array.isArray(parsed?.configs) ? parsed!.configs : [];
    return list as Config[];
  }

  /** Create a config via `ws-config-create`. Returns the created config. */
  async configCreate(input: ConfigCreateInput): Promise<Config> {
    const args: Record<string, unknown> = { data: input.data };
    if (input.name !== undefined) {
      args.name = input.name;
    }
    if (input.status !== undefined) {
      args.status = input.status;
    }
    return this.parseConfig(await this.callDomainTool('ws-config-create', args));
  }

  /**
   * Update a config via `ws-config-update` (identified by `id`; `data` is
   * merged onto the existing map, `name`/`status` replace when provided). The
   * control-plane reads the current doc for its CAS guard. Returns the updated
   * config.
   */
  async configUpdate(input: ConfigUpdateInput): Promise<Config> {
    const args: Record<string, unknown> = { id: input.id };
    if (input.name !== undefined) {
      args.name = input.name;
    }
    if (input.data !== undefined) {
      args.data = input.data;
    }
    if (input.status !== undefined) {
      args.status = input.status;
    }
    return this.parseConfig(await this.callDomainTool('ws-config-update', args));
  }

  /**
   * Soft-delete (or, with `restore: true`, undelete) a config via
   * `ws-config-delete` (identified by `id`). Returns `{ ok, id }`.
   */
  async configDelete(input: ConfigDeleteInput): Promise<{ ok: boolean; id: string }> {
    const args: Record<string, unknown> = { id: input.id };
    if (input.restore !== undefined) {
      args.restore = input.restore;
    }
    const result = await this.callDomainTool('ws-config-delete', args);
    const parsed = parseToolText(result) as { ok?: unknown; id?: unknown } | null;
    return {
      ok: parsed?.ok === true,
      id: typeof parsed?.id === 'string' ? parsed.id : input.id,
    };
  }

  /** Parse a `ws-config-*` success result into the owned {@link Config} shape. */
  private parseConfig(result: unknown): Config {
    const parsed = parseToolText(result) as Config | null;
    if (!parsed || typeof parsed.id !== 'string') {
      throw new ControlPlaneClientError('Malformed control-plane config response');
    }
    return parsed;
  }

  /**
   * Attach a workstream to a topic's membership (idempotent). Topic↔workstream
   * membership is edited via `ws-topic-update` over the topic's
   * `spec.workstreams` array, so this is a read-modify-write: read the current
   * topic, add the workstream if absent, then update. Returns the updated topic.
   */
  async topicAttachWorkstream(input: TopicAttachWorkstreamInput): Promise<Topic> {
    const [topic] = await this.topicRead({ id: input.id });
    if (!topic) {
      throw new ControlPlaneClientError(`Unknown topic id: ${input.id}`);
    }
    const next = topic.workstreams.includes(input.workstream)
      ? topic.workstreams
      : [...topic.workstreams, input.workstream];
    return this.topicUpdate({ id: input.id, workstreams: next });
  }

  /**
   * Detach a workstream from a topic's membership (idempotent). Topic↔workstream
   * membership is edited via `ws-topic-update` over the topic's
   * `spec.workstreams` array, so this is a read-modify-write: read the current
   * topic, drop the workstream, then update. Filtering an absent value is a
   * no-op. Returns the updated topic.
   */
  async topicDetachWorkstream(input: TopicDetachWorkstreamInput): Promise<Topic> {
    const [topic] = await this.topicRead({ id: input.id });
    if (!topic) {
      throw new ControlPlaneClientError(`Unknown topic id: ${input.id}`);
    }
    const next = topic.workstreams.filter((w) => w !== input.workstream);
    return this.topicUpdate({ id: input.id, workstreams: next });
  }

  /**
   * Pin (focus) a topic in a workstream (idempotent). A focused topic must be a
   * member, so this read-modify-write ensures `workstream` is present in BOTH
   * the topic's `workstreams` membership (added if absent) AND its
   * `focusedWorkstreams` subset (added if absent), then updates both arrays.
   * Returns the updated topic.
   */
  async topicSetFocus(input: TopicSetFocusInput): Promise<Topic> {
    const [topic] = await this.topicRead({ id: input.id });
    if (!topic) {
      throw new ControlPlaneClientError(`Unknown topic id: ${input.id}`);
    }
    const workstreams = topic.workstreams.includes(input.workstream)
      ? topic.workstreams
      : [...topic.workstreams, input.workstream];
    const focusedWorkstreams = topic.focusedWorkstreams.includes(input.workstream)
      ? topic.focusedWorkstreams
      : [...topic.focusedWorkstreams, input.workstream];
    return this.topicUpdate({ id: input.id, workstreams, focusedWorkstreams });
  }

  /**
   * Unpin (clear focus for) a topic in a workstream (idempotent). Removes
   * `workstream` from the topic's `focusedWorkstreams` subset ONLY — membership
   * in `workstreams` is intentionally KEPT (unfocusing ≠ detaching). Clearing an
   * absent value is a no-op. Returns the updated topic.
   */
  async topicClearFocus(input: TopicClearFocusInput): Promise<Topic> {
    const [topic] = await this.topicRead({ id: input.id });
    if (!topic) {
      throw new ControlPlaneClientError(`Unknown topic id: ${input.id}`);
    }
    const focusedWorkstreams = topic.focusedWorkstreams.filter(
      (w) => w !== input.workstream,
    );
    return this.topicUpdate({ id: input.id, focusedWorkstreams });
  }

  private parseAgentEnvelope(value: unknown): RegisteredAgent {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new ControlPlaneClientError('Malformed control-plane Agent response');
    }
    const envelope = value as Partial<DocumentEnvelope>;
    if (envelope.kind !== 'Agent' || !envelope.metadata || !envelope.spec
      || typeof envelope.metadata.id !== 'string' || !envelope.metadata.id
      || !Number.isSafeInteger(envelope.metadata.resourceVersion) || envelope.metadata.resourceVersion < 1
      || typeof envelope.spec.name !== 'string' || !envelope.spec.name.trim()
      || typeof envelope.spec.description !== 'string') {
      throw new ControlPlaneClientError('Malformed control-plane Agent response');
    }
    return { id: envelope.metadata.id, name: envelope.spec.name, description: envelope.spec.description,
      resourceVersion: envelope.metadata.resourceVersion };
  }

  async agentRead(input: { id?: string; name?: string; includeDeleted?: boolean } = {}): Promise<RegisteredAgent[]> {
    const parsed = parseToolText(await this.callDomainTool('ws-agent-read', { ...input })) as
      { count?: unknown; agents?: unknown } | null;
    if (!parsed || !Array.isArray(parsed.agents) || parsed.count !== parsed.agents.length) {
      throw new ControlPlaneClientError('Malformed control-plane Agent list response');
    }
    return parsed.agents.map((agent) => this.parseAgentEnvelope(agent));
  }

  async agentCreate(input: { name: string; description?: string }): Promise<RegisteredAgent> {
    return this.parseAgentEnvelope(parseToolText(await this.callDomainTool('ws-agent-create', { ...input })));
  }

  async agentUpdate(input: { id: string; expectedResourceVersion: number; name?: string; description?: string }): Promise<RegisteredAgent> {
    const { id, expectedResourceVersion, ...spec } = input;
    return this.parseAgentEnvelope(parseToolText(await this.callDomainTool('ws-agent-update', { id, expectedResourceVersion, spec })));
  }

  async agentDelete(input: { id: string; expectedResourceVersion?: number; restore?: boolean }): Promise<RegisteredAgent> {
    return this.parseAgentEnvelope(parseToolText(await this.callDomainTool('ws-agent-delete', { ...input })));
  }

  private parseAgentMessageEnvelope(value: unknown): AgentMessage {
    return ControlPlaneClient.parseAgentMessageEnvelope(value);
  }

  static parseAgentMessageEnvelope(value: unknown): AgentMessage {
    const fail = (): never => { throw new ControlPlaneClientError('Malformed control-plane AgentMessage response'); };
    const object = (candidate: unknown): candidate is Record<string, unknown> =>
      candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate);
    if (!object(value) || value.kind !== 'AgentMessage' || !object(value.metadata) || !object(value.spec)) return fail();
    const metadata = value.metadata;
    const spec = value.spec;
    if (spec.status === 'acknowledged') {
      throw new ControlPlaneClientError('Acknowledgement is retired. Update the selected backend to migrate messages to open/closed.');
    }
    const source = object(spec.legacy_source) ? spec.legacy_source : undefined;
    const preservedLegacyBody = typeof spec.description === 'string' && spec.description.length > 0
      && source?.migration_version === 3 && object(source.row)
      && source.row.kind === 'Alert' && typeof source.row.spec === 'string';
    if (typeof metadata.id !== 'string' || !metadata.id
      || !Number.isSafeInteger(metadata.createdAt) || (metadata.createdAt as number) < 0
      || !Number.isSafeInteger(metadata.updatedAt) || (metadata.updatedAt as number) < 0
      || (metadata.deletedAt !== undefined && metadata.deletedAt !== null
        && (!Number.isSafeInteger(metadata.deletedAt) || (metadata.deletedAt as number) < 0))
      || !Number.isSafeInteger(metadata.resourceVersion) || (metadata.resourceVersion as number) < 1
      || !['title', 'description', 'recommended_action', 'created_by', 'agent_id', 'agent_name'].every((key) => typeof spec[key] === 'string')
      || !(spec.agent_id as string).trim() || !(spec.agent_name as string).trim()
      || !(spec.title as string).trim() || (!(spec.description as string).trim() && !preservedLegacyBody)
      || !['request', 'approval', 'error', 'completion', 'reminder'].includes(spec.category as string)
      || (spec.category === 'reminder'
        ? !Number.isSafeInteger(spec.due_at) || (spec.due_at as number) <= 0
          || (spec.due_at as number) > 8_640_000_000_000 || !(spec.recommended_action as string).trim()
        : spec.due_at !== undefined)
      || !['info', 'warning', 'error'].includes(spec.severity as string)
      || !['open', 'resolved'].includes(spec.status as string)
      || typeof spec.attention !== 'boolean'
      || (spec.attention && (spec.status !== 'open' || spec.category === 'completion'
        || !(spec.recommended_action as string).trim()))
      || !Array.isArray(spec.topics) || !spec.topics.every((topic) => typeof topic === 'string' && topic.length > 0)
      || !Array.isArray(spec.relations) || !spec.relations.every((relation) => object(relation)
        && typeof relation.kind === 'string' && relation.kind.length > 0
        && typeof relation.id === 'string' && relation.id.length > 0)
      || (spec.dedupe_key !== undefined && (typeof spec.dedupe_key !== 'string' || !spec.dedupe_key))
      || (spec.provenance !== undefined && (!object(spec.provenance)
        || !Object.entries(spec.provenance).every(([key, value]) =>
          ['agent', 'journal_id', 'run_id', 'session_id', 'url', 'pr', 'source'].includes(key) && typeof value === 'string')))
      || (spec.legacy_source !== undefined && !object(spec.legacy_source))) return fail();
    if (spec.decision !== undefined && (!object(spec.decision) || spec.category !== 'approval'
      || !['approved', 'rejected'].includes(spec.decision.outcome as string)
      || typeof spec.decision.decided_by !== 'string' || !spec.decision.decided_by.trim()
      || (spec.decision.reason !== undefined && typeof spec.decision.reason !== 'string')
      || !Number.isSafeInteger(spec.decision.decided_at) || (spec.decision.decided_at as number) < 0
      || Object.keys(spec.decision).some((key) => !['outcome', 'decided_by', 'reason', 'decided_at'].includes(key)))) return fail();
    const card = spec.card === undefined ? null : agentMessageCardSchema.safeParse(spec.card);
    if (card && !card.success) return fail();
    if (card?.success && card.data.type === 'placement'
      && (spec.category !== 'request' || (spec.topics as string[]).length !== 1
        || spec.dedupe_key !== `topic-placement:${(spec.topics as string[])[0]}`)) return fail();
    return {
      id: metadata.id,
      agent_id: spec.agent_id as string,
      agent_name: spec.agent_name as string,

      title: spec.title as string,
      description: spec.description as string,
      recommended_action: spec.recommended_action as string,
      category: spec.category as AgentMessageCategory,
      ...(card?.success ? { card: card.data } : {}),
      ...(typeof spec.due_at === 'number' ? { due_at: spec.due_at } : {}),
      severity: spec.severity as AgentMessageSeverity,
      status: spec.status as AgentMessageStatus,
      attention: spec.attention,
      topics: [...spec.topics] as string[],
      relations: spec.relations.map((relation) => ({ kind: relation.kind, id: relation.id })) as AgentMessageRelation[],
      ...(spec.provenance !== undefined ? { provenance: { ...spec.provenance as AgentMessageProvenance } } : {}),
      ...(spec.decision !== undefined ? { decision: { ...spec.decision as unknown as AgentMessageDecision } } : {}),
      ...(spec.legacy_source !== undefined ? { legacy_source: { ...spec.legacy_source as Record<string, unknown> } } : {}),
      dedupe_key: spec.dedupe_key === undefined ? null : spec.dedupe_key as string,
      created_by: spec.created_by as string,
      created_at: metadata.createdAt as number,
      updated_at: metadata.updatedAt as number,
      ...(metadata.deletedAt !== undefined ? { deleted_at: metadata.deletedAt as number | null } : {}),
      resourceVersion: metadata.resourceVersion as number,
    };
  }

  async agentMessageRead(input: AgentMessageReadInput = {}): Promise<AgentMessage[]> {
    const parsed = parseToolText(await this.callDomainTool('ws-agent-message-read', { ...input })) as
      { count?: unknown; messages?: unknown } | null;
    if (!parsed || !Array.isArray(parsed.messages) || !Number.isInteger(parsed.count)
      || parsed.count !== parsed.messages.length) {
      throw new ControlPlaneClientError('Malformed control-plane AgentMessage list response');
    }
    return parsed.messages.map((message) => this.parseAgentMessageEnvelope(message));
  }

  /** Snapshot-aware paging; callers must restart at offset zero after a conflict. */
  async agentMessageReadPage(input: AgentMessageReadInput = {}): Promise<AgentMessagePage> {
    const parsed = parseToolText(await this.callDomainTool('ws-agent-message-read', { ...input })) as
      Partial<AgentMessagePage> | null;
    if (!parsed || !Array.isArray(parsed.messages) || !Number.isInteger(parsed.count)
      || parsed.count !== parsed.messages.length || !Number.isInteger(parsed.totalCount)
      || parsed.totalCount! < parsed.count! || !Number.isInteger(parsed.snapshotVersion)
      || parsed.snapshotVersion! < 0 || (parsed.nextOffset !== null
        && (!Number.isInteger(parsed.nextOffset) || parsed.nextOffset! < 1 || parsed.nextOffset! >= parsed.totalCount!))) {
      throw new ControlPlaneClientError('Malformed control-plane AgentMessage page response');
    }
    return {
      count: parsed.count!,
      messages: parsed.messages.map((message) => this.parseAgentMessageEnvelope(message)),
      totalCount: parsed.totalCount!,
      nextOffset: parsed.nextOffset!,
      snapshotVersion: parsed.snapshotVersion!,
    };
  }

  async agentMessageCreate(input: AgentMessageCreateInput): Promise<AgentMessage> {
    return this.parseAgentMessageEnvelope(parseToolText(await this.callDomainTool('ws-agent-message-create', { ...input })));
  }

  async agentMessageUpdate(input: AgentMessageUpdateInput): Promise<AgentMessage> {
    const { id, expectedResourceVersion, ...spec } = input;
    const version = expectedResourceVersion ?? (await this.agentMessageRead({ id }))[0]?.resourceVersion;
    if (version === undefined) throw new ControlPlaneClientError(`Unknown AgentMessage: ${id}`);
    return this.parseAgentMessageEnvelope(parseToolText(await this.callDomainTool('ws-agent-message-update', {
      id, expectedResourceVersion: version, spec,
    })));
  }

  async agentMessageDelete(input: AgentMessageDeleteInput): Promise<AgentMessage> {
    return this.parseAgentMessageEnvelope(parseToolText(await this.callDomainTool('ws-agent-message-delete', { ...input })));
  }

  async agentMessageSnooze(input: AgentMessageSnoozeInput): Promise<AgentMessage> {
    const version = input.expectedResourceVersion ?? (await this.agentMessageRead({ id: input.id }))[0]?.resourceVersion;
    if (version === undefined) throw new ControlPlaneClientError(`Unknown AgentMessage: ${input.id}`);
    return this.parseAgentMessageEnvelope(parseToolText(await this.callDomainTool('ws-agent-message-snooze', {
      id: input.id, due_at: input.due_at, expectedResourceVersion: version,
    })));
  }

  async agentMessageRestore(input: AgentMessageDeleteInput): Promise<AgentMessage> {
    return this.parseAgentMessageEnvelope(parseToolText(await this.callDomainTool('ws-agent-message-restore', { ...input })));
  }

  // ----- Deprecated Alert compatibility API --------------------------------
  //
  // Read-only wrapper over the control-plane's Alert kind read tool (WM 13.0
  // panel-alert-bubbles): the panel aggregates open-alert counts for its
  // control-plane cards/topics from THIS list rather than the journal
  // `AlertsStore`, so alerts authored through the control-plane (`ws-alert-*`)
  // actually surface on the bubbles. Parses the uniform `{ count, alerts }`
  // result into the owned {@link Alert} shape and THROWS
  // {@link ControlPlaneClientError} on a dead daemon / dropped connection /
  // `isError` result, mirroring {@link topicRead}.

  /**
   * @deprecated External compatibility only. Use agentMessageRead.
   * Read alerts via `ws-alert-read`. A by-id read yields a 0-or-1 element array;
   * list mode (no id) returns all live alerts, optionally filtered by `query`
   * (substring) and capped by `limit`.
   */
  async alertRead(input: AlertReadInput = {}): Promise<Alert[]> {
    const args: Record<string, unknown> = {};
    if (input.id !== undefined) {
      args.id = input.id;
    }
    if (input.query !== undefined) {
      args.query = input.query;
    }
    if (input.limit !== undefined) {
      args.limit = input.limit;
    }
    const result = await this.callDomainTool('ws-alert-read', args);
    const parsed = parseToolText(result) as { alerts?: unknown } | null;
    const list = Array.isArray(parsed?.alerts) ? parsed!.alerts : [];
    return list as Alert[];
  }

  /**
   * Parse a `ws-alert-*` success result — a single mapped alert object (the
   * control-plane `Alert` POCO) — into the owned {@link Alert} shape, applying
   * the same defensive field defaults as the control-plane's projection so the
   * returned value is always well-formed. THROWS when the result is malformed.
   */
  private parseAlert(result: unknown): Alert {
    const parsed = parseToolText(result) as Partial<Alert> | null;
    if (!parsed || typeof parsed.id !== 'string') {
      throw new ControlPlaneClientError('Malformed control-plane alert response');
    }
    const status =
      parsed.status === 'alert' ||
      parsed.status === 'informational' ||
      parsed.status === 'closed'
        ? parsed.status
        : 'alert';
    return {
      id: parsed.id,

      title: typeof parsed.title === 'string' ? parsed.title : '',
      description: typeof parsed.description === 'string' ? parsed.description : '',
      recommended_action:
        typeof parsed.recommended_action === 'string' ? parsed.recommended_action : '',
      status,
      dedupe_key: typeof parsed.dedupe_key === 'string' ? parsed.dedupe_key : null,
      created_by: typeof parsed.created_by === 'string' ? parsed.created_by : 'system',
      topics: Array.isArray(parsed.topics)
        ? parsed.topics.filter((t): t is string => typeof t === 'string')
        : [],
      created_at: typeof parsed.created_at === 'number' ? parsed.created_at : 0,
      updated_at: typeof parsed.updated_at === 'number' ? parsed.updated_at : 0,
      resourceVersion:
        typeof parsed.resourceVersion === 'number' ? parsed.resourceVersion : 0,
    };
  }

  /**
   * @deprecated External compatibility only. Use agentMessageUpdate.
   * Update an alert via `ws-alert-update` (identified by `id`; only the provided
   * fields are sent). The control-plane reads the current doc for its CAS guard,
   * merges + re-validates the patch, then writes. Returns the updated alert.
   */
  async alertUpdate(input: AlertUpdateInput): Promise<Alert> {
    const args: Record<string, unknown> = { id: input.id };
    if (input.status !== undefined) {
      args.status = input.status;
    }
    if (input.title !== undefined) {
      args.title = input.title;
    }
    if (input.description !== undefined) {
      args.description = input.description;
    }
    if (input.recommended_action !== undefined) {
      args.recommended_action = input.recommended_action;
    }
    if (input.dedupe_key !== undefined) {
      args.dedupe_key = input.dedupe_key;
    }
    if (input.created_by !== undefined) {
      args.created_by = input.created_by;
    }
    if (input.topics !== undefined) {
      args.topics = input.topics;
    }
    return this.parseAlert(await this.callDomainTool('ws-alert-update', args));
  }

  /**
   * @deprecated External compatibility only. Use agentMessageCreate.
   * Create an alert via `ws-alert-create` (WM 14.2.1 "poc-command-widget" — the
   * right-rail agentic loop needs to raise alerts, and the read-only alert
   * wrapper predates that). Only `description` is required; the rest default
   * server-side. Returns the created alert (its `id` is the update/delete handle).
   */
  async alertCreate(input: AlertCreateInput): Promise<Alert> {
    const args: Record<string, unknown> = { description: input.description };
    if (input.title !== undefined) {
      args.title = input.title;
    }
    if (input.recommended_action !== undefined) {
      args.recommended_action = input.recommended_action;
    }
    if (input.status !== undefined) {
      args.status = input.status;
    }
    if (input.dedupe_key !== undefined) {
      args.dedupe_key = input.dedupe_key;
    }
    if (input.created_by !== undefined) {
      args.created_by = input.created_by;
    }
    if (input.topics !== undefined) {
      args.topics = input.topics;
    }
    return this.parseAlert(await this.callDomainTool('ws-alert-create', args));
  }

  /**
   * @deprecated External compatibility only. Use agentMessageDelete or agentMessageRestore.
   * Soft-delete (or, with `restore: true`, undelete) an alert via
   * `ws-alert-delete` (identified by `id`). Returns `{ ok, id }`.
   */
  async alertDelete(input: AlertDeleteInput): Promise<{ ok: boolean; id: string }> {
    const args: Record<string, unknown> = { id: input.id };
    if (input.restore !== undefined) {
      args.restore = input.restore;
    }
    const result = await this.callDomainTool('ws-alert-delete', args);
    const parsed = parseToolText(result) as { ok?: unknown; id?: unknown } | null;
    return {
      ok: parsed?.ok === true,
      id: typeof parsed?.id === 'string' ? parsed.id : input.id,
    };
  }

  // ----- Command Journal domain API (`ws-commandjournal-*`) ----------------

  private parseCommandJournal(result: unknown): CommandJournal {
    const parsed = parseToolText(result) as CommandJournal | null;
    if (!parsed || typeof parsed.id !== 'string' || parsed.schemaVersion !== 2) {
      throw new ControlPlaneClientError('Malformed control-plane command journal response');
    }
    return parsed;
  }

  /** Read one full journal by id, or a stable newest-first page of lightweight history. */
  async commandJournalRead(input: CommandJournalDetailInput): Promise<CommandJournal | null>;
  async commandJournalRead(input?: CommandJournalHistoryInput): Promise<CommandJournalHistoryPage>;
  async commandJournalRead(
    input: CommandJournalDetailInput | CommandJournalHistoryInput = {},
  ): Promise<CommandJournal | null | CommandJournalHistoryPage> {
    const result = await this.callDomainTool('ws-commandjournal-read', { ...input });
    const parsed = parseToolText(result) as {
      journal?: unknown;
      journals?: unknown;
      nextCursor?: unknown;
    } | null;
    if ('id' in input) {
      if (parsed?.journal === null) {
        return null;
      }
      if (!parsed?.journal || typeof (parsed.journal as { id?: unknown }).id !== 'string') {
        throw new ControlPlaneClientError('Malformed control-plane command journal detail response');
      }
      return parsed.journal as CommandJournal;
    }
    if (!Array.isArray(parsed?.journals)) {
      throw new ControlPlaneClientError('Malformed control-plane command journal history response');
    }
    return {
      journals: parsed.journals as CommandJournalSummary[],
      ...(typeof parsed.nextCursor === 'string' ? { nextCursor: parsed.nextCursor } : {}),
    };
  }

  /** Create the running journal for one submitted user request. */
  async commandJournalCreate(input: CommandJournalCreateInput): Promise<CommandJournal> {
    return this.parseCommandJournal(
      await this.callDomainTool('ws-commandjournal-create', { ...input }),
    );
  }

  /** Atomically append one or more canonically sequenced events under CAS. */
  async commandJournalAppend(input: CommandJournalAppendInput): Promise<CommandJournal> {
    return this.parseCommandJournal(
      await this.callDomainTool('ws-commandjournal-append', { ...input }),
    );
  }

  /** Finalize an active journal exactly once under CAS. */
  async commandJournalFinalize(input: CommandJournalFinalizeInput): Promise<CommandJournal> {
    return this.parseCommandJournal(
      await this.callDomainTool('ws-commandjournal-finalize', { ...input }),
    );
  }

  /** Close the client + transport and release the singleton. */
  dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    this.disposed = true;
    this.lifetime.abort();
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    this.disposing = Promise.all([
      this.connecting, this.closeConnection(client, transport), ...this.closing,
    ]).then(() => {});
    return this.disposing;
  }

  /**
   * Return a connected client, establishing the session on first use. `null`
   * when the daemon is unavailable or the handshake fails.
   */
  private async ensureConnected(): Promise<Client | null> {
    if (this.disposed) {
      return null;
    }
    if (this.client) {
      return this.client;
    }
    if (this.connecting) {
      return this.connecting;
    }
    this.connecting = this.connect();
    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private async connect(): Promise<Client | null> {
    const url = this.resolveUrl();
    if (!url) {
      return null;
    }
    const client = new Client({ name: CLIENT_NAME, version: CLIENT_VERSION });
    let transport: StreamableHTTPClientTransport;
    try {
      const token = this.getToken(url);
      transport = new StreamableHTTPClientTransport(new URL(url), {
        fetch: sessionLifecycleFetch((input, init) => this.fetchWithToken(url, input, init ?? {}, token), this.lifetime.signal),
      });
    } catch (error) {
      if (error instanceof InstanceAuthenticationError) this.authenticationError = error.message;
      this.onError(error);
      return null;
    }
    // Route SDK transport/protocol errors to the injected sink. The SDK keeps a
    // standalone GET SSE stream open for notifications; when the daemon dies
    // that stream errors here (SSE disconnect / failed reconnection) rather than
    // through a callTool await. Logging keeps it observable and out of the
    // "unhandled rejection" path.
    transport.onerror = (err) => this.onError(err);
    client.onerror = (err) => this.onError(err);
    try {
      // connect() performs the MCP initialize handshake.
      this.authenticationError = null;
      await client.connect(transport);
    } catch (error) {
      if (error instanceof InstanceAuthenticationError) this.authenticationError = error.message;
      this.onError(error);
      await this.closeConnection(client, transport);
      return null;
    }
    if (this.disposed) {
      await this.closeConnection(client, transport);
      return null;
    }
    this.client = client;
    this.transport = transport;
    return client;
  }

  /** Drop the current client so the next call reconnects. */
  private resetConnection(): void {
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    void this.closeConnection(client, transport);
  }

  private closeConnection(client: Client | null, transport: StreamableHTTPClientTransport | null): Promise<void> {
    const completion = closeMcpSession(client, transport, this.onCleanupError);
    this.closing.add(completion);
    void completion.finally(() => { this.closing.delete(completion); });
    return completion;
  }
}

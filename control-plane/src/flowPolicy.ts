import { z } from 'zod';

export const WORKING_MEMORY_RUNNER_PARAMETER = 'workingMemoryFlows';
const id = z.string().uuid();
export const queueSettingsSchema = z.object({
  concurrency: z.number().int().min(1).max(16).default(1),
  minIntervalMs: z.number().int().min(0).max(3600000).default(0),
});
export type QueueSettings = z.infer<typeof queueSettingsSchema>;
export const runnerConnectionSchema = z.object({
  connectionId: id,
  parameter: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/)
    .refine(value => !['item', 'settings', 'context', '__proto__', 'constructor', 'prototype',
      'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
      'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'implements', 'import',
      'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private', 'protected', 'public',
      'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while',
      'with', 'yield'].includes(value), 'Choose a valid, non-reserved connection parameter name.'),
}).strict();
export type RunnerConnection = z.infer<typeof runnerConnectionSchema>;
export const runnerDefinitionSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(4000).default(''),
  source: z.string().min(1).max(65536),
  timeoutMs: z.number().int().min(1000).max(300000).default(30000),
  connections: z.array(runnerConnectionSchema).max(10).optional()
    .refine(value => !value || new Set(value.map(binding => binding.parameter)).size === value.length, 'Connection parameter names must be unique.'),
  ingestMode: z.enum(['direct', 'indexed']).optional(),
  documentCreation: z.literal('connection').optional(),
}).strict();
export type RunnerDefinition = z.infer<typeof runnerDefinitionSchema>;
export interface RunnerDraft { definition: RunnerDefinition; baseRevision: number }
export interface RunnerVersion {
  version: number; definition: RunnerDefinition; hash: string; image: string | null; tested?: boolean;
  buildLogs?: string; buildError?: string; testLogs?: string; testError?: string;
}
export interface Runner {
  id: string; name: string; revision: number; publishedVersion: number | null; versions: RunnerVersion[];
}
const outputFieldSchema = z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/)
  .refine(value => !['__proto__', 'constructor', 'prototype'].includes(value), 'Use a safe top-level output field.');
export const outputProjectionSchema = z.object({
  fields: z.array(z.object({ field: outputFieldSchema, optional: z.boolean().optional() }).strict()).min(1).max(50),
  reference: z.object({ kind: z.string().min(1).max(100), idField: outputFieldSchema }).strict().optional(),
}).strict().superRefine((projection, ctx) => {
  const fields = new Map(projection.fields.map(field => [field.field, field]));
  if (fields.size !== projection.fields.length) ctx.addIssue({ code: 'custom', message: 'Output fields must be unique.' });
  if (projection.reference && (!fields.has(projection.reference.idField) || fields.get(projection.reference.idField)?.optional)) {
    ctx.addIssue({ code: 'custom', message: 'The reference ID must be a required projected field.' });
  }
});
const flowStageSettingsSchema = z.record(z.string(), z.unknown()).superRefine((settings, ctx) => {
  if (!Object.hasOwn(settings, 'outputProjection')) return;
  const result = outputProjectionSchema.safeParse(settings.outputProjection);
  if (!result.success) for (const issue of result.error.issues) {
    ctx.addIssue({ code: 'custom', path: ['outputProjection', ...issue.path], message: issue.message });
  }
});
export interface FlowDocumentReference { kind: string; id: string; title?: string }
export const flowStageSchema = z.object({
  id, name: z.string().trim().min(1).max(100), runnerId: id,
  enabled: z.boolean().optional(),
  deduplicateBySourceId: z.boolean().optional(),
  ...queueSettingsSchema.shape,
  settings: flowStageSettingsSchema.default({}),
  connectionId: id.nullable().default(null),
  next: id.nullable().default(null),
  topicTypeId: id.nullable().default(null),
  ingestIntervalSeconds: z.number().int().min(0).max(86400)
    .refine(value => value === 0 || value >= 60, 'Use 0 to disable the ingest timer, or at least 60 seconds.').optional(),
  x: z.number().finite(), y: z.number().finite(),
}).strict();
export const flowDefinitionSchema = z.object({
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean().default(false),
  stages: z.array(flowStageSchema).min(1).max(30),
}).strict().superRefine((flow, ctx) => {
  const stages = new Map(flow.stages.map(stage => [stage.id, stage]));
  if (stages.size !== flow.stages.length) ctx.addIssue({ code: 'custom', message: 'Stage IDs must be unique.' });
  if (flow.stages.slice(1).some(stage => stage.ingestIntervalSeconds !== undefined)) {
    ctx.addIssue({ code: 'custom', message: 'Only the ingest stage may define an ingest timer.' });
  }
  for (const stage of flow.stages) {
    const seen = new Set<string>();
    let cursor: typeof stage | undefined = stage;
    while (cursor) {
      if (seen.has(cursor.id)) { ctx.addIssue({ code: 'custom', message: 'Cycles are not supported in this iteration.' }); break; }
      seen.add(cursor.id);
      if (cursor.next && !stages.has(cursor.next)) ctx.addIssue({ code: 'custom', message: 'Unknown next stage.' });
      cursor = cursor.next ? stages.get(cursor.next) : undefined;
    }
  }
});
export type FlowStage = z.infer<typeof flowStageSchema>;
export type FlowDefinition = z.infer<typeof flowDefinitionSchema>;
export interface Flow {
  id: string; revision: number; definition: FlowDefinition;
}
export interface FlowItem {
  id: string; flowId: string; stageId: string; state: 'queued' | 'running' | 'succeeded' | 'quarantined' | 'duplicate';
  payload: Record<string, unknown>; runId: string; version: number | null; image: string | null;
  error: string | null; logs: string; bugId: string | null; createdAt: number;
  flowRevision?: number;
  deadLetterQueue?: 'Duplicates';
  duplicateOf?: string;
  outputCount?: number; startedAt?: number; completedAt?: number;
  documentReference?: FlowDocumentReference;
}
export interface FlowSnapshot {
  flows: Flow[]; runners: Runner[]; items: FlowItem[];
  stageCounts: Array<{ flowId: string; stageId: string; state: string; count: number }>;
  topicTypes: Array<{ id: string; label: string }>;
  connections: ConnectionQueue[];
  queues: ExecutionQueueEntry[];
  flowActivity: { currentlyExecuting: number } | null;
  runnerActivity?: Array<{ id: string; currentlyExecuting: number; completed: number; errors: number }>;
  connectionActivity: Array<{ id: string; name: string; totalExecuting: number; flowExecuting: number; concurrency: number }>;
  ingestCheckpoint?: { acceptedCount: number; lastSourceId?: string; lastSortAt?: number } | null;
  gmailActivation?: {
    flowRevision: number; paused: boolean;
    stages: Array<{ id: string; runnerId: string; runnerRevision: number; publishedVersion: number | null;
      versions: Array<{ version: number; hash: string; image: string | null; hashMatchesDefinition: boolean;
        template: 'indexed-subject-list' | 'subject-list' | 'ids-only-list' | 'full-body-list' | 'read-email' | 'pass-through' | 'custom' }> }>;
  };
}
export interface FlowLease {
  item: FlowItem; token: string; stage: FlowStage; runner: RunnerVersion; deadline: number;
  connections: RunnerConnection[];
}
export interface ConnectionQueue extends QueueSettings { id: string; name: string; revision: number }
export interface ExecutionQueueEntry {
  key: string; jobId: string; state: 'queued' | 'running' | 'succeeded' | 'quarantined' | 'cancelled';
  createdAt: number; startedAt: number | null; deadline: number;
}
export interface RunnerTestLease { id: string; runner: RunnerVersion; connections: RunnerConnection[] }
export const ingestIndexSettingsSchema = z.object({
  query: z.string().min(1).max(4000).default('in:inbox'),
  lookbackDays: z.number().int().min(1).max(365).default(14),
  batchSize: z.number().int().min(1).max(100).default(10),
  pageSize: z.number().int().min(1).max(50).default(25),
}).passthrough();
export const ingestScanSchema = z.object({
  id: z.string().uuid(), windowStart: z.number().int().nonnegative(), windowEnd: z.number().int().nonnegative(),
  query: z.string().min(1).max(4000), batchSize: z.number().int().min(1).max(100),
  pageSize: z.number().int().min(1).max(50), pageToken: z.string().max(4000).nullable(),
  restartCount: z.number().int().min(0).max(3).optional(),
}).strict();
export type IngestScan = z.infer<typeof ingestScanSchema>;
export const ingestIndexPageSchema = z.object({
  scanId: z.string().uuid(), nextPageToken: z.string().max(4000).nullable(),
  restart: z.boolean().optional(),
  entries: z.array(z.object({
    sourceId: z.string().min(1).max(512), sortAt: z.number().int().nonnegative(),
    payload: z.record(z.string(), z.unknown()),
  }).strict().refine(entry => entry.payload.sourceId === entry.sourceId, 'Indexed payload sourceId must match its index key.')).max(50),
}).strict();
export const runnerOutputSchema = z.object({
  items: z.array(z.record(z.string(), z.unknown())).max(100),
  nextCursor: z.string().max(4000).nullable().optional(),
  indexPage: ingestIndexPageSchema.optional(),
}).strict();
export const flowOperationSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('snapshot'), flowId: id.optional(), stageId: id.optional(),
    deadLetterQueue: z.literal('Duplicates').optional(),
    completed: z.boolean().optional(),
    offset: z.number().int().min(0).optional() }).strict(),
  z.object({ action: z.literal('runner-create'), definition: runnerDefinitionSchema }).strict(),
  z.object({ action: z.literal('runner-save'), id, revision: z.number().int(), definition: runnerDefinitionSchema }).strict(),
  z.object({ action: z.literal('runner-image'), id, version: z.number().int().positive(),
    hash: z.string(), image: z.string().regex(/^sha256:[a-f0-9]{64}$/), logs: z.string().max(32000).default('') }).strict(),
  z.object({ action: z.literal('runner-publish'), id, revision: z.number().int(), version: z.number().int().positive() }).strict(),
  z.object({ action: z.literal('runner-tested'), id, version: z.number().int().positive(), image: z.string(), passed: z.boolean(),
    logs: z.string().max(32000).default(''), error: z.string().max(4000).optional() }).strict(),
  z.object({ action: z.literal('runner-report'), id, version: z.number().int().positive().optional(),
    description: z.string().min(1).max(8000) }).strict(),
  z.object({ action: z.literal('runner-build-failed'), id, version: z.number().int().positive(),
    error: z.string().max(4000), logs: z.string().max(32000) }).strict(),
  z.object({ action: z.literal('flow-create') }).strict(),
  z.object({ action: z.literal('flow-save'), id, revision: z.number().int(), definition: flowDefinitionSchema }).strict(),
  z.object({ action: z.literal('gmail-activation-inspect'), flowId: id }).strict(),
  z.object({ action: z.literal('gmail-activate'), flowId: id, revision: z.number().int().nonnegative(),
    listStageId: id, readStageId: id, dedupStageId: id,
    listing: z.object({ runnerRevision: z.number().int().positive(), version: z.number().int().positive(),
      hash: z.string().regex(/^[a-f0-9]{64}$/), image: z.string().regex(/^sha256:[a-f0-9]{64}$/) }).strict(),
    read: z.object({ version: z.number().int().positive(), hash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    dedup: z.object({ version: z.number().int().positive(), hash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  }).strict(),
  z.object({ action: z.literal('enqueue'), id }).strict(),
  z.object({ action: z.literal('claim') }).strict(),
  z.object({ action: z.literal('process-claim'), flowId: id, stageId: id }).strict(),
  z.object({ action: z.literal('connection-save'), id, revision: z.number().int().min(0),
    name: z.string().trim().min(1).max(100), ...queueSettingsSchema.shape }).strict(),
  z.object({ action: z.literal('connections-register'), connections: z.array(z.object({
    id, name: z.string().trim().min(1).max(100),
  }).strict()).max(1000) }).strict(),
  z.object({ action: z.literal('gmail-bootstrap'), connectionId: id }).strict(),
  z.object({ action: z.literal('test-claim'), id, runnerId: id, version: z.number().int().positive(),
    token: z.string().min(32).max(128) }).strict(),
  z.object({ action: z.literal('test-release'), id, token: z.string().min(32).max(128) }).strict(),
  z.object({ action: z.literal('complete'), id, token: z.string(), result: runnerOutputSchema.optional(),
    error: z.string().max(4000).optional(), logs: z.string().max(32000).default('') }).strict(),
  z.object({ action: z.literal('report'), flowId: id, stageId: id, itemId: id.optional(), description: z.string().min(1).max(8000) }).strict(),
  z.object({ action: z.literal('retry'), id }).strict(),
]);
export type FlowOperation = z.infer<typeof flowOperationSchema>;
export interface OAuthConnection {
  id: string; name: string; clientId: string; authorizationUrl: string; tokenUrl: string;
  scopes: string; connected: boolean;
}
export const oauthSetupSchema = z.object({
  id: id.optional(), name: z.string().min(1).max(100), clientId: z.string().min(1).max(1000),
  clientSecret: z.string().max(4000).optional(),
  authorizationUrl: z.url().startsWith('https://'), tokenUrl: z.url().startsWith('https://'),
  scopes: z.string().min(1).max(4000),
}).strict();
export type OAuthSetup = z.infer<typeof oauthSetupSchema>;
export const connectionUpdateSchema = oauthSetupSchema.omit({ id: true, clientSecret: true }).extend({
  id, clientId: z.string().max(1000), revision: z.number().int().min(0), ...queueSettingsSchema.shape,
});
export type ConnectionUpdate = z.infer<typeof connectionUpdateSchema>;
export interface RunnerExecution { result?: z.infer<typeof runnerOutputSchema>; error?: string; logs: string }
export interface FlowDesktopApi {
  flowOperation(operation: FlowOperation): Promise<FlowSnapshot>;
  deleteFlow(id: string, revision: number): Promise<boolean>;
  stageRunner(id: string, version: number): Promise<{ image: string; logs: string }>;
  buildAndPublishRunner(id: string, version: number): Promise<FlowSnapshot>;
  testRunner(id: string, version: number, input: Record<string, unknown>): Promise<RunnerExecution>;
  flowRuntime(): Promise<{ running: number; error: string | null }>;
  processFlowStage(flowId: string, stageId: string): Promise<{ itemId: string }>;
  listFlowConnections(): Promise<OAuthConnection[]>;
  connectFlowAccount(setup: OAuthSetup): Promise<OAuthConnection>;
  disconnectFlowAccount(id: string): Promise<void>;
  createFlowConnection(): Promise<OAuthConnection>;
  saveFlowConnection(input: ConnectionUpdate): Promise<OAuthConnection>;
  provisionWorkingMemoryConnection(renew?: boolean): Promise<WorkingMemoryConnection>;
  saveWorkingMemoryConnection(input: { id: string; revision: number; name: string; concurrency: number; minIntervalMs: number }): Promise<WorkingMemoryConnection>;
  listRunnerConnections(): Promise<Array<OAuthConnection | WorkingMemoryConnection>>;
  readConnectionSettings(id: string): Promise<ConnectionSettings>;
  importGoogleFlowClient(id: string): Promise<OAuthConnection | null>;
}
export interface WorkingMemoryConnection {
  id: string; name: string; type: 'working-memory'; clientId: string; connected: boolean;
}
export type ConnectionSettings = (OAuthConnection | WorkingMemoryConnection) & ConnectionQueue;

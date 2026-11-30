import { z } from 'zod';
import { ControlPlaneClient, type DocumentEnvelope } from './controlPlaneClient';
import { flowSpecSchemas, flowStatusSchemas, projectOAuthConnection, runnerVersionSchema,
  connectionImportSchema, type FlowKind } from '../control-plane/src/flowDocuments';
import { flowDefinitionSchema, queueSettingsSchema, type FlowOperation, type FlowSnapshot,
  type OAuthConnection, type ConnectionUpdate } from './flows';

const envelopeSchema = z.object({
  kind: z.string(), metadata: z.object({ id: z.string().uuid(), resourceVersion: z.number().int(),
    labels: z.record(z.string(), z.string()), createdAt: z.number(), updatedAt: z.number(), deletedAt: z.number().nullable() }),
  spec: z.record(z.string(), z.unknown()), status: z.record(z.string(), z.unknown()),
});
const count = z.number().int().nonnegative(), uuid = z.string().uuid();
const snapshotSchema = z.object({
  flows: z.array(z.object({ id: uuid, revision: count, definition: flowDefinitionSchema })),
  runners: z.array(z.object({ id: uuid, name: z.string(), revision: count,
    publishedVersion: count.nullable(), versions: z.array(runnerVersionSchema) })),
  connections: z.array(z.object({ id: uuid, revision: count, name: z.string(), ...queueSettingsSchema.shape })),
  items: z.array(z.object({
    id: uuid, flowId: uuid, stageId: uuid, state: z.enum(['queued', 'running', 'succeeded', 'quarantined', 'duplicate']),
    payload: z.record(z.string(), z.unknown()), runId: uuid, version: count.nullable(), image: z.string().nullable(),
    error: z.string().nullable(), logs: z.string(), bugId: z.string().nullable(), createdAt: z.number(),
    flowRevision: count.optional(), deadLetterQueue: z.literal('Duplicates').optional(), duplicateOf: z.string().optional(),
    outputCount: count.optional(), startedAt: z.number().optional(), completedAt: z.number().optional(),
  }).passthrough()),
  queues: z.array(z.object({ key: z.string(), jobId: z.string(),
    state: z.enum(['queued', 'running', 'succeeded', 'quarantined', 'cancelled']),
    createdAt: z.number(), startedAt: z.number().nullable(), deadline: z.number() })),
  stageCounts: z.array(z.object({ flowId: uuid, stageId: uuid, state: z.string(), count })),
  topicTypes: z.array(z.object({ id: uuid, label: z.string() })),
  flowActivity: z.object({ currentlyExecuting: count }).nullable(),
  runnerActivity: z.array(z.object({ id: uuid, currentlyExecuting: count, completed: count, errors: count })).optional(),
  connectionActivity: z.array(z.object({ id: uuid, name: z.string(), totalExecuting: count, flowExecuting: count, concurrency: count })),
  ingestCheckpoint: z.object({ acceptedCount: count, lastSourceId: z.string().optional(), lastSortAt: z.number().optional() }).nullable().optional(),
  gmailActivation: z.object({ flowRevision: count, paused: z.boolean(), stages: z.array(z.object({
    id: uuid, runnerId: uuid, runnerRevision: count, publishedVersion: count.nullable(),
    versions: z.array(z.object({ version: count, hash: z.string(), image: z.string().nullable(),
      hashMatchesDefinition: z.boolean(), template: z.enum(['indexed-subject-list', 'subject-list', 'ids-only-list',
        'full-body-list', 'read-email', 'pass-through', 'custom']) })),
  })) }).optional(),
}).passthrough();
export function parseFlowDocument(kind: FlowKind, raw: unknown): DocumentEnvelope {
  const document = envelopeSchema.parse(raw);
  if (document.kind !== kind) throw new Error(`Expected ${kind} document, received ${document.kind}.`);
  return { ...document, spec: flowSpecSchemas[kind].parse(document.spec),
    status: flowStatusSchemas[kind].parse(document.status) };
}
export class FlowDocumentClient {
  constructor(private readonly client: ControlPlaneClient) {}
  private async call(name: string, input: Record<string, unknown>): Promise<unknown> {
    const result = await this.client.callTool(name, input);
    if (!result.ok) throw new Error(result.error);
    return result.result;
  }
  async create(kind: FlowKind, spec: Record<string, unknown>): Promise<DocumentEnvelope> {
    return parseFlowDocument(kind, await this.call(`ws-${kind.toLowerCase()}-create`, { spec }));
  }
  async read(kind: FlowKind, id: string): Promise<DocumentEnvelope> {
    return parseFlowDocument(kind, await this.call(`ws-${kind.toLowerCase()}-read`, { id }));
  }
  async list(kind: FlowKind): Promise<DocumentEnvelope[]> {
    const result = z.object({ documents: z.array(z.unknown()) }).parse(await this.call(`ws-${kind.toLowerCase()}-read`, {}));
    return result.documents.map(document => parseFlowDocument(kind, document));
  }
  async update(kind: FlowKind, id: string, expectedResourceVersion: number, spec: Record<string, unknown>): Promise<DocumentEnvelope> {
    return parseFlowDocument(kind, await this.call(`ws-${kind.toLowerCase()}-update`, { id, expectedResourceVersion, spec }));
  }
  async delete(kind: FlowKind, id: string, expectedResourceVersion: number): Promise<void> {
    parseFlowDocument(kind, await this.call(`ws-${kind.toLowerCase()}-delete`, { id, expectedResourceVersion }));
  }
  async importConnections(connections: OAuthConnection[]): Promise<void> {
    await this.call('ws-connection-import', connectionImportSchema.parse({ connections }));
  }
  async authState(id: string, expectedResourceVersion: number, connected: boolean): Promise<DocumentEnvelope> {
    return parseFlowDocument('Connection',
      await this.call('ws-connection-auth-state', { id, expectedResourceVersion, connected }));
  }
  async saveConnection(input: ConnectionUpdate): Promise<OAuthConnection> {
    const { id, revision, name, concurrency, minIntervalMs, clientId, authorizationUrl, tokenUrl, scopes } = input;
    return projectOAuthConnection(await this.update('Connection', id, revision, {
      name, concurrency, minIntervalMs, oauth: { clientId, authorizationUrl, tokenUrl, scopes },
    }));
  }
  async operation(operation: FlowOperation): Promise<FlowSnapshot> {
    const result = await this.call('ws-flow-operation', operation);
    return snapshotSchema.parse(result);
  }
}

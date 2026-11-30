import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Store } from './store.js';
import { AccessError, InstanceAccess, credentialHash } from './instanceAccess.js';
import { emptyInstancePermissions, documentPermissionCategory, permits } from './instancePermissions.js';
import { FlowError, FlowPlatform } from './flows.js';
import { connectionSpecSchema } from './flowDocuments.js';
import { defaultStatus, validateSpec } from './kinds/registry.js';
import { validateTopicReferences } from './kinds/topic/references.js';
import { runnerConnectionIssueSchema, runnerConnectionRequestSchema, type RunnerConnectionCapability } from './runnerConnectionContract.js';

type Execution = ReturnType<typeof runnerConnectionIssueSchema.parse>;
type Capability = { execution: Execution; clientId: string; clientKey: string; deadline: number; sequence: number };
const explicitTopicTypeIdSchema = z.string().uuid();
const runnerPermissions = emptyInstancePermissions();
runnerPermissions.content.create = true; runnerPermissions.content.read = true; runnerPermissions.content.update = true;
export const MAX_FLOW_RUNTIME_LEASES = 256;
export const RUNNER_LEASE_CLEANUP_INTERVAL_MS = 10000;

export class RunnerConnections {
  private readonly capabilities = new Map<string, Capability>();
  maintenanceError: string | null = null;
  constructor(private readonly store: Store, private readonly flows: FlowPlatform,
    private readonly access: InstanceAccess, private readonly clock = Date.now) {}

  snapshot(): { count: number; limit: number; maintenanceError: string | null } {
    return { count: this.capabilities.size, limit: MAX_FLOW_RUNTIME_LEASES, maintenanceError: this.maintenanceError };
  }

  cleanup(): void {
    const now = this.clock();
    for (const [key, capability] of this.capabilities) {
      const execution = capability.execution;
      if (capability.deadline <= now || !this.flows.connectionExecutionValid(
        execution.jobId, execution.leaseToken, execution.connectionId, execution.test,
      )) this.capabilities.delete(key);
    }
    this.maintenanceError = null;
  }

  provision(ownerToken: string, renew = false): { connectionId: string } {
    this.access.snapshot(ownerToken);
    this.flows.operate({ action: 'snapshot' });
    const matches = this.store.listDocuments({ kind: 'Connection', limit: 10000 })
      .filter(document => connectionSpecSchema.parse(document.spec).workingMemory);
    if (matches.length > 1) throw new FlowError(409, 'Multiple Working Memory connections exist. Resolve the configuration explicitly.');
    let document = matches[0];
    if (!document) {
      document = this.store.createDocument({ kind: 'Connection',
        spec: { name: 'Working Memory', workingMemory: {}, concurrency: 1, minIntervalMs: 0 } });
    }
    if (!connectionSpecSchema.parse(document.spec).workingMemory?.clientId || renew) {
      const clientId = this.access.approveRunnerClient(ownerToken, document.metadata.id, renew);
      document = this.store.updateDocument({ id: document.metadata.id, expectedResourceVersion: document.metadata.resourceVersion,
        spec: { ...document.spec, workingMemory: { clientId } }, status: { connected: true } });
      // Configuration identity changes disconnect by default; only owner provisioning may connect it.
      document = this.store.updateDocument({ id: document.metadata.id, expectedResourceVersion: document.metadata.resourceVersion,
        spec: document.spec, status: { connected: true } });
    }
    const inbox = this.store.listDocuments({ kind: 'Workstream', limit: 10000 }).filter(document => document.spec.title === 'Inbox');
    if (!inbox.length) this.store.createDocument({ kind: 'Workstream', spec: validateSpec('Workstream', { title: 'Inbox' }), status: defaultStatus('Workstream') });
    else if (inbox.length !== 1 || inbox[0].spec.status === 'closed') throw new FlowError(409, 'An open, unique Inbox is required.');
    this.approvedClient(document.metadata.id);
    this.flows.prepareDocumentCreation(document.metadata.id);
    return { connectionId: document.metadata.id };
  }

  private approvedClient(connectionId: string) {
    const document = this.store.getDocument({ kind: 'Connection', id: connectionId });
    if (!document) throw new AccessError(403, 'Working Memory connection is unavailable.');
    const config = connectionSpecSchema.parse(document.spec).workingMemory;
    if (!config?.clientId || document.status.connected !== true) throw new AccessError(403, 'Working Memory connection is not connected.');
    const principal = this.access.authenticateClient(config.clientId);
    if (!principal || !isDeepStrictEqual(principal.permissions, runnerPermissions)) {
      throw new AccessError(403, 'Working Memory runner client expired, was revoked, or its Content CRU-only grant changed. Review Settings > Access.');
    }
    const client = this.store.db.prepare('SELECT label FROM instance_clients WHERE id=?').get(config.clientId);
    if (client?.label !== `Working Memory runners (${connectionId})`) throw new AccessError(403, 'Use the dedicated Working Memory runner client.');
    return principal;
  }

  issue(raw: unknown, url: '/runner-connections/v1'): RunnerConnectionCapability {
    const execution = runnerConnectionIssueSchema.parse(raw);
    const lease = this.flows.connectionExecution(execution.jobId, execution.leaseToken, execution.connectionId, execution.test, execution.sourceId);
    const principal = this.approvedClient(execution.connectionId);
    const inbox = this.store.listDocuments({ kind: 'Workstream', limit: 10000 }).filter(document => document.spec.title === 'Inbox');
    const topicType = lease.topicTypeId ? this.store.getDocument({ kind: 'TopicType', id: lease.topicTypeId })
      : undefined;
    if (this.capabilities.size >= MAX_FLOW_RUNTIME_LEASES) throw new FlowError(429, 'Too many active runner connection capabilities.');
    const credential = 'wmrc_' + randomBytes(32).toString('base64url');
    this.capabilities.set(credentialHash(credential), { execution, clientId: principal.clientId!, clientKey: principal.key,
      deadline: lease.deadline, sequence: 0 });
    return { type: 'working-memory', id: execution.connectionId, url, jobId: execution.jobId, credential,
      ...(inbox.length === 1 && inbox[0].spec.status !== 'closed' ? { inboxId: inbox[0].metadata.id } : {}),
      ...(topicType ? { topicTypeId: topicType.metadata.id } : {}), expiresAt: lease.deadline };
  }

  operate(credential: string, raw: unknown) {
    const capability = this.capabilities.get(credentialHash(credential));
    if (!capability || capability.deadline <= this.clock()) throw new AccessError(401, 'Runner connection credential expired or is unknown.');
    const input = runnerConnectionRequestSchema.parse(raw), execution = capability.execution;
    if (input.jobId !== execution.jobId || input.sequence !== capability.sequence) throw new AccessError(409, 'Wrong job or replayed runner connection request.');
    capability.sequence++;
    const lease = this.flows.connectionExecution(execution.jobId, execution.leaseToken, execution.connectionId, execution.test, execution.sourceId);
    const principal = this.approvedClient(execution.connectionId);
    if (principal.clientId !== capability.clientId || principal.key !== capability.clientKey) throw new AccessError(403, 'Working Memory connection identity changed.');
    const request = input.request;
    const existing = request.operation === 'create' ? undefined : this.store.getDocument({ id: request.id });
    if (request.operation !== 'create' && !existing) throw new FlowError(404, 'Document not found.');
    const kind = request.operation === 'create' ? request.kind : existing!.kind;
    if (documentPermissionCategory(kind) !== 'content' || !permits(principal.permissions, 'content', request.operation)) {
      throw new AccessError(403, 'Runner connections expose Content Create/Read/Update only.');
    }
    if (request.operation === 'read') return existing!;
    if (request.operation === 'update') {
      const spec = validateSpec(kind, { ...existing!.spec, ...request.spec });
      if (kind === 'Topic') validateTopicReferences(this.store, spec);
      return this.store.updateDocument({ id: request.id, expectedResourceVersion: request.expectedResourceVersion, spec });
    }
    if (request.sourceId !== lease.sourceId) throw new FlowError(409, 'Creation sourceId must match the captured execution source.');
    if (kind === 'Topic') {
      const topicType = explicitTopicTypeIdSchema.safeParse(request.spec.topicType);
      if (!topicType.success) throw new FlowError(400, 'Topic creation requires spec.topicType to be an explicit TopicType document UUID.');
      if (!this.store.getDocument({ kind: 'TopicType', id: topicType.data })) {
        throw new FlowError(400, `Unknown TopicType ID: "${topicType.data}". Provide a live TopicType document ID.`);
      }
    }
    const spec = validateSpec(kind, request.spec);
    if (kind === 'Topic') {
      validateTopicReferences(this.store, spec);
      if (lease.legacyTopicCreation && lease.topicTypeId && spec.topicType !== lease.topicTypeId) {
        throw new FlowError(409, 'Use the captured stage TopicType for this legacy job.');
      }
    }
    const label = kind === 'Topic' ? 'wm.flowReceipt' : 'wm.runnerReceipt';
    const found = this.store.db.prepare(`SELECT id,kind,deleted_at FROM resources WHERE json_extract(labels,?)=? LIMIT 1`)
      .get(`$."${label}"`, lease.receipt);
    if (found) {
      if (found.deleted_at !== null || found.kind !== kind) throw new FlowError(409, 'The source receipt points to a deleted or different document. Inspect before retrying.');
      return this.store.getDocument({ id: String(found.id) })!;
    }
    return this.store.createDocument({ kind, spec, labels: { [label]: lease.receipt }, status: defaultStatus(kind) });
  }
}

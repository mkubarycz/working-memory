import type { FlowLease, FlowOperation, FlowSnapshot, RunnerTestLease } from './flows.js';
import { ControlPlaneClient } from './controlPlaneClient.js';
import { FlowDocumentClient } from './flowDocumentClient.js';
import { z } from 'zod';
import { runnerConnectionCapabilitySchema, runnerConnectionIssueSchema, type RunnerConnectionCapability } from '../control-plane/src/runnerConnectionContract.js';

export class FlowPlatformClient {
  private readonly origin: string;
  private readonly mcp: ControlPlaneClient;
  readonly documents: FlowDocumentClient;
  constructor(mcpUrl: string, private readonly credential: string) {
    this.origin = new URL(mcpUrl).origin;
    this.mcp = new ControlPlaneClient({ resolveUrl: () => mcpUrl, getToken: () => credential });
    this.documents = new FlowDocumentClient(this.mcp);
  }
  async dispose(): Promise<void> { await this.mcp.dispose(); }
  async provisionWorkingMemoryConnection(renew = false): Promise<string> {
    return z.object({ connectionId: z.string().uuid() }).parse(
      await this.connectionRequest('provision', { renew })).connectionId;
  }
  async issueWorkingMemoryConnection(input: z.input<typeof runnerConnectionIssueSchema>): Promise<RunnerConnectionCapability> {
    return runnerConnectionCapabilitySchema.parse(await this.connectionRequest('issue', runnerConnectionIssueSchema.parse(input)));
  }
  private async connectionRequest(action: 'provision' | 'issue', input: unknown): Promise<unknown> {
    const response = await fetch(`${this.origin}/runner-connections/v1/${action}`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.credential}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(input), redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    const body: unknown = await response.json();
    if (!response.ok) throw new Error(z.object({ error: z.string() }).parse(body).error);
    return body;
  }
  async request(operation: FlowOperation): Promise<FlowSnapshot> {
    if (operation.action === 'runner-create') {
      await this.documents.create('Runner', { definition: operation.definition });
      return this.documents.operation({ action: 'snapshot' });
    }
    if (operation.action === 'runner-save' || operation.action === 'flow-save') {
      await this.documents.update(operation.action === 'runner-save' ? 'Runner' : 'Flow',
        operation.id, operation.revision, { definition: operation.definition });
      return this.documents.operation({ action: 'snapshot' });
    }
    if (operation.action === 'runner-publish') {
      await this.documents.update('Runner', operation.id, operation.revision, { publishedVersion: operation.version });
      return this.documents.operation({ action: 'snapshot' });
    }
    if (!['runner-image', 'runner-tested', 'runner-build-failed', 'test-release',
      'claim', 'process-claim', 'test-claim', 'complete'].includes(operation.action)) {
      return this.documents.operation(operation);
    }
    return this.send<FlowSnapshot>(operation);
  }
  async claim(): Promise<FlowLease | null> { return this.send<FlowLease | null>({ action: 'claim' }); }
  async claimStage(flowId: string, stageId: string): Promise<FlowLease> {
    return this.send<FlowLease>({ action: 'process-claim', flowId, stageId });
  }
  async claimTest(operation: Extract<FlowOperation, { action: 'test-claim' }>): Promise<RunnerTestLease | null> {
    return this.send<RunnerTestLease | null>(operation);
  }
  private async send<T>(operation: FlowOperation): Promise<T> {
    const response = await fetch(`${this.origin}/flows/v1`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.credential}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(operation), redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    const body = await response.json() as { error?: string };
    if (!response.ok) throw new Error(body.error ?? `Flows request failed (${response.status}).`);
    return body as T;
  }
}

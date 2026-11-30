import type { McpServer } from '@modelcontextprotocol/server';
import type { Store } from '../../store.js';
import { flowPlatformFor } from '../../flows.js';
import { flowOperationSchema } from '../../flowPolicy.js';
import { asText, asError } from '../toolResult.js';

export function registerFlowOperations(server: McpServer, store: Store): void {
  server.registerTool('ws-flow-operation', {
    title: 'Flow: Configuration and Snapshot',
    description: 'Owner-only orchestration and operational snapshots over canonical Flow/Runner/Connection documents. Claims and completions use the execution endpoint.',
    inputSchema: flowOperationSchema,
  }, async input => {
    if (['claim', 'process-claim', 'complete', 'test-claim', 'test-release',
      'runner-image', 'runner-tested', 'runner-build-failed'].includes(input.action)) return asError('Use the execution endpoint for controller operations.');
    try { return asText(flowPlatformFor(store).operate(input)); }
    catch (error) { return asError((error as Error).message); }
  });
}

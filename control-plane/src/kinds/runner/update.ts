import { registerFlowConfigUpdate } from '../flowConfigTools.js';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Store } from '../../store.js';
export const registerWsRunnerUpdate = (server: McpServer, store: Store): void => registerFlowConfigUpdate(server, store, 'Runner');

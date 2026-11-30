import { registerFlowConfigDelete } from '../flowConfigTools.js';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Store } from '../../store.js';
export const registerWsRunnerDelete = (server: McpServer, store: Store): void => registerFlowConfigDelete(server, store, 'Runner');

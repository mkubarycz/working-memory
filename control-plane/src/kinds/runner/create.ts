import { registerFlowConfigCreate } from '../flowConfigTools.js';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Store } from '../../store.js';
export const registerWsRunnerCreate = (server: McpServer, store: Store): void => registerFlowConfigCreate(server, store, 'Runner');

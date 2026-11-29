import { registerFlowConfigRead } from '../flowConfigTools.js';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Store } from '../../store.js';
export const registerWsConnectionRead = (server: McpServer, store: Store): void => registerFlowConfigRead(server, store, 'Connection');

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Store } from '../store.js';
import type { FlowKind } from '../flowDocuments.js';
import { asText, asError } from './toolResult.js';

const createSchema = z.object({ spec: z.record(z.string(), z.unknown()),
  labels: z.record(z.string(), z.string()).optional() }).strict();
const readSchema = z.object({ id: z.string().uuid().optional() }).strict();
const updateSchema = z.object({ id: z.string().uuid(), expectedResourceVersion: z.number().int().nonnegative(),
  spec: z.record(z.string(), z.unknown()) }).strict();
const deleteSchema = z.object({ id: z.string().uuid(),
  expectedResourceVersion: z.number().int().nonnegative().optional() }).strict();

function existing(store: Store, kind: FlowKind, id: string) {
  const document = store.getDocument({ kind, id });
  if (!document) throw new Error(`${kind} not found: ${id}.`);
  return document;
}
export function registerFlowConfigCreate(server: McpServer, store: Store, kind: FlowKind): void {
  server.registerTool(`ws-${kind.toLowerCase()}-create`, {
    title: `${kind}: Create`, description: `Create a canonical ${kind} document. Credentials are never document fields.`,
    inputSchema: createSchema,
  }, async input => {
    try { return asText(store.createDocument({ kind, ...input })); }
    catch (error) { return asError((error as Error).message); }
  });
}
export function registerFlowConfigRead(server: McpServer, store: Store, kind: FlowKind): void {
  server.registerTool(`ws-${kind.toLowerCase()}-read`, {
    title: `${kind}: Read`, description: `Read a ${kind} by ID, or list all live ${kind} documents.`,
    inputSchema: readSchema,
  }, async ({ id }) => {
    try { return asText(id ? existing(store, kind, id) : { documents: store.listDocumentsByCreation({ kind, limit: 10000 }).reverse().map(row => row.document) }); }
    catch (error) { return asError((error as Error).message); }
  });
}
export function registerFlowConfigUpdate(server: McpServer, store: Store, kind: FlowKind): void {
  server.registerTool(`ws-${kind.toLowerCase()}-update`, {
    title: `${kind}: Update`, description: `Patch ${kind} desired spec using resourceVersion CAS. Controller status is not writable.`,
    inputSchema: updateSchema,
  }, async input => {
    try {
      const document = existing(store, kind, input.id);
      return asText(store.updateDocument({ ...input, spec: { ...document.spec, ...input.spec } }));
    } catch (error) { return asError((error as Error).message); }
  });
}
export function registerFlowConfigDelete(server: McpServer, store: Store, kind: FlowKind): void {
  server.registerTool(`ws-${kind.toLowerCase()}-delete`, {
    title: `${kind}: Delete`, description: `Soft-delete unused ${kind} configuration. Saved references and pending work are protected.`,
    inputSchema: deleteSchema,
  }, async input => {
    try { existing(store, kind, input.id); return asText(store.deleteDocument(input)); }
    catch (error) { return asError((error as Error).message); }
  });
}

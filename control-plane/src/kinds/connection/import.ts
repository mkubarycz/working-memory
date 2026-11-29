import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import type { Store } from '../../store.js';
import { connectionImportSchema, definitionHash } from '../../flowDocuments.js';
import { asText, asError } from '../toolResult.js';
const authStateSchema = z.object({ id: z.string().uuid(),
  expectedResourceVersion: z.number().int().nonnegative(), connected: z.boolean() }).strict();

export function registerConnectionImport(server: McpServer, store: Store): void {
  server.registerTool('ws-connection-import', {
    title: 'Connection: Import Local Definitions',
    description: 'Idempotently import non-secret legacy local OAuth definitions with stable IDs. Conflicts fail atomically.',
    inputSchema: connectionImportSchema,
  }, async ({ connections }) => {
    store.db.exec('SAVEPOINT connection_import');
    try {
      if (new Set(connections.map(connection => connection.id)).size !== connections.length) throw new Error('Duplicate connection import IDs.');
      for (const { id, name, connected, ...oauth } of connections) {
        const marker = `connection-import:${id}:${definitionHash({ name, oauth, connected })}`;
        const done = store.db.prepare('SELECT name FROM resource_migrations WHERE name LIKE ?').get(`connection-import:${id}:%`);
        if (done) {
          if (done.name !== marker) throw new Error(`Connection ${id} legacy import changed after its completed import.`);
          continue;
        }
        const existing = store.getDocument({ id, includeDeleted: true });
        if (existing) {
          if (existing.kind !== 'Connection' || existing.metadata.deletedAt !== null) throw new Error(`Connection import ID ${id} conflicts with an existing resource.`);
          if (existing.spec.oauth) {
            if (definitionHash({ name: existing.spec.name, oauth: existing.spec.oauth }) !== definitionHash({ name, oauth })) {
              throw new Error(`Connection ${id} conflicts with the legacy import.`);
            }
          } else {
            if (existing.spec.name !== name) throw new Error(`Connection ${id} name conflicts with the legacy import.`);
            store.updateDocument({ id, expectedResourceVersion: existing.metadata.resourceVersion,
              spec: { ...existing.spec, oauth }, status: { connected } });
            const imported = store.getDocument({ id })!;
            store.updateDocument({ id, expectedResourceVersion: imported.metadata.resourceVersion,
              spec: imported.spec, status: { connected } });
          }
        } else store.createDocument({ kind: 'Connection', id, spec: { name, oauth }, status: { connected } });
        store.db.prepare('INSERT INTO resource_migrations(name,version) VALUES(?,1)').run(marker);
      }
      store.db.exec('RELEASE connection_import');
      return asText({ imported: connections.length });
    } catch (error) {
      store.db.exec('ROLLBACK TO connection_import; RELEASE connection_import');
      return asError((error as Error).message);
    }
  });
  server.registerTool('ws-connection-auth-state', {
    title: 'Connection: Record Native Auth State',
    description: 'Record non-secret observed authentication state after native vault/browser operations. Owner only.',
    inputSchema: authStateSchema,
  }, async ({ id, expectedResourceVersion, connected }) => {
    try {
      const document = store.getDocument({ kind: 'Connection', id });
      if (!document) throw new Error('Connection not found.');
      return asText(store.updateDocument({ id, expectedResourceVersion, spec: document.spec, status: { connected } }));
    } catch (error) { return asError((error as Error).message); }
  });
}

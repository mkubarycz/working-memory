import { Base, type KindModule } from '../base.js';
import { connectionSpecSchema, connectionStatusSchema } from '../../flowDocuments.js';
import { registerWsConnectionCreate } from './create.js';
import { registerWsConnectionRead } from './read.js';
import { registerWsConnectionUpdate } from './update.js';
import { registerWsConnectionDelete } from './delete.js';
import { registerConnectionImport } from './import.js';
export type { OAuthConnection, ConnectionQueue } from '../../flowPolicy.js';
const connection: KindModule = {
  name: 'Connection',
  descriptor: { extends: Base, spec: connectionSpecSchema, status: connectionStatusSchema,
    fts: row => `${row.metadata.id}\n${row.spec.name}` },
  registerApi(server, store) {
    registerWsConnectionCreate(server, store); registerWsConnectionRead(server, store);
    registerWsConnectionUpdate(server, store); registerWsConnectionDelete(server, store);
    registerConnectionImport(server, store);
  },
};
export default connection;

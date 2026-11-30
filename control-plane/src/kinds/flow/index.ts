import { Base, type KindModule } from '../base.js';
import { flowSpecSchema, emptyFlowStatusSchema } from '../../flowDocuments.js';
import { registerWsFlowCreate } from './create.js';
import { registerWsFlowRead } from './read.js';
import { registerWsFlowUpdate } from './update.js';
import { registerWsFlowDelete } from './delete.js';
import { registerFlowOperations } from './operations.js';
export type { Flow, FlowDefinition, FlowStage } from '../../flowPolicy.js';
const flow: KindModule = {
  name: 'Flow',
  descriptor: { extends: Base, spec: flowSpecSchema, status: emptyFlowStatusSchema,
    fts: row => `${row.metadata.id}\n${row.spec.definition.name}` },
  registerApi(server, store) {
    registerWsFlowCreate(server, store); registerWsFlowRead(server, store);
    registerWsFlowUpdate(server, store); registerWsFlowDelete(server, store);
    registerFlowOperations(server, store);
  },
};
export default flow;

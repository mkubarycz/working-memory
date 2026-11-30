import { Base, type KindModule } from '../base.js';
import { runnerSpecSchema, runnerStatusSchema } from '../../flowDocuments.js';
import { registerWsRunnerCreate } from './create.js';
import { registerWsRunnerRead } from './read.js';
import { registerWsRunnerUpdate } from './update.js';
import { registerWsRunnerDelete } from './delete.js';
export type { Runner, RunnerDefinition, RunnerVersion } from '../../flowPolicy.js';
const runner: KindModule = {
  name: 'Runner',
  descriptor: { extends: Base, spec: runnerSpecSchema, status: runnerStatusSchema,
    fts: row => `${row.metadata.id}\n${row.spec.definition.name}\n${row.spec.definition.description}` },
  registerApi(server, store) {
    registerWsRunnerCreate(server, store); registerWsRunnerRead(server, store);
    registerWsRunnerUpdate(server, store); registerWsRunnerDelete(server, store);
  },
};
export default runner;

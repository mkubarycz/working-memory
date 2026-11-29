import type { Store } from '../src/store';
import { legacyFlowDocument, type FlowKind } from '../src/flowDocuments';
import { randomUUID } from 'node:crypto';
import { gmailIndexedSource, gmailReadSource, junkSource, passThroughSource } from '../src/flowTemplates';
import type { FlowStage } from '../src/flowPolicy';

export function createGmailFlowFixture(store: Store): void {
  const email = store.createDocument({ kind: 'TopicType', spec: { label: 'Email', icon: 'mail',
    description: 'Email records created by fixture flows.' } }).metadata.id;
  const definitions = [
    ['List messages', gmailIndexedSource], ['Deduplication', passThroughSource], ['Read email', gmailReadSource],
    ['Junk filter', junkSource], ['Document creation', passThroughSource], ['Triage', passThroughSource],
  ];
  const stages: FlowStage[] = definitions.map(([name, source], index) => {
    const runner = store.createDocument({ kind: 'Runner', spec: { definition: {
      name, description: name === 'Triage' ? 'Pass-through triage; customize classification here.' : '',
      source, timeoutMs: index === 0 ? 120000 : 30000, connections: [],
      ...(index === 0 ? { ingestMode: 'indexed' } : {}),
    } } });
    return { id: randomUUID(), name, runnerId: runner.metadata.id, concurrency: 1, minIntervalMs: 0,
      ...(name === 'Deduplication' ? { deduplicateBySourceId: true } : {}),
      settings: index === 0 ? { query: 'in:inbox', lookbackDays: 14, batchSize: 10 } : {},
      ...(index === 0 ? { ingestIntervalSeconds: 0 } : {}),
      connectionId: null, next: null, topicTypeId: name === 'Document creation' ? email : null, x: index * 230, y: 80 };
  });
  stages.forEach((stage, index) => { stage.next = stages[index + 1]?.id ?? null; });
  store.createDocument({ kind: 'Flow', spec: { definition: { name: 'Gmail to Working Memory', enabled: false, stages } } });
}

/** Deliberately simulate historical/corrupt persisted state without exercising authored CRUD. */
export function writeFlowConfigFixture(store: Store, kind: FlowKind, raw: unknown): void {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const converted = legacyFlowDocument(kind, value);
  store.db.prepare('UPDATE resources SET spec=?,status=? WHERE kind=? AND id=?')
    .run(JSON.stringify(converted.spec), JSON.stringify(converted.status), kind, converted.id);
}

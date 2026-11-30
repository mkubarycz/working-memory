import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Store } from './store.js';
import { defaultStatus, getKind, validateSpec } from './kinds/registry.js';
import { documentPermissionCategory } from './instancePermissions.js';
import { z } from 'zod';
import { WORKING_MEMORY_RUNNER_PARAMETER, flowOperationSchema, runnerDefinitionSchema, runnerOutputSchema, outputProjectionSchema, ingestIndexSettingsSchema, ingestScanSchema,
  type IngestScan, type Flow, type FlowItem, type FlowLease, type FlowStage,
  type FlowOperation, type FlowSnapshot, type Runner, type RunnerDefinition, type RunnerVersion, type RunnerConnection,
  type ConnectionQueue, type RunnerTestLease, type FlowDocumentReference } from './flowPolicy.js';
import { gmailSource, legacyGmailListSource, gmailIndexedSource, gmailReadSource, legacyGmailSource, passThroughSource, documentCreationSource } from './flowTemplates.js';
import { ExecutionQueues, type ExecutionQueueResource } from './executionQueues.js';
import { isFlowKind, projectFlowDocument, legacyFlowDocument } from './flowDocuments.js';

export class FlowError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
type StoredItem = FlowItem & { leaseToken?: string; deadline?: number; executionStage?: FlowStage;
  indexScan?: IngestScan; indexRunnerVersion?: number; manualIngestBatch?: boolean; legacyTopicCreation?: true };
const documentIdSchema = z.string().uuid();
const platforms = new WeakMap<Store, FlowPlatform>();
export function flowPlatformFor(store: Store): FlowPlatform {
  return platforms.get(store) ?? new FlowPlatform(store);
}
export class FlowPlatform {
  private readonly queues: ExecutionQueues;
  constructor(private readonly store: Store, private readonly clock = Date.now) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS flow_platform (
      kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS flow_receipts (
      flow_id TEXT NOT NULL, stage_id TEXT NOT NULL, source_id TEXT NOT NULL,
      PRIMARY KEY(flow_id,stage_id,source_id));
      CREATE INDEX IF NOT EXISTS idx_flow_item_state ON flow_platform(kind,
      json_extract(body,'$.state'),json_extract(body,'$.flowId'),json_extract(body,'$.stageId'));
      CREATE INDEX IF NOT EXISTS idx_flow_item_stage ON flow_platform(kind,
      json_extract(body,'$.flowId'),json_extract(body,'$.stageId'));
      CREATE TABLE IF NOT EXISTS flow_ingest_index (
        flow_id TEXT NOT NULL,stage_id TEXT NOT NULL,source_id TEXT NOT NULL,scan_id TEXT NOT NULL,
        sort_at INTEGER NOT NULL,payload_json TEXT NOT NULL,PRIMARY KEY(flow_id,stage_id,source_id));
      CREATE INDEX IF NOT EXISTS idx_flow_ingest_oldest ON flow_ingest_index(flow_id,stage_id,scan_id,sort_at,source_id);`);
    this.queues = new ExecutionQueues(store.db, clock);
    this.captureLegacyTopicCreation();
    this.upgradeStarterFlow();
    this.upgradeIngestTimers();
    this.upgradeGmailIndex();
    this.upgradeGmailTitles();
    platforms.set(store, this);
  }
  private all<T>(kind: string): T[] {
    if (isFlowKind(kind)) return this.store.listDocumentsByCreation({ kind, limit: 10000 }).reverse()
      .map(row => projectFlowDocument(row.document) as T);
    return this.store.db.prepare('SELECT body FROM flow_platform WHERE kind=? ORDER BY rowid').all(kind)
      .map(row => JSON.parse(String(row.body)) as T);
  }
  private get<T>(kind: string, id: string): T {
    if (isFlowKind(kind)) {
      const document = this.store.getDocument({ kind, id });
      if (!document) throw new FlowError(404, `${kind} not found.`);
      return projectFlowDocument(document) as T;
    }
    const row = this.store.db.prepare('SELECT body FROM flow_platform WHERE kind=? AND id=?').get(kind, id);
    if (!row) throw new FlowError(404, `${kind} not found.`);
    return JSON.parse(String(row.body)) as T;
  }
  private items(states?: string[], flowId?: string, stageId?: string, limit?: number, offset = 0): StoredItem[] {
    const clauses = ["kind='Item'"], parameters: (string | number)[] = [];
    if (states?.length) { clauses.push(`json_extract(body,'$.state') IN (${states.map(() => '?').join(',')})`); parameters.push(...states); }
    if (flowId) { clauses.push("json_extract(body,'$.flowId')=?"); parameters.push(flowId); }
    if (stageId) { clauses.push("json_extract(body,'$.stageId')=?"); parameters.push(stageId); }
    return this.store.db.prepare(`SELECT body FROM flow_platform WHERE ${clauses.join(' AND ')}
      ORDER BY rowid ${limit ? 'DESC LIMIT ? OFFSET ?' : 'ASC'}`).all(...parameters, ...(limit ? [limit, offset] : []))
      .map(row => JSON.parse(String(row.body)) as StoredItem);
  }
  private save<T extends { id: string }>(kind: string, value: T, reviewedFlowTopologyMigration = false): void {
    if (isFlowKind(kind)) {
      const previous = this.store.getDocument({ kind, id: value.id });
      const converted = legacyFlowDocument(kind, value);
      if (kind === 'Connection' && previous) {
        converted.spec = { ...previous.spec, ...converted.spec };
        converted.status = previous.status;
      }
      try {
        if (previous) this.store.updateDocument({ id: value.id, expectedResourceVersion: previous.metadata.resourceVersion,
          spec: converted.spec, status: converted.status, reviewedFlowTopologyMigration });
        else this.store.createDocument({ kind, id: value.id, spec: converted.spec, status: converted.status });
      } catch (error) { throw new FlowError(409, (error as Error).message); }
      return;
    }
    this.store.db.prepare('INSERT INTO flow_platform VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body')
      .run(kind, value.id, JSON.stringify(value));
  }
  private transaction<T>(action: () => T): T {
    this.store.db.exec('BEGIN IMMEDIATE');
    try { const result = action(); this.store.db.exec('COMMIT'); return result; }
    catch (error) { this.store.db.exec('ROLLBACK'); throw error; }
  }
  private type(label: string, icon: string): string {
    const types = this.store.listDocuments({ kind: 'TopicType', limit: 1000 })
      .filter(type => String(type.spec.label).toLowerCase() === label.toLowerCase());
    if (types.length > 1) throw new FlowError(409, `Multiple ${label} topic types exist.`);
    return types[0]?.metadata.id ?? this.store.createDocument({
      kind: 'TopicType', spec: validateSpec('TopicType', { label, icon, description: `${label} records created by Working Memory flows.` }),
    }).metadata.id;
  }
  private inbox(): string {
    const streams = this.store.listDocuments({ kind: 'Workstream', limit: 1000 }).filter(stream => stream.spec.title === 'Inbox');
    if (streams.length > 1 || streams[0]?.spec.status === 'closed') throw new FlowError(409, 'An open, unique Inbox is required.');
    return streams[0]?.metadata.id ?? this.store.createDocument({
      kind: 'Workstream', spec: validateSpec('Workstream', { title: 'Inbox' }), status: defaultStatus('Workstream'),
    }).metadata.id;
  }
  private createRunner(definition: RunnerDefinition): Runner {
    const runner: Runner = { id: randomUUID(), name: definition.name, revision: 1, publishedVersion: null,
      versions: [{ version: 1, definition, hash: this.hash(definition), image: null }] };
    this.save('Runner', runner);
    return runner;
  }
  private hash(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
  private captureLegacyTopicCreation(): void {
    if (this.all<{ id: string }>('Migration').some(marker => marker.id === 'explicit-topic-output-v1')) return;
    this.transaction(() => {
      for (const item of this.items(['queued', 'running', 'quarantined'])) {
        const flow = this.get<Flow>('Flow', item.flowId);
        const stage = item.executionStage ?? flow.definition.stages.find(stage => stage.id === item.stageId);
        if (!stage) throw new FlowError(409, 'Pending stage was removed. Inspect this item before upgrading.');
        if (!stage.topicTypeId || item.indexScan) continue;
        const runner = this.get<Runner>('Runner', stage.runnerId);
        const versionNumber = item.version ?? runner.publishedVersion;
        const version = runner.versions.find(version => version.version === versionNumber);
        if (versionNumber !== null && !version) throw new FlowError(409, 'Pending runner version was removed. Inspect this item before upgrading.');
        if (version?.definition.documentCreation === 'connection' || version?.definition.ingestMode === 'indexed') continue;
        // Eligibility belongs only to these pending jobs, never to a saved Runner or future handoffs.
        item.legacyTopicCreation = true;
        item.executionStage = stage;
        item.version = version?.version ?? null;
        item.image = version?.image ?? null;
        this.save('Item', item);
      }
      this.save('Migration', { id: 'explicit-topic-output-v1' });
    });
  }
  private upgradeIngestTimers(): void {
    type LegacyFlow = Flow & { definition: Flow['definition'] & { intervalSeconds?: number } };
    this.transaction(() => {
      for (const flow of this.all<LegacyFlow>('Flow')) {
        const { intervalSeconds, ...definition } = flow.definition;
        const ingest = definition.stages[0];
        if (intervalSeconds === undefined && ingest.ingestIntervalSeconds !== undefined) continue;
        ingest.ingestIntervalSeconds ??= intervalSeconds ?? 0;
        this.save('Flow', { ...flow, revision: flow.revision + 1, definition });
      }
    });
  }
  private upgradeStarterFlow(): void {
    if (this.all<{ id: string }>('Migration').some(marker => marker.id === 'gmail-fanout-v2')) return;
    this.transaction(() => {
      for (const flow of this.all<Flow>('Flow')) {
        const ingest = flow.definition.stages[0], runner = this.get<Runner>('Runner', ingest.runnerId);
        if (runner.versions[0].definition.source !== legacyGmailSource) continue;
        ingest.ingestIntervalSeconds = 0; flow.definition.enabled = false; flow.revision++;
        if (runner.publishedVersion === null && runner.versions.length === 1 && flow.definition.stages.length === 5
          && !this.items(['queued', 'running'], flow.id).length) {
          const definition = { ...runner.versions[0].definition, name: 'List Gmail messages', source: gmailSource, connections: [] };
          runner.versions.push({ version: 2, definition, hash: this.hash(definition), image: null });
          runner.name = definition.name; runner.revision++; this.save('Runner', runner);
          ingest.name = 'List messages';
          const read = this.createRunner({ name: 'Read Gmail message', description: 'Fetch one listed message, with an independent queue and retry.',
            source: gmailReadSource, timeoutMs: 30000, connections: [] });
          const { ingestIntervalSeconds: _timer, ...downstream } = ingest;
          const stage: FlowStage = { ...downstream, id: randomUUID(), name: 'Read email', runnerId: read.id,
            settings: {}, connectionId: null, x: 230, next: ingest.next };
          ingest.next = stage.id;
          flow.definition.stages.splice(1, 0, stage);
          flow.definition.stages.forEach((stage, index) => { stage.x = index * 230; });
        }
        this.save('Flow', flow);
      }
      this.save('Migration', { id: 'gmail-fanout-v2' });
    });
  }
  private upgradeGmailIndex(): void {
    if (this.all<{ id: string }>('Migration').some(marker => marker.id === 'gmail-oldest-index-v1')) return;
    this.transaction(() => {
      for (const runner of this.all<Runner>('Runner')) {
        const latest = runner.versions.at(-1)!;
        if (![gmailSource, legacyGmailListSource].includes(latest.definition.source)) continue;
        const definition: RunnerDefinition = { ...latest.definition, source: gmailIndexedSource,
          ingestMode: 'indexed', timeoutMs: Math.max(latest.definition.timeoutMs, 120000) };
        runner.versions.push({ version: latest.version + 1, definition, hash: this.hash(definition), image: null });
        runner.revision++; this.save('Runner', runner);
        for (const flow of this.all<Flow>('Flow')) {
          const ingest = flow.definition.stages[0];
          if (ingest.runnerId !== runner.id) continue;
          ingest.settings.lookbackDays = 14; ingest.settings.batchSize = 10;
          this.save('Flow', { ...flow, revision: flow.revision + 1 });
        }
      }
      this.save('Migration', { id: 'gmail-oldest-index-v1' });
    });
  }
  private upgradeGmailTitles(): void {
    if (this.all<{ id: string }>('Migration').some(marker => marker.id === 'gmail-list-titles-v1')) return;
    this.transaction(() => {
      for (const runner of this.all<Runner>('Runner')) {
        const latest = runner.versions.at(-1)!;
        if (latest.definition.source !== legacyGmailListSource) continue;
        const definition = { ...latest.definition, source: gmailSource };
        runner.versions.push({ version: latest.version + 1, definition, hash: this.hash(definition), image: null });
        runner.revision++; this.save('Runner', runner);
      }
      this.save('Migration', { id: 'gmail-list-titles-v1' });
    });
  }
  private bindings(version: RunnerVersion, stage?: FlowStage): RunnerConnection[] {
    return this.connectionBindings(version.definition.connections, stage?.connectionId);
  }
  private connectionBindings(connections: RunnerConnection[] | undefined, legacyConnectionId?: string | null): RunnerConnection[] {
    return connections ?? (legacyConnectionId ? [{ connectionId: legacyConnectionId, parameter: 'connection' }] : []);
  }
  prepareDocumentCreation(connectionId: string): void {
    this.transaction(() => {
      for (const flow of this.all<Flow>('Flow')) {
        for (const stage of flow.definition.stages) {
          if (!stage.topicTypeId || stage.name.toLowerCase() !== 'document creation') continue;
          if (this.store.getDocument({ kind: 'TopicType', id: stage.topicTypeId })?.spec.label !== 'Email') continue;
          const runner = this.get<Runner>('Runner', stage.runnerId), latest = runner.versions.at(-1)!;
          if (latest.definition.documentCreation === 'connection'
            && latest.definition.connections?.some(binding => binding.connectionId === connectionId)) continue;
          if (latest.definition.source !== passThroughSource || latest.definition.connections?.length) {
            throw new FlowError(409, 'Document Creation has custom code or bindings. Preserve it and configure a new draft explicitly.');
          }
          const definition: RunnerDefinition = { ...latest.definition, source: documentCreationSource,
            documentCreation: 'connection', connections: [{ connectionId, parameter: WORKING_MEMORY_RUNNER_PARAMETER }] };
          runner.versions.push({ version: latest.version + 1, definition, hash: this.hash(definition), image: null });
          this.save('Runner', runner);
        }
      }
    });
  }
  connectionExecutionValid(jobId: string, token: string, connectionId: string, test: boolean): boolean {
    // Project only lease metadata and bindings, not item payloads or Runner source.
    const row = this.store.db.prepare(`SELECT json_extract(body,'$.state') AS state,
      json_extract(body,?) AS token, json_extract(body,'$.deadline') AS deadline,
      json_extract(body,?) AS runnerId, json_extract(body,'$.version') AS version,
      json_extract(body,'$.executionStage.connectionId') AS connectionId
      FROM flow_platform WHERE kind=? AND id=?`).get(
      test ? '$.tokenHash' : '$.leaseToken', test ? '$.runnerId' : '$.executionStage.runnerId', test ? 'Test' : 'Item', jobId,
    );
    if (!row || row.state !== 'running' || row.token !== this.hash(token)
      || typeof row.deadline !== 'number' || row.deadline <= this.clock() || typeof row.runnerId !== 'string'
      || typeof row.version !== 'number') return false;
    const version = this.store.db.prepare(`SELECT json_extract(version.value,'$.definition.connections') AS connections
      FROM resources, json_each(resources.status,'$.versions') AS version
      WHERE resources.kind='Runner' AND resources.id=? AND resources.deleted_at IS NULL
        AND json_extract(version.value,'$.version')=?`).get(row.runnerId, row.version);
    if (!version) return false;
    const connections = version.connections === null ? undefined
      : runnerDefinitionSchema.shape.connections.parse(JSON.parse(String(version.connections)));
    return this.connectionBindings(connections, !test && typeof row.connectionId === 'string' ? row.connectionId : undefined)
      .some(binding => binding.connectionId === connectionId);
  }
  connectionExecution(jobId: string, token: string, connectionId: string, test: boolean, testSourceId?: string):
    { deadline: number; receipt: string; sourceId: string; topicTypeId: string | null; legacyTopicCreation: boolean } {
    let version: RunnerVersion | undefined, stage: FlowStage | undefined;
    let legacyTopicCreation = false;
    let deadline: number, receipt: string, sourceId: string;
    if (test) {
      const execution = this.get<{ state: string; tokenHash: string; runnerId: string; version: number; deadline: number }>('Test', jobId);
      if (execution.state !== 'running' || execution.tokenHash !== this.hash(token)) throw new FlowError(401, 'Invalid runner test lease.');
      version = this.get<Runner>('Runner', execution.runnerId).versions.find(version => version.version === execution.version);
      deadline = execution.deadline; sourceId = testSourceId ?? jobId;
      receipt = `test:${execution.runnerId}:${sourceId}`;
    } else {
      const item = this.get<StoredItem>('Item', jobId);
      legacyTopicCreation = item.legacyTopicCreation === true;
      if (item.state !== 'running' || item.leaseToken !== this.hash(token)) throw new FlowError(401, 'Invalid runner execution lease.');
      stage = item.executionStage;
      if (!stage) throw new FlowError(409, 'Runner execution has no captured stage.');
      version = this.get<Runner>('Runner', stage.runnerId).versions.find(version => version.version === item.version);
      deadline = item.deadline ?? 0; sourceId = String(item.payload.sourceId ?? item.id);
      receipt = `${item.flowId}:${stage.id}:${sourceId}`;
    }
    if (deadline <= this.clock()) throw new FlowError(401, 'Runner execution lease expired.');
    if (!version || !this.bindings(version, stage).some(binding => binding.connectionId === connectionId)) {
      throw new FlowError(403, 'This execution is not bound to the Working Memory connection.');
    }
    return { deadline, receipt, sourceId, topicTypeId: stage?.topicTypeId ?? null, legacyTopicCreation };
  }
  private inspectGmailActivation(flowId: string): FlowSnapshot {
    const snapshot = this.snapshot({ flowId }), flow = snapshot.flows.find(flow => flow.id === flowId)!;
    const template = (version: RunnerVersion): NonNullable<FlowSnapshot['gmailActivation']>['stages'][number]['versions'][number]['template'] => {
      const source = version.definition.source;
      if (source === gmailIndexedSource && version.definition.ingestMode === 'indexed') return 'indexed-subject-list';
      if (source === gmailSource && version.definition.ingestMode !== 'indexed') return 'subject-list';
      if (source === legacyGmailListSource) return 'ids-only-list';
      if (source === legacyGmailSource) return 'full-body-list';
      if (source === gmailReadSource) return 'read-email';
      if (source === passThroughSource) return 'pass-through';
      return 'custom';
    };
    snapshot.gmailActivation = { flowRevision: flow.revision, paused: !flow.definition.enabled,
      stages: flow.definition.stages.map(stage => {
        const runner = snapshot.runners.find(runner => runner.id === stage.runnerId)!;
        return { id: stage.id, runnerId: runner.id, runnerRevision: runner.revision, publishedVersion: runner.publishedVersion,
          versions: runner.versions.map(version => ({ version: version.version, hash: version.hash, image: version.image,
            hashMatchesDefinition: version.hash === this.hash(version.definition), template: template(version) })) };
      }) };
    return snapshot;
  }
  private activateGmail(operation: Extract<FlowOperation, { action: 'gmail-activate' }>): void {
    this.transaction(() => {
      const flow = this.get<Flow>('Flow', operation.flowId), stages = flow.definition.stages;
      if (flow.definition.enabled) throw new FlowError(409, 'Pause this flow before activating Gmail ingestion.');
      const runnerIds = new Set(stages.map(stage => stage.runnerId));
      if (this.items(['running'], flow.id).length
        || this.queues.inspect().some(entry => entry.state === 'running' && entry.key.startsWith(`stage:${flow.id}:`))
        || this.all<{ runnerId: string; state: string }>('Test')
        .some(test => test.state === 'running' && runnerIds.has(test.runnerId))) {
        throw new FlowError(409, 'Wait for executing flow items and runner tests to finish before activation.');
      }
      const list = stages.find(stage => stage.id === operation.listStageId);
      const read = stages.find(stage => stage.id === operation.readStageId);
      const dedup = stages.find(stage => stage.id === operation.dedupStageId);
      if (!list || !read || !dedup || new Set([list.id, read.id, dedup.id]).size !== 3
        || new Set([list.runnerId, read.runnerId, dedup.runnerId]).size !== 3 || stages[0] !== list) {
        throw new FlowError(409, 'Select the existing ingest, Read email and Deduplication stages.');
      }
      const legacy = stages[1] === read && stages[2] === dedup && list.next === read.id && read.next === dedup.id;
      const activated = stages[1] === dedup && stages[2] === read && list.next === dedup.id && dedup.next === read.id
        && dedup.deduplicateBySourceId === true;
      const downstream = legacy ? dedup.next : read.next;
      if ((!legacy && !activated) || !downstream || [list.id, read.id, dedup.id].includes(downstream)
        || !stages.some(stage => stage.id === downstream)
        || stages.slice(3).some(stage => [list.id, read.id, dedup.id].includes(stage.next ?? ''))
        || legacy && (list.deduplicateBySourceId || read.deduplicateBySourceId || dedup.deduplicateBySourceId)
        || list.topicTypeId || read.topicTypeId || dedup.topicTypeId) {
        throw new FlowError(409, 'This is not the supported pass-through Gmail topology. Custom graphs require an authored migration.');
      }
      const listingRunner = this.get<Runner>('Runner', list.runnerId);
      const readRunner = this.get<Runner>('Runner', read.runnerId), dedupRunner = this.get<Runner>('Runner', dedup.runnerId);
      const verified = (runner: Runner, expected: { version: number; hash: string }, source: string) => {
        const version = runner.versions.find(version => version.version === expected.version);
        if (!version || version.hash !== expected.hash || version.hash !== this.hash(version.definition)
          || version.definition.source !== source) throw new FlowError(409, 'Reviewed runner version or template changed. Inspect activation again.');
        return version;
      };
      const listing = verified(listingRunner, operation.listing, gmailIndexedSource);
      const reading = verified(readRunner, operation.read, gmailReadSource);
      verified(dedupRunner, operation.dedup, passThroughSource);
      if (listing.definition.ingestMode !== 'indexed' || listing.image !== operation.listing.image
        || readRunner.publishedVersion !== reading.version || dedupRunner.publishedVersion !== operation.dedup.version) {
        throw new FlowError(409, 'Stage the reviewed indexed listing image and retain the reviewed Read/Dedup published versions.');
      }
      const gmail = (version: RunnerVersion, stage: FlowStage) =>
        this.bindings(version, stage).find(binding => binding.parameter === 'gmail')?.connectionId;
      if (!gmail(listing, list) || gmail(listing, list) !== gmail(reading, read)) {
        throw new FlowError(409, 'Listing and Read email must use the same canonical Gmail connection.');
      }
      const previousListing = listingRunner.versions.find(version => version.version === listingRunner.publishedVersion);
      if (previousListing && !(previousListing.definition.source === legacyGmailListSource
        || previousListing.definition.source === gmailSource && previousListing.definition.ingestMode !== 'indexed'
        || previousListing.definition.source === gmailIndexedSource && previousListing.definition.ingestMode === 'indexed')) {
        throw new FlowError(409, 'The published listing is custom or unsupported. Review an authored upgrade instead of replacing it through this activation.');
      }
      if (previousListing && JSON.stringify(this.bindings(previousListing, list)) !== JSON.stringify(this.bindings(listing, list))) {
        throw new FlowError(409, 'Activation must preserve the listing account bindings and queue resources.');
      }
      ingestIndexSettingsSchema.parse(list.settings);
      if (activated) {
        if (listingRunner.publishedVersion !== listing.version
          || this.store.db.prepare(`SELECT 1 FROM flow_receipts r WHERE r.flow_id=? AND r.stage_id=?
            AND NOT EXISTS(SELECT 1 FROM flow_receipts d WHERE d.flow_id=r.flow_id AND d.stage_id=? AND d.source_id=r.source_id)`)
            .get(flow.id, read.id, dedup.id)) throw new FlowError(409, 'Activation state changed. Inspect it again.');
        return;
      }
      if (flow.revision !== operation.revision || listingRunner.revision !== operation.listing.runnerRevision) {
        throw new FlowError(409, 'Flow or listing runner changed. Inspect activation again.');
      }
      if (listingRunner.publishedVersion !== listing.version && (stages.slice(1).some(stage => stage.runnerId === listingRunner.id)
        || this.all<Flow>('Flow').some(other => other.id !== flow.id && other.definition.stages.some(stage => stage.runnerId === listingRunner.id)))) {
        throw new FlowError(409, 'The listing runner is shared with another stage or flow; do not publish it through this activation.');
      }
      for (const item of this.items(['queued', 'quarantined'], flow.id)) {
        if (item.stageId === dedup.id) {
          const capturedVersion = item.version === null ? undefined : dedupRunner.versions.find(version => version.version === item.version);
          if (item.executionStage && (item.executionStage.id !== dedup.id || item.executionStage.runnerId !== dedup.runnerId
              || item.executionStage.next !== downstream || item.executionStage.deduplicateBySourceId)
            || item.version !== null && (!capturedVersion || capturedVersion.definition.source !== passThroughSource
              || capturedVersion.hash !== this.hash(capturedVersion.definition))) {
            throw new FlowError(409, 'An existing Dedup item has a custom captured route. Inspect it before activation.');
          }
          item.executionStage ??= { ...dedup };
          this.save('Item', item);
        } else if (item.stageId === list.id && item.indexScan) {
          const capturedVersion = listingRunner.versions.find(version => version.version === (item.indexRunnerVersion ?? item.version));
          if (!item.executionStage || item.executionStage.id !== list.id || item.executionStage.runnerId !== list.runnerId
            || item.executionStage.next !== read.id || !capturedVersion || capturedVersion.definition.source !== gmailIndexedSource
            || capturedVersion.definition.ingestMode !== 'indexed' || capturedVersion.hash !== this.hash(capturedVersion.definition)
            || JSON.stringify(this.bindings(capturedVersion, item.executionStage)) !== JSON.stringify(this.bindings(listing, list))) {
            throw new FlowError(409, 'An existing ingest scan has custom captured code or routing.');
          }
          item.executionStage = { ...item.executionStage, next: dedup.id };
          this.save('Item', item);
        }
      }
      this.store.db.prepare(`INSERT OR IGNORE INTO flow_receipts(flow_id,stage_id,source_id)
        SELECT flow_id,?,source_id FROM flow_receipts WHERE flow_id=? AND stage_id=?`).run(dedup.id, flow.id, read.id);
      const checkpoint = this.all<{ id: string; acceptedCount: number }>('IngestCheckpoint').find(checkpoint => checkpoint.id === flow.id);
      const count = Number(this.store.db.prepare('SELECT COUNT(*) AS count FROM flow_receipts WHERE flow_id=? AND stage_id=?').get(flow.id, dedup.id)!.count);
      if (checkpoint) {
        if (checkpoint.acceptedCount > count) throw new FlowError(409, 'Checkpoint exceeds durable acceptance receipts; inspect before activation.');
        this.save('IngestCheckpoint', { ...checkpoint, acceptedCount: count });
      }
      list.next = dedup.id; dedup.next = read.id; dedup.deduplicateBySourceId = true; read.next = downstream;
      stages.splice(1, 2, dedup, read);
      this.save('Flow', { ...flow, revision: flow.revision + 1 }, true);
      if (listingRunner.publishedVersion !== listing.version) {
        listingRunner.publishedVersion = listing.version; listingRunner.revision++; this.save('Runner', listingRunner);
      }
    });
  }
  private resources(flow: Flow, stage: FlowStage, version?: RunnerVersion): ExecutionQueueResource[] {
    return [{ key: `stage:${flow.id}:${stage.id}`, concurrency: stage.concurrency, minIntervalMs: 0 },
      ...this.connectionResources(version ? this.bindings(version, stage) : [])];
  }
  private connectionResources(bindings: RunnerConnection[]): ExecutionQueueResource[] {
    return [...new Set(bindings.map(binding => binding.connectionId))].map(id => {
      const queue = this.get<ConnectionQueue>('Connection', id);
      return { key: `connection:${id}`, concurrency: queue.concurrency, minIntervalMs: queue.minIntervalMs };
    });
  }
  private prepareQueues(): void {
    for (const test of this.all<{ id: string; state: string; deadline: number }>('Test')) {
      if (['queued', 'running'].includes(test.state) && test.deadline <= this.clock()) {
        this.queues.finish(test.id, 'cancelled'); this.save('Test', { ...test, state: 'expired' });
      }
    }
    for (const item of this.items(['queued', 'running'])) {
      const flow = this.get<Flow>('Flow', item.flowId);
      const stage = item.executionStage && (item.state === 'running' || item.indexScan || item.legacyTopicCreation)
        ? item.executionStage : flow.definition.stages.find(stage => stage.id === item.stageId);
      if (!stage) throw new FlowError(409, 'Queued stage was removed.');
      const runner = this.get<Runner>('Runner', stage.runnerId);
      const version = runner.versions.find(version => version.version === (item.state === 'running' ? item.version
        : item.legacyTopicCreation ? item.version ?? runner.publishedVersion : item.indexRunnerVersion ?? runner.publishedVersion));
      const resources = this.resources(flow, stage, version);
      this.queues.enqueue(item.id, resources, item.createdAt, item.deadline ?? 0);
      if (item.state === 'running') this.queues.restore(item.id, resources, item.startedAt ?? item.createdAt, item.deadline ?? 0);
    }
  }
  private eligibleQueueJobs(scope?: { flowId: string; stageId: string }): Set<string> {
    const flows = new Map(this.all<Flow>('Flow').map(flow => [flow.id, flow]));
    return new Set([
      ...this.items(['queued']).filter(item => {
        const flow = flows.get(item.flowId);
        const stage = flow?.definition.stages.find(stage => stage.id === item.stageId);
        return flow?.definition.enabled && stage && stage.enabled !== false
          || item.manualIngestBatch && item.indexScan && item.stageId === flow?.definition.stages[0].id
          || scope && item.flowId === scope.flowId && item.stageId === scope.stageId;
      }).map(item => item.id),
      ...this.all<{ id: string; state: string }>('Test').filter(test => test.state === 'queued').map(test => test.id),
    ]);
  }
  private queueReferences(items: StoredItem[]): Map<string, FlowDocumentReference> {
    const candidates: Array<{ itemId: string; id?: string; kind?: string; receipt?: string }> = [];
    for (const item of items) {
      if (typeof item.payload.sourceId === 'string' && item.payload.sourceId.trim()) {
        candidates.push({ itemId: item.id, receipt: `${item.flowId}:${item.stageId}:${item.payload.sourceId}` });
      }
      if (item.executionStage && Object.hasOwn(item.executionStage.settings, 'outputProjection')) {
        const reference = outputProjectionSchema.parse(item.executionStage.settings.outputProjection).reference;
        if (reference && documentIdSchema.safeParse(item.payload[reference.idField]).success) {
          candidates.push({ itemId: item.id, id: String(item.payload[reference.idField]), kind: reference.kind });
        }
      }
      if (documentIdSchema.safeParse(item.payload.topicId).success) {
        candidates.push({ itemId: item.id, id: String(item.payload.topicId), kind: 'Topic' });
      }
    }
    const references = new Map<string, Map<string, FlowDocumentReference>>();
    const rows = this.store.db.prepare(`SELECT json_extract(c.value,'$.itemId') AS item_id,
      r.id,r.kind,json_extract(r.spec,'$.title') AS title
      FROM json_each(?) c JOIN resources r ON
        (r.id=json_extract(c.value,'$.id') AND r.kind=json_extract(c.value,'$.kind'))
        OR (json_extract(c.value,'$.receipt') IS NOT NULL AND
          (json_extract(r.labels,'$."wm.flowReceipt"')=json_extract(c.value,'$.receipt')
            OR json_extract(r.labels,'$."wm.runnerReceipt"')=json_extract(c.value,'$.receipt')))
      WHERE r.deleted_at IS NULL`).all(JSON.stringify(candidates));
    for (const row of rows) {
      const kind = String(row.kind), id = String(row.id), itemId = String(row.item_id);
      if (!documentIdSchema.safeParse(id).success || documentPermissionCategory(kind) !== 'content') continue;
      const matches = references.get(itemId) ?? new Map<string, FlowDocumentReference>();
      matches.set(id, { kind, id, ...(typeof row.title === 'string' ? { title: row.title } : {}) });
      references.set(itemId, matches);
    }
    return new Map([...references].filter(([, matches]) => matches.size === 1)
      .map(([itemId, matches]) => [itemId, [...matches.values()][0]]));
  }
  private publicItems(items: StoredItem[]): FlowItem[] {
    const references = this.queueReferences(items);
    return items.map(({ leaseToken: _token, deadline: _deadline, executionStage: _stage, indexScan: _scan,
      indexRunnerVersion: _version, manualIngestBatch: _manual, legacyTopicCreation: _legacy,
      documentReference: _reference, ...item }) => ({
        ...item, ...(references.has(item.id) ? { documentReference: references.get(item.id)! } : {}),
      }));
  }
  snapshot(selection?: { flowId?: string; stageId?: string; offset?: number; deadLetterQueue?: 'Duplicates'; completed?: boolean }): FlowSnapshot {
    this.prepareQueues();
    const selectedFlow = selection?.flowId ? this.get<Flow>('Flow', selection.flowId) : undefined;
    const selectedStage = selection?.stageId ?? selectedFlow?.definition.stages[0].id;
    if (selection?.stageId && !selectedFlow?.definition.stages.some(stage => stage.id === selection.stageId)) {
      throw new FlowError(400, 'Select a stage belonging to this flow.');
    }
    const activity = selectedFlow ? this.store.db.prepare(`SELECT COUNT(*) AS count FROM flow_platform WHERE kind='Item'
      AND json_extract(body,'$.flowId')=? AND json_extract(body,'$.state')='running'`).get(selectedFlow.id) : undefined;
    const connectionCounts = new Map(this.store.db.prepare(`SELECT q.queue_key,COUNT(*) AS total,
      SUM(CASE WHEN json_extract(i.body,'$.flowId')=? THEN 1 ELSE 0 END) AS scoped
      FROM execution_queue_entries q LEFT JOIN flow_platform i ON i.kind='Item' AND i.id=q.job_id
      WHERE q.state='running' AND q.queue_key LIKE 'connection:%' GROUP BY q.queue_key`)
      .all(selectedFlow?.id ?? '').map(row => [String(row.queue_key), { total: Number(row.total), scoped: Number(row.scoped) }]));
    const connections = this.all<ConnectionQueue>('Connection');
    const runners = this.all<Runner>('Runner');
    const runnerCounts = new Map(this.store.db.prepare(`SELECT json_extract(body,'$.executionStage.runnerId') AS runner_id,
      SUM(CASE WHEN json_extract(body,'$.state')='running' THEN 1 ELSE 0 END) AS executing,
      SUM(CASE WHEN json_extract(body,'$.state')='succeeded' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN json_extract(body,'$.state')='quarantined' THEN 1 ELSE 0 END) AS errors
      FROM flow_platform WHERE kind='Item' AND json_extract(body,'$.startedAt') IS NOT NULL
      GROUP BY runner_id`).all().map(row => [String(row.runner_id), {
        currentlyExecuting: Number(row.executing), completed: Number(row.completed), errors: Number(row.errors),
      }]));
    return { flows: this.all<Flow>('Flow'), runners,
      ingestCheckpoint: selectedFlow
        ? this.all<{ id: string; acceptedCount: number; lastSourceId?: string; lastSortAt?: number }>('IngestCheckpoint').find(checkpoint => checkpoint.id === selectedFlow.id) ?? null
        : null,
      flowActivity: activity ? { currentlyExecuting: Number(activity.count) } : null,
      runnerActivity: runners.map(runner => ({ id: runner.id,
        ...(runnerCounts.get(runner.id) ?? { currentlyExecuting: 0, completed: 0, errors: 0 }) })),
      connectionActivity: connections.map(connection => ({ id: connection.id, name: connection.name,
        totalExecuting: connectionCounts.get(`connection:${connection.id}`)?.total ?? 0,
        flowExecuting: connectionCounts.get(`connection:${connection.id}`)?.scoped ?? 0, concurrency: connection.concurrency })),
      connections, queues: this.queues.inspect(),
      items: this.publicItems(this.items(selection?.deadLetterQueue ? ['duplicate'] : selection?.completed ? ['succeeded']
        : selectedStage ? ['queued', 'running', 'quarantined'] : ['queued', 'running', 'quarantined', 'succeeded'],
        selection?.flowId, selectedStage, selectedStage ? 50 : 500, selection?.offset ?? 0)),
      stageCounts: this.store.db.prepare(`SELECT json_extract(body,'$.flowId') AS flow_id,
        json_extract(body,'$.stageId') AS stage_id,json_extract(body,'$.state') AS state,COUNT(*) AS count
        FROM flow_platform WHERE kind='Item' AND json_extract(body,'$.state') IN ('queued','running','quarantined','duplicate')
        GROUP BY flow_id,stage_id,state`).all()
        .map(row => ({ flowId: String(row.flow_id), stageId: String(row.stage_id), state: String(row.state), count: Number(row.count) })),
      topicTypes: this.store.listDocuments({ kind: 'TopicType', limit: 1000 })
        .map(type => ({ id: type.metadata.id, label: String(type.spec.label) })) };
  }
  private enqueue(flow: Flow): void {
    const stage = flow.definition.stages[0];
    if (this.items(['queued', 'running'], flow.id, stage.id).length) return;
    const runner = this.get<Runner>('Runner', stage.runnerId);
    const indexed = runner.versions.find(version => version.version === runner.publishedVersion)?.definition.ingestMode === 'indexed';
    if (indexed && this.items(['quarantined'], flow.id, stage.id).length) return;
    const cursor = this.all<{ id: string; value: string | null }>('Cursor').find(cursor => cursor.id === flow.id);
    this.save('Item', { id: randomUUID(), flowId: flow.id, stageId: stage.id, payload: { pageToken: cursor?.value ?? null },
      runId: randomUUID(), state: 'queued', version: null, image: null, error: null, logs: '', bugId: null,
      createdAt: this.clock() });
    this.save('Tick', { id: flow.id, at: this.clock() });
  }
  private prepareIndexedItem(item: StoredItem, flow: Flow, stage: FlowStage, version: RunnerVersion): void {
    if (stage.id !== flow.definition.stages[0].id || !stage.next) throw new FlowError(409, 'Indexed ingestion requires an ingest stage with a downstream queue.');
    if (!item.indexScan) {
      const settings = ingestIndexSettingsSchema.parse(stage.settings), now = this.clock();
      item.indexScan = { id: randomUUID(), windowStart: Math.max(0, now - settings.lookbackDays * 86400000),
        windowEnd: now, query: settings.query, batchSize: settings.batchSize, pageSize: settings.pageSize, pageToken: null };
      this.store.db.prepare('DELETE FROM flow_ingest_index WHERE flow_id=? AND stage_id=? AND sort_at<?')
        .run(flow.id, stage.id, item.indexScan.windowStart);
      this.store.db.prepare(`DELETE FROM flow_platform WHERE kind='IngestPage'
        AND json_extract(body,'$.flowId')=? AND json_extract(body,'$.stageId')=?`).run(flow.id, stage.id);
    }
    item.indexRunnerVersion = version.version; item.executionStage = stage;
    item.flowRevision ??= flow.revision;
    item.payload = { indexScan: item.indexScan };
    this.save('Item', item);
  }
  private report(flow: Flow, stageId: string, description: string, item?: StoredItem): string {
    const stage = item?.executionStage ?? flow.definition.stages.find(stage => stage.id === stageId);
    if (!stage) throw new FlowError(404, 'Stage not found.');
    const runner = this.get<Runner>('Runner', stage.runnerId);
    const version = runner.versions.find(version => version.version === (item?.version ?? runner.publishedVersion));
    const connections = version ? this.bindings(version, stage) : [];
    const body = `## Pipeline bug\n\n${description}\n\nFlow: ${flow.definition.name} (${flow.id})\n\n`
      + `Stage: ${stage.name} (${stageId})\n\nRunner: ${stage.runnerId}\n\n`
      + `Connections: ${connections.map(binding => `${binding.parameter} (${binding.connectionId})`).join(', ') || 'None'}\n\n`
      + (item ? `Item: ${item.id}\n\nRun: ${item.runId}\n\nVersion: ${item.version ?? 'not started'}\n\nImage: ${item.image ?? 'not started'}\n\n`
        + `Flow revision: ${item.flowRevision ?? flow.revision}\n\n`
        + `Error: ${item.error ?? 'User-reported issue'}\n\n## Runner logs (sanitized)\n\n\`\`\`text\n${item.logs}\n\`\`\`\n\n` : '')
      + 'Item payloads and connection credentials are excluded. Inspect the stage in Flows for authorized item details.';
    return this.store.createDocument({ kind: 'Topic',
      spec: validateSpec('Topic', { title: `Flow bug: ${flow.definition.name} / ${stage.name}`.slice(0, 120),
        body, topicType: this.type('Bug', 'bug'), workstreams: [this.inbox()] }),
      status: defaultStatus('Topic') }).metadata.id;
  }
  private quarantine(item: StoredItem, error: string): void {
    item.state = 'quarantined'; item.error = error; item.completedAt = this.clock(); delete item.leaseToken; delete item.deadline;
    this.transaction(() => {
      this.save('Item', item);
      this.queues.finish(item.id, 'quarantined');
    });
    const flow = this.get<Flow>('Flow', item.flowId);
    item.bugId = this.report(flow, item.stageId, 'Automatically quarantined processing failure.', item);
    this.save('Item', item);
  }
  claim(scope?: { flowId: string; stageId: string }): FlowLease | null {
    const now = this.clock();
    for (const item of this.items(['running', 'quarantined'])) {
      if (item.state === 'running' && (item.deadline ?? 0) <= now) {
        this.quarantine(item, 'Runner lease expired. Execution outcome may be uncertain; inspect before retrying.');
      } else if (item.state === 'quarantined' && !item.bugId) {
        item.bugId = this.report(this.get<Flow>('Flow', item.flowId), item.stageId, 'Quarantined processing failure.', item);
        this.save('Item', item);
      }
    }
    for (const flow of scope ? [] : this.all<Flow>('Flow')) {
      const tick = this.all<{ id: string; at: number }>('Tick').find(tick => tick.id === flow.id);
      const interval = flow.definition.stages[0].ingestIntervalSeconds ?? 0;
      if (flow.definition.enabled && flow.definition.stages[0].enabled !== false
        && interval > 0 && now - (tick?.at ?? 0) >= interval * 1000) this.enqueue(flow);
    }
    return this.transaction(() => {
      if (scope) {
        const flow = this.get<Flow>('Flow', scope.flowId);
        const stage = flow.definition.stages.find(stage => stage.id === scope.stageId);
        if (!stage) throw new FlowError(404, 'Stage not found in this flow.');
        const runner = this.get<Runner>('Runner', stage.runnerId);
        if (!runner.versions.some(version => version.version === runner.publishedVersion && version.image)
          && !this.items(['queued'], flow.id, stage.id).some(item => item.legacyTopicCreation && item.image)) {
          throw new FlowError(409, 'Build and publish this stage runner before processing.');
        }
        if (stage.id === flow.definition.stages[0].id) this.enqueue(flow);
      }
      this.prepareQueues();
      const eligible = this.eligibleQueueJobs(scope);
      const items = this.items(['queued', 'running']);
      for (const item of items) {
        if (item.state !== 'queued' || !eligible.has(item.id)) continue;
        if (scope && (item.flowId !== scope.flowId || item.stageId !== scope.stageId)) continue;
        const flow = this.get<Flow>('Flow', item.flowId);
        let stage = (item.indexScan || item.legacyTopicCreation) && item.executionStage
          ? item.executionStage : flow.definition.stages.find(stage => stage.id === item.stageId);
        if (!stage) throw new FlowError(409, 'Queued stage was removed.');
        // Already-read legacy Dedup jobs retain their captured downstream handoff.
        if (!item.indexScan && !item.legacyTopicCreation && stage.deduplicateBySourceId && item.executionStage
          && !item.executionStage.deduplicateBySourceId && item.executionStage.next !== stage.next) {
          if (item.executionStage.next && !flow.definition.stages.some(stage => stage.id === item.executionStage!.next)) {
            throw new FlowError(409, 'Captured downstream stage was removed. Inspect this item before retrying.');
          }
          stage = { ...stage, next: item.executionStage.next, deduplicateBySourceId: item.executionStage.deduplicateBySourceId };
        }
        const runner = this.get<Runner>('Runner', stage.runnerId);
        const version = runner.versions.find(version => version.version === (item.legacyTopicCreation
          ? item.version ?? runner.publishedVersion : item.indexRunnerVersion ?? runner.publishedVersion));
        if (!version?.image) continue;
        if (item.indexScan && version.definition.ingestMode !== 'indexed') throw new FlowError(409, 'Publish an indexed runner version to resume this scan.');
        if (version.definition.ingestMode === 'indexed') this.prepareIndexedItem(item, flow, stage, version);
        const deadline = now + version.definition.timeoutMs + 30000;
        if (!this.queues.acquire(item.id, this.resources(flow, stage, version), deadline, eligible)) continue;
        // A manual ingest authorizes its captured scan's pages, never downstream work.
        if (scope && item.indexScan) item.manualIngestBatch = true;
        const token = randomBytes(32).toString('hex');
        item.state = 'running'; item.version = version.version; item.image = version.image;
        item.executionStage = stage; item.flowRevision ??= flow.revision; item.startedAt = now;
        item.leaseToken = this.hash(token); item.deadline = now + version.definition.timeoutMs + 30000;
        this.save('Item', item);
        const { leaseToken: _token, executionStage: _stage, indexScan: _scan, indexRunnerVersion: _version,
          manualIngestBatch: _manual, legacyTopicCreation: _legacy, ...publicItem } = item;
        return { item: publicItem, token, stage, runner: version, deadline: item.deadline, connections: this.bindings(version, stage) };
      }
      if (scope) {
        const queued = this.items(['queued'], scope.flowId, scope.stageId).length;
        throw new FlowError(409, queued ? 'Stage or connection capacity is busy or throttled. Try again when available.'
          : 'No queued item is available in this stage. An ingest may already be running.');
      }
      return null;
    });
  }
  private complete(operation: Extract<FlowOperation, { action: 'complete' }>): void {
    const item = this.get<StoredItem>('Item', operation.id);
    const digest = this.hash(operation.token);
    if (item.state !== 'running' || !item.leaseToken
      || !timingSafeEqual(Buffer.from(digest), Buffer.from(item.leaseToken))) throw new FlowError(409, 'Stale or invalid execution lease.');
    if ((item.deadline ?? 0) <= this.clock()) { this.quarantine(item, 'Completion arrived after the lease expired.'); return; }
    item.logs = operation.logs;
    if (operation.error) { this.quarantine(item, operation.error); return; }
    const result = runnerOutputSchema.parse(operation.result);
    const flow = this.get<Flow>('Flow', item.flowId);
    const stage = item.executionStage ?? flow.definition.stages.find(stage => stage.id === item.stageId)!;
    if (result.indexPage) {
      if (!item.indexScan || result.items.length) throw new FlowError(400, 'Index pages require a captured scan and no direct output items.');
      const scan = ingestScanSchema.parse(item.indexScan), page = result.indexPage;
      if (page.scanId !== scan.id || page.nextPageToken && page.nextPageToken === scan.pageToken) {
        throw new FlowError(409, 'Index page does not advance this scan.');
      }
      if (page.restart && (!scan.pageToken || page.entries.length || page.nextPageToken || (scan.restartCount ?? 0) >= 3)) {
        throw new FlowError(400, 'Invalid index scan restart request.');
      }
      this.transaction(() => {
        if (page.nextPageToken && this.store.db.prepare("SELECT 1 FROM flow_platform WHERE kind='IngestPage' AND id=?")
          .get(`${scan.id}:${this.hash(page.nextPageToken)}`)) throw new FlowError(409, 'Gmail returned a repeated scan page token.');
        this.save('IngestPage', { id: `${scan.id}:${this.hash(scan.pageToken ?? '')}`, flowId: flow.id, stageId: stage.id });
        const waiting = stage.next ? this.items(['queued', 'quarantined'], flow.id, stage.next) : [];
        const next = flow.definition.stages.find(candidate => candidate.id === stage.next);
        const deduplicate = stage.deduplicateBySourceId || next?.deduplicateBySourceId;
        if (next?.deduplicateBySourceId && next.next) {
          waiting.push(...this.items(['queued', 'quarantined'], flow.id, next.next));
        }
        for (const entry of page.entries) {
          if (entry.sortAt < scan.windowStart || entry.sortAt > scan.windowEnd) throw new FlowError(400, 'Indexed message is outside the captured lookback.');
          if (deduplicate && (this.store.db.prepare('SELECT 1 FROM flow_receipts WHERE flow_id=? AND stage_id=? AND source_id=?')
            .get(flow.id, stage.next!, entry.sourceId) || this.store.db.prepare(
              'SELECT 1 FROM flow_ingest_index WHERE flow_id=? AND stage_id=? AND source_id=? AND scan_id=?')
              .get(flow.id, stage.id, entry.sourceId, scan.id))) {
            this.routeDuplicate(item, next?.deduplicateBySourceId ? next.id : stage.id, entry.payload);
          }
          this.store.db.prepare(`INSERT INTO flow_ingest_index VALUES(?,?,?,?,?,?)
            ON CONFLICT(flow_id,stage_id,source_id) DO UPDATE SET scan_id=excluded.scan_id,
            sort_at=excluded.sort_at,payload_json=excluded.payload_json`)
            .run(flow.id, stage.id, entry.sourceId, scan.id, entry.sortAt, JSON.stringify(entry.payload));
          for (const queued of waiting.filter(queued => queued.payload.sourceId === entry.sourceId)) {
            queued.payload = { ...queued.payload, ...entry.payload };
            this.save('Item', queued);
          }
        }
        if (page.nextPageToken || page.restart) {
          const nextScan = page.restart
            ? { ...scan, id: randomUUID(), pageToken: null, restartCount: (scan.restartCount ?? 0) + 1 }
            : { ...scan, pageToken: page.nextPageToken };
          const continuation = { ...item, id: randomUUID(), state: 'queued' as const, leaseToken: undefined, deadline: undefined,
            startedAt: undefined, indexScan: nextScan, logs: '', error: null, bugId: null,
            payload: { indexScan: nextScan }, createdAt: this.clock() };
          this.save('Item', continuation);
          this.handoff(item, stage, []);
        } else {
          const selected = this.store.db.prepare(`SELECT source_id,sort_at,payload_json FROM flow_ingest_index i
            WHERE flow_id=? AND stage_id=? AND scan_id=? AND (?=0 OR NOT EXISTS
            (SELECT 1 FROM flow_receipts r WHERE r.flow_id=i.flow_id AND r.stage_id=? AND r.source_id=i.source_id))
            ORDER BY sort_at,source_id LIMIT ?`).all(flow.id, stage.id, scan.id, deduplicate ? 1 : 0, stage.next!, scan.batchSize);
          this.handoff(item, stage, selected.map(row => JSON.parse(String(row.payload_json)) as Record<string, unknown>));
          const previous = this.all<{ id: string; acceptedCount: number; lastSourceId?: string; lastSortAt?: number }>('IngestCheckpoint').find(checkpoint => checkpoint.id === flow.id);
          const last = selected.at(-1);
          const accepted = this.store.db.prepare('SELECT COUNT(*) AS count FROM flow_receipts WHERE flow_id=? AND stage_id=?').get(flow.id, stage.next!);
          this.save('IngestCheckpoint', { ...previous, id: flow.id, scanId: scan.id, windowStart: scan.windowStart,
            windowEnd: scan.windowEnd, acceptedCount: Number(accepted?.count ?? 0),
            ...(last ? { lastSourceId: String(last.source_id), lastSortAt: Number(last.sort_at) } : {}) });
        }
      });
      return;
    }
    if (item.indexScan) throw new FlowError(400, 'Indexed runner must return an index page.');
    const captured = this.get<Runner>('Runner', stage.runnerId).versions.find(version => version.version === item.version);
    const outputs = result.items.map(payload => {
      const explicitCreation = captured?.definition.documentCreation === 'connection';
      if (!explicitCreation && (!item.legacyTopicCreation || !stage.topicTypeId)) return payload;
      const sourceId = String(payload.sourceId ?? item.id);
      const receipt = `${flow.id}:${stage.id}:${sourceId}`;
      const existing = this.store.db.prepare(`SELECT id FROM resources WHERE kind='Topic' AND
        json_extract(labels,'$."wm.flowReceipt"')=? LIMIT 1`).get(receipt);
      if (explicitCreation) {
        if (payload.sourceId !== item.payload.sourceId) throw new FlowError(409, 'Document Creation must preserve the captured sourceId.');
        if (!existing || payload.topicId !== existing.id || !this.store.getDocument({ kind: 'Topic', id: String(existing.id) })) {
          throw new FlowError(409, 'Document Creation must forward the topicId created through its Working Memory connection.');
        }
        return payload;
      }
      const topic = existing ? { metadata: { id: String(existing.id) } } : this.store.createDocument({
        kind: 'Topic', labels: { 'wm.flowReceipt': receipt },
        spec: validateSpec('Topic', { title: String(payload.title ?? 'Email').replace(/\s+/g, ' ').trim().slice(0, 120) || '(No subject)',
          body: String(payload.body ?? ''), topicType: stage.topicTypeId, workstreams: [this.inbox()] }),
        status: defaultStatus('Topic'),
      });
      return { ...payload, topicId: topic.metadata.id };
    });
    this.transaction(() => this.handoff(item, stage, outputs, result.nextCursor));
  }
  private routeDuplicate(origin: StoredItem, stageId: string, payload: Record<string, unknown>): void {
    const sourceId = String(payload.sourceId);
    const existing = this.store.db.prepare(`SELECT 1 FROM flow_platform WHERE kind='Item'
      AND json_extract(body,'$.state')='duplicate' AND json_extract(body,'$.flowId')=?
      AND json_extract(body,'$.stageId')=? AND json_extract(body,'$.runId')=?
      AND json_extract(body,'$.payload.sourceId')=?`).get(origin.flowId, stageId, origin.runId, sourceId);
    if (existing) return;
    const stage = this.get<Flow>('Flow', origin.flowId).definition.stages.find(stage => stage.id === stageId);
    const original = this.store.db.prepare(`SELECT id FROM flow_platform WHERE kind='Item'
      AND json_extract(body,'$.state')!='duplicate' AND json_extract(body,'$.flowId')=?
      AND json_extract(body,'$.stageId') IN (?,?) AND json_extract(body,'$.payload.sourceId')=?
      ORDER BY CASE WHEN json_extract(body,'$.stageId')=? THEN 0 ELSE 1 END,rowid LIMIT 1`)
      .get(origin.flowId, stageId, stage?.deduplicateBySourceId ? stage.next : stageId, sourceId, stageId);
    this.save('Item', { id: randomUUID(), flowId: origin.flowId, stageId, state: 'duplicate',
      deadLetterQueue: 'Duplicates', ...(original ? { duplicateOf: String(original.id) } : {}),
      payload, runId: origin.runId, flowRevision: origin.flowRevision, version: null, image: null,
      error: null, logs: 'Repeated source ID retained in Duplicates; not forwarded for processing.',
      bugId: null, createdAt: this.clock(), completedAt: this.clock() });
  }
  private handoff(item: StoredItem, stage: FlowStage, outputs: Record<string, unknown>[], nextCursor?: string | null): void {
      if (Object.hasOwn(stage.settings, 'outputProjection')) {
        const projection = outputProjectionSchema.parse(stage.settings.outputProjection);
        const reference = projection.reference;
        if (reference && (!getKind(reference.kind) || documentPermissionCategory(reference.kind) !== 'content')) {
          throw new FlowError(400, 'Output references must name a registered Content document kind.');
        }
        outputs = outputs.map(payload => {
          const projected: Record<string, unknown> = {};
          for (const { field, optional } of projection.fields) {
            if (!Object.hasOwn(payload, field) || payload[field] === undefined) {
              if (optional) continue;
              throw new FlowError(400, `Required output field "${field}" is missing.`);
            }
            projected[field] = payload[field];
          }
          for (const field of ['sourceId', 'topicId']) {
            if (Object.hasOwn(payload, field) && projected[field] !== payload[field]) {
              throw new FlowError(400, `Output projection must preserve ${field}.`);
            }
          }
          if (reference) {
            const id = documentIdSchema.safeParse(projected[reference.idField]);
            if (!id.success) throw new FlowError(400, 'Output reference ID must be a document UUID.');
            const existing = this.store.db.prepare('SELECT 1 FROM resources WHERE id=? AND kind=? AND deleted_at IS NULL')
              .get(id.data, reference.kind);
            if (!existing) throw new FlowError(409, 'Output reference must identify an existing document of the declared kind.');
          }
          return projected;
        });
      }
      const flow = this.get<Flow>('Flow', item.flowId);
      if (stage.id === flow.definition.stages[0].id && nextCursor !== undefined) {
        this.save('Cursor', { id: flow.id, value: nextCursor });
      }
      for (const payload of outputs) {
        if (!stage.next) continue;
        const sourceId = String(payload.sourceId ?? `${item.id}:${outputs.indexOf(payload)}`);
        const next = flow.definition.stages.find(candidate => candidate.id === stage.next);
        const deduplicate = stage.deduplicateBySourceId || next?.deduplicateBySourceId;
        if (deduplicate && (typeof payload.sourceId !== 'string' || !payload.sourceId.trim())) {
          throw new FlowError(400, 'Source-ID deduplication requires a nonempty sourceId.');
        }
        const inserted = this.store.db.prepare('INSERT OR IGNORE INTO flow_receipts VALUES(?,?,?)').run(flow.id, stage.next, sourceId);
        if (deduplicate && !inserted.changes) {
          this.routeDuplicate(item,
            next?.deduplicateBySourceId ? next.id : stage.id, payload);
          continue;
        }
        this.save('Item', { id: randomUUID(), flowId: flow.id, stageId: stage.next, state: 'queued', payload,
          runId: item.runId, version: null, image: null, error: null, logs: '', bugId: null, createdAt: this.clock() });
      }
      item.state = 'succeeded'; item.outputCount = outputs.length; item.completedAt = this.clock();
      delete item.leaseToken; delete item.deadline;
      this.save('Item', item);
      this.queues.finish(item.id, 'succeeded');
  }
  private claimTest(operation: Extract<FlowOperation, { action: 'test-claim' }>): RunnerTestLease | null {
    const runner = this.get<Runner>('Runner', operation.runnerId);
    const version = runner.versions.find(version => version.version === operation.version);
    if (!version?.image) throw new FlowError(409, 'Stage the test image first.');
    const existing = this.all<{ id: string; tokenHash: string; state: string; runnerId: string; version: number; createdAt: number; deadline: number }>('Test')
      .find(test => test.id === operation.id);
    if (existing && (existing.tokenHash !== this.hash(operation.token) || existing.runnerId !== runner.id || existing.version !== version.version)) {
      throw new FlowError(409, 'Test execution identity changed.');
    }
    if (existing && !['queued', 'running'].includes(existing.state)) throw new FlowError(409, 'This test was cancelled or expired.');
    if (existing && existing.deadline <= this.clock()) throw new FlowError(409, 'This test expired while waiting for a connection.');
    const test = existing ?? { id: operation.id, tokenHash: this.hash(operation.token), state: 'queued',
      runnerId: runner.id, version: version.version, createdAt: this.clock(), deadline: this.clock() + 300000 };
    if (test.state === 'running') throw new FlowError(409, 'This test was already claimed.');
    const resources = this.connectionResources(this.bindings(version));
    return this.transaction(() => {
      this.prepareQueues();
      this.queues.enqueue(test.id, resources, test.createdAt, test.deadline);
      this.save('Test', test);
      const deadline = this.clock() + version.definition.timeoutMs + 30000;
      if (!this.queues.acquire(test.id, resources, deadline, this.eligibleQueueJobs())) return null;
      this.save('Test', { ...test, state: 'running', deadline });
      return { id: test.id, runner: version, connections: this.bindings(version) };
    });
  }
  operate(raw: unknown): FlowSnapshot | FlowLease | RunnerTestLease | null {
    const operation = flowOperationSchema.parse(raw);
    if (operation.action === 'snapshot') return this.snapshot(operation);
    if (operation.action === 'gmail-activation-inspect') return this.inspectGmailActivation(operation.flowId);
    if (operation.action === 'gmail-activate') { this.activateGmail(operation); return this.snapshot({ flowId: operation.flowId }); }
    if (operation.action === 'claim') return this.claim();
    if (operation.action === 'process-claim') return this.claim(operation);
    if (operation.action === 'test-claim') return this.claimTest(operation);
    if (operation.action === 'test-release') {
      const test = this.get<{ id: string; tokenHash: string; state: string }>('Test', operation.id);
      if (test.tokenHash !== this.hash(operation.token)) throw new FlowError(409, 'Invalid test execution token.');
      this.queues.finish(test.id, 'cancelled'); this.save('Test', { ...test, state: 'completed' });
    }
    if (operation.action === 'connection-save') {
      const existing = this.all<ConnectionQueue>('Connection').find(connection => connection.id === operation.id);
      if ((existing?.revision ?? 0) !== operation.revision) throw new FlowError(409, 'Connection settings changed. Reload before saving.');
      this.save('Connection', { id: operation.id, name: operation.name, revision: operation.revision + 1,
        concurrency: operation.concurrency, minIntervalMs: operation.minIntervalMs });
    }
    if (operation.action === 'connections-register') {
      for (const connection of operation.connections) {
        if (!this.all<ConnectionQueue>('Connection').some(existing => existing.id === connection.id)) {
          this.save('Connection', { ...connection, revision: 1, concurrency: 1, minIntervalMs: 0 });
        }
      }
    }
    if (operation.action === 'gmail-bootstrap'
      && !this.all<{ id: string }>('Migration').some(marker => marker.id === 'gmail-connection-v1')) {
      this.get<ConnectionQueue>('Connection', operation.connectionId);
      this.transaction(() => {
        for (const runner of this.all<Runner>('Runner')) {
          const latest = runner.versions.at(-1)!;
          if ((latest.definition.connections?.length ?? 0) > 0) continue;
          const template = runner.versions.filter(version =>
            [gmailSource, legacyGmailListSource, gmailIndexedSource, gmailReadSource, legacyGmailSource].includes(version.definition.source)).at(-1);
          if (!template) continue;
          const parameter = template.definition.source === legacyGmailSource ? 'connection' : 'gmail';
          const definition = { ...latest.definition, connections: [{ connectionId: operation.connectionId, parameter }] };
          runner.versions.push({ version: latest.version + 1, definition, hash: this.hash(definition), image: null });
          runner.revision++; this.save('Runner', runner);
        }
        this.save('Migration', { id: 'gmail-connection-v1' });
      });
    }
    if (operation.action === 'runner-create' || operation.action === 'runner-save') {
      for (const binding of operation.definition.connections ?? []) this.get<ConnectionQueue>('Connection', binding.connectionId);
    }
    if (operation.action === 'runner-create') this.createRunner(operation.definition);
    if (operation.action === 'runner-save' || operation.action === 'runner-publish' || operation.action === 'runner-image' || operation.action === 'runner-tested' || operation.action === 'runner-build-failed') {
      const runner = this.get<Runner>('Runner', operation.id);
      if ('revision' in operation && runner.revision !== operation.revision) throw new FlowError(409, 'Runner changed. Reload before saving.');
      if (operation.action === 'runner-save') {
        const definition = { ...operation.definition,
          ingestMode: operation.definition.ingestMode ?? runner.versions.at(-1)!.definition.ingestMode };
        runner.versions.push({ version: runner.versions.length + 1, definition,
          hash: this.hash(definition), image: null });
        runner.name = definition.name;
      } else {
        const version = runner.versions.find(version => version.version === operation.version);
        if (!version) throw new FlowError(404, 'Runner version not found.');
        if (operation.action === 'runner-build-failed') {
          version.buildError = operation.error; version.buildLogs = operation.logs;
        } else if (operation.action === 'runner-tested') {
          if (version.image !== operation.image) throw new FlowError(409, 'Test image differs from the staged image.');
          version.tested = operation.passed;
          version.testLogs = operation.logs; version.testError = operation.error;
        } else if (operation.action === 'runner-image') {
          if (version.hash !== operation.hash || version.image && version.image !== operation.image) throw new FlowError(409, 'Staged image does not match this immutable version.');
          version.image = operation.image;
          version.buildLogs = operation.logs; delete version.buildError;
        } else {
          if (!version.image) throw new FlowError(409, 'Build a staged image before publishing.');
          runner.publishedVersion = version.version;
        }
      }
      runner.revision++;
      this.save('Runner', runner);
    }
    if (operation.action === 'flow-create') {
      const runner = this.createRunner({ name: 'New runner', description: '', source: passThroughSource, timeoutMs: 30000 });
      this.save('Flow', { id: randomUUID(), revision: 1, definition: { name: 'Untitled flow', enabled: false,
        stages: [{ id: randomUUID(), name: 'Ingest', runnerId: runner.id, concurrency: 1, ingestIntervalSeconds: 0,
          minIntervalMs: 0, settings: {}, connectionId: null, next: null, topicTypeId: null, x: 80, y: 80 }] } });
    }
    if (operation.action === 'flow-save') {
      const current = this.get<Flow>('Flow', operation.id);
      if (current.revision !== operation.revision) throw new FlowError(409, 'Flow changed. Reload before saving.');
      const retainedStages = new Set(operation.definition.stages.map(stage => stage.id));
      if (this.items(['quarantined'], current.id).some(item => !retainedStages.has(item.stageId))) {
        throw new FlowError(409, 'Resolve quarantined items before removing their stage. Fix the runner and retry those items first.');
      }
      if (this.items(['queued', 'running'], current.id).length
        && JSON.stringify(current.definition.stages.map(stage => [stage.id, stage.next])) !== JSON.stringify(operation.definition.stages.map(stage => [stage.id, stage.next]))) {
        throw new FlowError(409, 'Drain queued/running items before changing the pipeline topology.');
      }
      const oldIngest = current.definition.stages[0], newIngest = operation.definition.stages[0];
      if (oldIngest.connectionId !== newIngest.connectionId || JSON.stringify(oldIngest.settings) !== JSON.stringify(newIngest.settings)) {
        this.store.db.prepare("DELETE FROM flow_platform WHERE kind='Cursor' AND id=?").run(current.id);
      }
      for (const stage of operation.definition.stages) {
        this.get<Runner>('Runner', stage.runnerId);
        if (stage.topicTypeId && this.store.getDocument({ id: stage.topicTypeId })?.kind !== 'TopicType') throw new FlowError(400, 'Unknown topic type.');
      }
      this.save('Flow', { id: current.id, revision: current.revision + 1, definition: operation.definition });
    }
    if (operation.action === 'enqueue') this.enqueue(this.get<Flow>('Flow', operation.id));
    if (operation.action === 'runner-report') {
      const runner = this.get<Runner>('Runner', operation.id);
      const version = operation.version ? runner.versions.find(version => version.version === operation.version) : runner.versions.at(-1);
      if (!version) throw new FlowError(404, 'Runner version not found.');
      this.store.createDocument({ kind: 'Topic', spec: validateSpec('Topic', {
        title: `Runner bug: ${runner.name}`.slice(0, 120), topicType: this.type('Bug', 'bug'), workstreams: [this.inbox()],
        body: `${operation.description}\n\nRunner: ${runner.name} (${runner.id})\n\nVersion: ${version.version}\n\n`
          + `Definition hash: ${version.hash}\n\nImage: ${version.image ?? 'Not staged'}\n\n`
          + `## Build error\n\n${version.buildError ?? 'None recorded'}\n\n## Build logs\n\n\`\`\`text\n${version.buildLogs ?? ''}\n\`\`\`\n\n`
          + `## Test error\n\n${version.testError ?? 'None recorded'}\n\n## Test logs\n\n\`\`\`text\n${version.testLogs ?? ''}\n\`\`\``,
      }), status: defaultStatus('Topic') });
    }
    if (operation.action === 'complete') this.complete(operation);
    if (operation.action === 'report') {
      const flow = this.get<Flow>('Flow', operation.flowId);
      const item = operation.itemId ? this.get<StoredItem>('Item', operation.itemId)
        : this.items(undefined, flow.id, operation.stageId, 1)[0];
      if (item && (item.flowId !== flow.id || item.stageId !== operation.stageId)) throw new FlowError(400, 'Item does not belong to this stage.');
      const bugId = this.report(flow, operation.stageId, operation.description, item);
      if (item) { item.bugId = bugId; this.save('Item', item); }
    }
    if (operation.action === 'retry') {
      const item = this.get<StoredItem>('Item', operation.id);
      if (item.state !== 'quarantined') throw new FlowError(409, 'Only quarantined items can be retried.');
      if (item.indexScan) { delete item.indexRunnerVersion; delete item.executionStage; }
      item.state = 'queued'; item.error = null; this.queues.retry(item.id); this.save('Item', item);
    }
    return this.snapshot();
  }
}

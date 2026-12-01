import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { backendHealthSchema, monitorStateSchema, type MonitorState, type InstanceIncident, type InstanceDiagnostics } from '../../../control-plane/src/diagnosticContract';
import type { DesktopInstanceIdentity } from './instanceIdentity';
import type { SessionSnapshot } from '../../../control-plane/src/sessionPolicy';
import { abortable } from '../../../shared/abort';
import { MAX_MAINTENANCE_MS, readInstanceMaintenance } from './instanceMaintenance';

const MAX_EVIDENCE_LENGTH = 20000;

function boundedEvidence(evidence: string, limit = MAX_EVIDENCE_LENGTH): string {
  const suffix = `\n[Evidence truncated at ${limit} characters]`;
  return evidence.length > limit ? evidence.slice(0, limit - suffix.length) + suffix : evidence;
}

export function formatIncidentToolQueue(queue: NonNullable<InstanceDiagnostics['workQueue']>, observedAt: number): string {
  const counts = new Map<string, Map<string, number>>();
  for (const event of queue.events) {
    const operation = counts.get(event.operation) ?? new Map<string, number>();
    operation.set(event.event, (operation.get(event.event) ?? 0) + 1);
    counts.set(event.operation, operation);
  }
  return 'Current tool queue:\n'
    + `${queue.waiting} waiting, ${queue.running} running; memory blocked: ${queue.memoryBlocked}.\n`
    + queue.items.slice(0, 20).map(item => `${item.requestId}: ${item.operation}, `
      + `${item.startedAt === undefined ? 'waiting' : 'running'} ${Math.max(0, observedAt - (item.startedAt ?? item.queuedAt))} ms`).join('\n')
    + `\nRetained tool activity summary (${queue.events.length} lifecycle events, not a complete request count):\n`
    + [...counts].map(([operation, events]) => `${operation}: ${[...events].map(([event, count]) => `${event} ${count}`).join(', ')}`).join('\n')
    + '\nRecent tool activity (current backend session; available when Observability is enabled):\n'
    + queue.events.slice(0, 25).map(event =>
      `${new Date(event.at).toISOString()}: ${event.requestId} ${event.operation} ${event.event}, wait ${Math.round(event.waitMs)} ms, run ${Math.round(event.runMs)} ms`).join('\n');
}

function formatIncidentDiagnostics(diagnostics: InstanceDiagnostics): string {
  let evidence = `Backend version: ${diagnostics.version}; observed: ${new Date(diagnostics.observedAt).toISOString()}; `
    + `boot ID: ${diagnostics.bootId}; `
    + `heap used: ${diagnostics.runtime.heapUsedBytes}; heap limit: ${diagnostics.runtime.heapLimitBytes}; `
    + `RSS: ${diagnostics.runtime.rssBytes}; event-loop max: ${Math.round(diagnostics.runtime.eventLoopMaxMs)} ms; `
    + `active requests: ${diagnostics.runtime.activeRequests}; active sessions: ${diagnostics.runtime.activeSessions}.\n`
    + formatPreviousRun(diagnostics.previousRun)
    + diagnostics.events.slice(0, 10).map(event => `${new Date(event.at).toISOString()}: ${event.code} ${event.route}: `
      + `HTTP ${event.status}, ${Math.round(event.durationMs)} ms, count ${event.count}`).join('\n');
  if (diagnostics.samples?.length) evidence += '\n\nRecent runtime samples:\n'
    + diagnostics.samples.slice(0, 12).map(sample => `${new Date(sample.at).toISOString()} (boot ${sample.bootId}): heap ${sample.heapUsedBytes}, `
      + `RSS ${sample.rssBytes}, CPU ${sample.cpuPercent.toFixed(1)}%, GC ${sample.gcCount}/${sample.gcDurationMs.toFixed(1)} ms, `
      + `loop ${Math.round(sample.eventLoopMaxMs)} ms, queue ${sample.queueDepth}, running ${sample.runningTools}`).join('\n');
  if (diagnostics.workQueue) evidence += '\n\n' + formatIncidentToolQueue(diagnostics.workQueue, diagnostics.observedAt);
  return boundedEvidence(evidence, 6000);
}

export interface MonitorTarget { mcpUrl: string }
export interface MonitorProbe {
  healthy: boolean;
  bootId: string | null;
  diagnostics: InstanceDiagnostics | null;
  evidence: string;
}

function formatPreviousRun(previous: InstanceDiagnostics['previousRun']): string {
  return previous ? `Previous backend boot ${previous.bootId}: `
    + (previous.clean ? 'shutdown completed cleanly' : 'no completed clean shutdown was recorded')
    + '. This identifies shutdown state, not deployment intent or a proven crash cause.\n' : '';
}

export async function probeInstanceHealth(mcpUrl: string, fallbackBootId: string | null = null): Promise<MonitorProbe> {
  try {
    const response = await fetch(`${new URL(mcpUrl).origin}/health`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.ok) return { healthy: false, bootId: null, diagnostics: null, evidence: `Health returned HTTP ${response.status}.` };
    const health = backendHealthSchema.parse(await response.json());
    return { healthy: true, bootId: health.bootId ?? fallbackBootId, diagnostics: null, evidence: formatPreviousRun(health.previousRun) };
  } catch (error) {
    const timeout = error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name);
    return { healthy: false, bootId: null, diagnostics: null, evidence: timeout
      ? 'Health probe exceeded its 5-second deadline.' : 'Health endpoint could not be reached or did not return a valid Working Memory response.' };
  }
}
interface MonitorOptions {
  file: string;
  selected: () => MonitorTarget | null;
  probe: (target: MonitorTarget) => Promise<MonitorProbe>;
  deliver: (target: MonitorTarget, incident: InstanceIncident, current: () => boolean, signal: AbortSignal) => Promise<string>;
  captureEvidence?: (target: MonitorTarget, since: number, healthy: boolean, signal: AbortSignal) => Promise<string>;
  clock?: () => number;
}

export async function deliverIncident(
  identity: Pick<DesktopInstanceIdentity, 'saveIncidentReport'>,
  incident: InstanceIncident,
  current: () => boolean,
  signal?: AbortSignal,
): Promise<string> {
  const check = () => { if (!current()) throw new Error('Selected environment changed; report remains queued for its original instance.'); };
  check();
  const topicId = await identity.saveIncidentReport(incident.environment, incident, signal);
  check();
  return topicId;
}

export class InstanceMonitor {
  private state: MonitorState;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private busy = false;
  private stopped = false;
  private readonly clock: () => number;
  private readonly suspended = new Map<string, number>();
  private readonly generations = new Map<string, number>();
  private readonly manualReports = new Set<string>();
  private delivery: { controller: AbortController; environment: string } | null = null;
  private evidenceCapture: { controller: AbortController; environment: string } | null = null;

  async recordMemoryReport(target: MonitorTarget, snapshot: SessionSnapshot, saveReport: (incidentId: string) => Promise<string>): Promise<string> {
      const current = () => !this.stopped && this.options.selected()?.mcpUrl === target.mcpUrl;
      if (!current()) throw new Error('Selected environment changed. No heap report was saved to another instance.');
      const memory = snapshot.memory;
      const incident: InstanceIncident = {
        id: randomUUID(), environment: target.mcpUrl, at: this.clock(), kind: 'memory_pressure',
        topicId: null, deliveryError: null,
        evidence: `User requested a diagnostic report before manual heap collection.\n\n`
          + `Server started: ${new Date(snapshot.startedAt).toISOString()}; heap used: ${memory.heapUsedBytes} bytes; `
          + `heap limit: ${memory.heapLimitBytes} bytes; session admission blocked: ${memory.admissionBlocked}; `
          + `active sessions: ${snapshot.active.length}.\n\n`
          + (memory.spaces ?? []).map(space => `${space.name}: ${space.usedBytes} bytes used`).join('\n')
          + '\n\nGarbage collection does not release live objects. Idle cleanup never interrupts active requests.',
      };
      this.state.incidents.push(incident);
      this.manualReports.add(incident.id);
      this.save();
      try {
        if (!current()) throw new Error('Selected environment changed before saving the heap report.');
        incident.topicId = await saveReport(incident.id);
        this.save();
        return incident.topicId;
      } catch (error) {
        incident.deliveryError = error instanceof Error ? error.message : String(error);
        this.save();
        throw error;
      } finally {
        this.manualReports.delete(incident.id);
      }
  }

  constructor(private readonly options: MonitorOptions) {
    this.clock = options.clock ?? Date.now;
    try { this.state = monitorStateSchema.parse(JSON.parse(readFileSync(options.file, 'utf8'))); }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      this.state = { environments: {}, incidents: [] };
    }
  }

  incidents(mcpUrl: string): InstanceIncident[] {
    return this.state.incidents.filter(incident => incident.environment === mcpUrl).map(incident => ({ ...incident }));
  }

  suspend(mcpUrl: string): () => void {
    this.generations.set(mcpUrl, (this.generations.get(mcpUrl) ?? 0) + 1);
    this.suspended.set(mcpUrl, (this.suspended.get(mcpUrl) ?? 0) + 1);
    if (this.delivery?.environment === mcpUrl) this.delivery.controller.abort();
    if (this.evidenceCapture?.environment === mcpUrl) this.evidenceCapture.controller.abort();
    let resumed = false;
    const finish = (resetBaseline: boolean) => {
      if (resumed) return;
      resumed = true;
      clearTimeout(timer);
      const remaining = this.suspended.get(mcpUrl)! - 1;
      if (remaining > 0) { this.suspended.set(mcpUrl, remaining); return; }
      this.suspended.delete(mcpUrl);
      if (resetBaseline) delete this.state.environments[mcpUrl];
      this.save();
    };
    const timer = setTimeout(() => {
      console.error('[instance-monitor] Planned upgrade exceeded its maintenance deadline; monitoring resumed.');
      finish(false);
    }, MAX_MAINTENANCE_MS);
    timer.unref();
    return () => finish(true);
  }

  private maintenance(mcpUrl: string) {
    try { return readInstanceMaintenance(join(dirname(this.options.file), 'instance-maintenance'), mcpUrl); }
    catch (error) {
      console.error('[instance-monitor] Invalid maintenance record; monitoring remains enabled:', error);
      return null;
    }
  }

  private maintenanceActive(mcpUrl: string): boolean {
    const record = this.maintenance(mcpUrl);
    return !!record && record.completedAt === undefined && this.clock() >= record.startedAt && this.clock() < record.expiresAt;
  }

  start(): void {
    const poll = async () => {
      try { await this.tick(); }
      catch (error) { console.error('[instance-monitor] Monitoring failed:', error); }
      if (!this.stopped) this.timer = setTimeout(() => void poll(), 10000);
    };
    void poll();
  }
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.delivery?.controller.abort();
    this.evidenceCapture?.controller.abort();
  }

  private save(): void {
    // Keep all undelivered incidents; bound completed history without losing queued reports.
    const completed = this.state.incidents.filter(incident => incident.topicId !== null).slice(-100);
    this.state.incidents = [...this.state.incidents.filter(incident => incident.topicId === null), ...completed];
    mkdirSync(dirname(this.options.file), { recursive: true });
    writeFileSync(`${this.options.file}.tmp`, JSON.stringify(this.state), { mode: 0o600 });
    renameSync(`${this.options.file}.tmp`, this.options.file);
  }

  tick(): Promise<void> { return this.tickOnce(); }

  private async tickOnce(): Promise<void> {
    const target = this.options.selected();
    if (this.busy || this.stopped || !target || this.suspended.has(target.mcpUrl) || this.maintenanceActive(target.mcpUrl)) return;
    this.busy = true;
    const generation = this.generations.get(target.mcpUrl);
    const current = () => !this.stopped && this.options.selected()?.mcpUrl === target.mcpUrl
      && !this.suspended.has(target.mcpUrl) && !this.maintenanceActive(target.mcpUrl)
      && this.generations.get(target.mcpUrl) === generation;
    try {
      const probe = await this.options.probe(target);
      if (!current()) return;
      const state = this.state.environments[target.mcpUrl] ??= {
        bootId: null, failures: 0, outageId: null, memoryBlocked: false, stallAt: 0,
        lastEvidence: 'No pre-incident runtime sample was available.',
      };
      const captures: Array<{ incident: InstanceIncident; recovery: boolean }> = [];
      const maintenance = this.maintenance(target.mcpUrl);
      const maintenanceEvidence = maintenance ? `Latest maintenance record (not proof of incident cause): ${maintenance.reason}, ${maintenance.id}; `
        + `started ${new Date(maintenance.startedAt).toISOString()}; deadline ${new Date(maintenance.expiresAt).toISOString()}; `
        + (maintenance.completedAt === undefined ? 'no health-verified completion.'
          : `completed ${new Date(maintenance.completedAt).toISOString()}; verified boot ${maintenance.bootId}; `
            + `outcome ${maintenance.outcome ?? 'not recorded'}.`) : '';
      const add = (kind: InstanceIncident['kind'], evidence: string): string => {
        const id = randomUUID();
        const incident = { id, environment: target.mcpUrl, at: this.clock(), kind,
          evidence: boundedEvidence(evidence + (maintenanceEvidence ? `\n\n${maintenanceEvidence}` : '')),
          topicId: null, deliveryError: null };
        this.state.incidents.push(incident);
        captures.push({ incident, recovery: false });
        return id;
      };
      if (!probe.healthy) {
        state.failures += 1;
        if (state.failures >= 3 && !state.outageId) state.outageId = add('outage',
          `Three consecutive health probes failed (10 seconds between attempts). This is an outage, not proof of a crash.\n\n${probe.evidence}\n\n`
            + `Last successful sample:\n${state.lastEvidence}`);
      } else {
        const recovered = this.state.incidents.find(item => item.id === state.outageId && !item.topicId);
        if (!state.outageId && maintenance?.completedAt !== undefined && maintenance.completedAt <= this.clock()
          && maintenance.bootId === probe.bootId
          && (maintenance.previousBootId === undefined || state.bootId === maintenance.previousBootId || state.bootId === probe.bootId)) {
          if (state.bootId !== probe.bootId) console.info(`[instance-monitor] ${maintenanceEvidence}`);
          state.bootId = probe.bootId;
        }
        if (state.bootId && probe.bootId && state.bootId !== probe.bootId) {
          if (state.outageId) {
            const incident = this.state.incidents.find(item => item.id === state.outageId);
            if (incident && !incident.topicId) {
              incident.kind = 'restart';
              incident.evidence += '\n\nA changed backend boot ID confirms a process restart after the outage.';
            }
          } else add('restart', 'The selected backend boot ID changed between successful health probes. A process restart is confirmed; the cause is unknown.\n\n'
            + state.lastEvidence + '\n\n' + probe.evidence);
        }
        state.bootId = probe.bootId ?? state.bootId;
        state.failures = 0;
        state.outageId = null;
        const diagnostics = probe.diagnostics;
        if (diagnostics) {
          state.lastEvidence = formatIncidentDiagnostics(diagnostics)
            + (maintenance?.bootId === probe.bootId ? `\n\n${maintenanceEvidence}` : '');
          if (diagnostics.runtime.admissionBlocked && !state.memoryBlocked) {
            add('memory_pressure', `JavaScript heap usage reached the 60% session-admission cutoff.\n\n`
              + `Heap used: ${diagnostics.runtime.heapUsedBytes} bytes; heap limit: ${diagnostics.runtime.heapLimitBytes} bytes; `
              + `RSS: ${diagnostics.runtime.rssBytes} bytes; active sessions: ${diagnostics.runtime.activeSessions}; version: ${diagnostics.version}.\n\n`
              + state.lastEvidence);
          }
          state.memoryBlocked = diagnostics.runtime.admissionBlocked;
          const stall = diagnostics.events.find(event => event.code === 'event_loop_stall' && event.at > state.stallAt
            && event.at >= this.clock() - 60000);
          if (stall) {
            if (state.stallAt < this.clock() - 300000) add('event_loop_stall',
              `The backend measured event-loop delay of ${Math.round(stall.durationMs)} ms (threshold: 1000 ms). `
              + 'This can explain stalled health checks but does not identify the allocation or scheduling cause.\n\n' + state.lastEvidence);
            state.stallAt = stall.at;
          }
        } else state.lastEvidence = `Healthy boot ${probe.bootId ?? 'unknown'}; ${probe.evidence}`
          + (maintenance?.bootId === probe.bootId ? `\n\n${maintenanceEvidence}` : '');
        if (recovered) {
          recovered.evidence = boundedEvidence(recovered.evidence + '\n\nRecovery observation:\n' + probe.evidence
            + '\n' + (diagnostics ? boundedEvidence(formatIncidentDiagnostics(diagnostics), 4000) : 'Backend diagnostics unavailable after recovery.'));
          captures.push({ incident: recovered, recovery: true });
        }
      }
      this.save();
      for (const capture of captures) {
        await this.captureEvidence(target, capture.incident, probe.healthy, capture.recovery, current);
        if (!current()) return;
        this.save();
      }
      if (probe.healthy) this.deliverNext(target, current);
    } finally { this.busy = false; }
  }

  private async captureEvidence(
    target: MonitorTarget, incident: InstanceIncident, healthy: boolean, recovery: boolean, current: () => boolean,
  ): Promise<void> {
    if (!this.options.captureEvidence || !current()) return;
    const controller = new AbortController();
    this.evidenceCapture = { controller, environment: target.mcpUrl };
    const timer = setTimeout(() => controller.abort(new Error('Incident evidence capture exceeded its 10-second deadline.')), 10000);
    let evidence: string;
    try {
      evidence = await abortable(this.options.captureEvidence(target, Math.max(0, incident.at - 120000), healthy, controller.signal), controller.signal);
    } catch (error) {
      console.error('[instance-monitor] Incident evidence capture failed:', error);
      evidence = 'Additional incident evidence unavailable: capture failed or exceeded its 10-second deadline. See desktop logs.';
    } finally {
      clearTimeout(timer);
      this.evidenceCapture = null;
    }
    if (current()) incident.evidence = boundedEvidence(`${incident.evidence}\n\n`
      + `${recovery ? 'After recovery' : 'At detection'} (${new Date(this.clock()).toISOString()}):\n${evidence}`);
  }

  private deliverNext(target: MonitorTarget, current: () => boolean): void {
    if (this.delivery || !current()) return;
    const incident = this.state.incidents.find(item => item.environment === target.mcpUrl
      && !item.topicId && !this.manualReports.has(item.id));
    if (!incident) return;
    const controller = new AbortController();
    const delivery = this.delivery = { controller, environment: target.mcpUrl };
    const timer = setTimeout(() => controller.abort(new Error('Incident delivery exceeded its 10-second deadline.')), 10000);
    let onAbort: (() => void) | undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    void (async () => {
      try {
        const topicId = await Promise.race([
          this.options.deliver(target, { ...incident }, current, controller.signal), cancelled,
        ]);
        if (current()) { incident.topicId = topicId; incident.deliveryError = null; }
      } catch (error) {
        if (current()) {
          incident.deliveryError = error instanceof Error ? error.message : String(error);
          console.error('[instance-monitor] Inbox delivery failed:', error);
        }
      } finally {
        clearTimeout(timer);
        if (onAbort) controller.signal.removeEventListener('abort', onAbort);
        if (this.delivery === delivery) this.delivery = null;
        this.save();
      }
    })().catch(error => console.error('[instance-monitor] Delivery state could not be saved:', error));
  }
}

import type {
  CommandJournal,
  CommandJournalAttachment,
  CommandJournalEntityRef,
  CommandJournalEvent,
  CommandJournalScopeRef,
  CommandJournalStatus,
  CommandJournalSummary,
  CommandJournalToolEventSummary,
} from '../../../shared/controlPlaneClient';
import type { ChatContext, ChatResult, DesktopResourceKind, PendingConfirmation, ToolProgress } from '../shared/contracts';
import { normalizeScopeKind } from './scopeIdentity';

export interface ChatTarget {
  kind: DesktopResourceKind | 'host-task';
  identifier: string;
}

export interface ChatToolRow {
  journalId: string;
  sequence: number;
  toolName: string;
  mode: 'read' | 'write';
  status: CommandJournalToolEventSummary['status'];
  entity?: { label: string; target?: ChatTarget };
}

export interface ChatRun {
  key: string;
  optimisticKey?: string;
  journalId?: string;
  resourceVersion?: number;
  startedAt: number;
  completedAt?: number;
  status: CommandJournalStatus | 'submitting';
  userText: string;
  attachments: CommandJournalAttachment[];
  scope: CommandJournalScopeRef;
  entityRefs: CommandJournalEntityRef[];
  assistantText?: string;
  mutated?: boolean;
  tools: ChatToolRow[];
  progress?: ToolProgress[];
  pendingConfirmation?: PendingConfirmation;
  unpersistedResult?: boolean;
  persistenceError?: string;
}

export interface ToolDetail {
  call: Extract<CommandJournalEvent, { type: 'tool_call' }>;
  result?: Extract<CommandJournalEvent, { type: 'tool_result' }>;
  confirmation?: {
    requested?: Extract<CommandJournalEvent, { type: 'confirmation_requested' }>;
    resolved?: Extract<CommandJournalEvent, { type: 'confirmation_resolved' }>;
  };
  partial: boolean;
}

const TARGET_KINDS: Record<string, ChatTarget['kind']> = {
  hosttask: 'host-task',
  'host-task': 'host-task',
  workstream: 'workstream',
  topic: 'topic',
  alert: 'alert',
  agentmessage: 'agent-message',
  'agent-message': 'agent-message',
  topictype: 'topic-type',
  'topic-type': 'topic-type',
  nanite: 'document',
  nanitetemplate: 'document',
  nanitejournal: 'document',
  document: 'document',
};

const WRITE_ACTION = /-(?:create|update|delete|restore|run|acknowledge|resolve|reopen)$/;

export function targetForRef(ref: CommandJournalScopeRef | CommandJournalEntityRef): ChatTarget | undefined {
  const kind = TARGET_KINDS[ref.kind.toLowerCase()];
  const identifier = ref.id;
  return kind && identifier ? { kind, identifier } : undefined;
}

export function toolMode(toolName: string): 'read' | 'write' {
  return WRITE_ACTION.test(toolName) ? 'write' : 'read';
}

function entityForTool(
  tool: CommandJournalToolEventSummary,
  refs: CommandJournalEntityRef[],
): ChatToolRow['entity'] {
  const family = tool.toolName.startsWith('desktop-host-task-') || tool.toolName.startsWith('desktop-runner-') ? 'hosttask' : tool.toolName.startsWith('ws-agent-message-')
    ? 'agentmessage' : tool.toolName.match(/^ws-([a-z]+)-/)?.[1];
  if (!family) return undefined;
  const ref = refs.find((candidate) => candidate.kind.toLowerCase().replaceAll('-', '') === family);
  if (!ref) return undefined;
  return {
    label: ref.title ?? ref.id,
    target: targetForRef(ref),
  };
}

export function summaryToChatRun(summary: CommandJournalSummary): ChatRun {
  return {
    key: summary.id,
    journalId: summary.id,
    resourceVersion: summary.resourceVersion,
    startedAt: summary.startedAt,
    completedAt: summary.completedAt,
    status: summary.status,
    unpersistedResult: false,
    userText: summary.request.userText,
    attachments: summary.request.attachments ?? [],
    scope: summary.primaryScope,
    entityRefs: summary.entityRefs,
    assistantText: summary.completion?.finalAssistantText,
    mutated: summary.completion?.mutated,
    tools: summary.eventSummaries.map((tool) => ({
      journalId: summary.id,
      sequence: tool.sequence,
      toolName: tool.toolName,
      mode: toolMode(tool.toolName),
      status: tool.status,
      entity: entityForTool(tool, summary.entityRefs),
    })),
  };
}

export function journalToSummary(journal: CommandJournal): CommandJournalSummary {
  const results = new Map(
    journal.events
      .filter((event): event is Extract<CommandJournalEvent, { type: 'tool_result' }> => event.type === 'tool_result')
      .map((event) => [event.callId, event.status]),
  );
  return {
    id: journal.id,
    resourceVersion: journal.resourceVersion,
    createdAt: journal.createdAt,
    startedAt: journal.startedAt,
    completedAt: journal.completedAt,
    status: journal.status,
    request: journal.request,
    primaryScope: journal.primaryScope,
    entityRefs: journal.entityRefs,
    completion: journal.completion && {
      finalAssistantText: journal.completion.finalAssistantText,
      stopReason: journal.completion.stopReason,
      mutated: journal.completion.mutated,
      navigationTarget: journal.completion.navigationTarget,
    },
    eventSummaries: journal.events
      .filter((event): event is Extract<CommandJournalEvent, { type: 'tool_call' }> => event.type === 'tool_call')
      .map((event) => ({
        sequence: event.sequence,
        timestamp: event.timestamp,
        toolName: event.toolName,
        callId: event.callId,
        status: results.get(event.callId) ?? 'pending',
      })),
  };
}

export function mergeHistoryRuns(current: ChatRun[], summaries: CommandJournalSummary[]): ChatRun[] {
  const merged = new Map(current.map((run) => [run.journalId ?? run.key, run]));
  const optimisticMatches = new Map<string, string>();
  const unmatchedSummaries = summaries.filter((summary) => !merged.has(summary.id));
  for (const [key, run] of merged) {
    if (run.journalId || run.status !== 'submitting') continue;
    const match = unmatchedSummaries
      .filter((summary) => sameRequest(run, summary))
      .sort((left, right) => Math.abs(left.startedAt - run.startedAt) - Math.abs(right.startedAt - run.startedAt))[0];
    if (!match || Math.abs(match.startedAt - run.startedAt) > 30_000) continue;
    optimisticMatches.set(match.id, key);
    unmatchedSummaries.splice(unmatchedSummaries.indexOf(match), 1);
  }
  for (const summary of summaries) {
    const persisted = summaryToChatRun(summary);
    const optimisticKey = optimisticMatches.get(summary.id);
    const live = merged.get(summary.id) ?? (optimisticKey ? merged.get(optimisticKey) : undefined);
    if (live?.journalId === summary.id
      && live.resourceVersion !== undefined
      && (summary.resourceVersion < live.resourceVersion
        || summary.resourceVersion === live.resourceVersion && summary.status !== live.status)) continue;
    const activeSummary = summary.status === 'running' || summary.status === 'awaiting_confirmation';
    const terminalLive = live && !['running', 'awaiting_confirmation', 'submitting'].includes(live.status);
    if (activeSummary && (terminalLive || live?.unpersistedResult && summary.status !== live.status)) continue;
    if (optimisticKey) merged.delete(optimisticKey);
    merged.set(summary.id, live
      ? {
          ...live,
          ...persisted,
          progress: live.progress,
          pendingConfirmation: persisted.status === 'awaiting_confirmation' ? live.pendingConfirmation : undefined,
          persistenceError: undefined,
        }
      : persisted);
  }
  return [...merged.values()].sort((left, right) =>
    left.startedAt - right.startedAt || (left.journalId ?? left.key).localeCompare(right.journalId ?? right.key));
}

function sameRequest(run: ChatRun, summary: CommandJournalSummary): boolean {
  const runKind = normalizeScopeKind(run.scope.kind);
  const summaryKind = normalizeScopeKind(summary.primaryScope.kind);
  const runIdentifier = run.scope.id;
  const summaryIdentifier = summary.primaryScope.id;
  return run.userText === summary.request.userText
    && runKind === summaryKind
    && runIdentifier === summaryIdentifier;
}

export function latestChatRun(selected: ChatRun, runs: ChatRun[]): ChatRun {
  const exact = runs.find(run => run.key === selected.key || selected.journalId && run.journalId === selected.journalId);
  if (exact || selected.journalId) return exact ?? selected;
  return runs.find(run => run.optimisticKey === (selected.optimisticKey ?? selected.key)) ?? selected;
}

export function refreshLatestRuns(current: ChatRun[], summaries: CommandJournalSummary[]): ChatRun[] {
  return mergeHistoryRuns(current, summaries);
}

export function isRetryableRun(run: ChatRun): boolean {
  return (run.status === 'failed' || run.status === 'interrupted') && run.mutated !== true;
}

export function chatContextForScope(scope: CommandJournalScopeRef): ChatContext | undefined {
  if (scope.kind.toLowerCase().replaceAll('-', '') === 'desktopchat') return undefined;
  const target = targetForRef(scope);
  if (!target) return undefined;
  return {
    kind: scope.kind,
    routeKind: target.kind,
    identifier: target.identifier,
    title: scope.title?.trim() || target.identifier,
  };
}

export function createLiveRun(
  key: string,
  userText: string,
  scope: CommandJournalScopeRef,
  startedAt: number,
  attachments: CommandJournalAttachment[] = [],
): ChatRun {
  return {
    key,
    optimisticKey: key,
    startedAt,
    status: 'submitting',
    userText,
    attachments,
    scope,
    entityRefs: [],
    tools: [],
  };
}

export function reconcileLiveRun(runs: ChatRun[], key: string, result: ChatResult): ChatRun[] {
  const localIndex = runs.findIndex((run) => run.key === key);
  const index = localIndex >= 0
    ? localIndex
    : runs.findIndex((run) => result.journalId && run.journalId === result.journalId);
  if (index < 0) return runs;
  const current = runs[index];
  const replacement: ChatRun = {
    ...current,
    key: result.journalId ?? current.key,
    journalId: result.journalId ?? current.journalId,
    resourceVersion: result.resourceVersion ?? current.resourceVersion,
    status: result.status,
    assistantText: result.message,
    mutated: result.mutated ?? current.mutated,
    progress: result.progress,
    pendingConfirmation: result.pendingConfirmation,
    persistenceError: result.persistenceError,
    unpersistedResult: result.resourceVersion === undefined || Boolean(result.persistenceError),
  };
  const withoutDuplicates = runs.filter((run, candidate) => candidate === index || (
    run.key !== key && (!replacement.journalId || run.journalId !== replacement.journalId)
  ));
  return withoutDuplicates.map((run) => run === current ? replacement : run);
}

export function toolDetail(journal: CommandJournal, sequence: number): ToolDetail | undefined {
  const call = journal.events.find((event): event is Extract<CommandJournalEvent, { type: 'tool_call' }> =>
    event.type === 'tool_call' && event.sequence === sequence);
  if (!call) return undefined;
  const result = journal.events.find((event): event is Extract<CommandJournalEvent, { type: 'tool_result' }> =>
    event.type === 'tool_result' && event.callId === call.callId);
  const requested = journal.events.find((event): event is Extract<CommandJournalEvent, { type: 'confirmation_requested' }> =>
    event.type === 'confirmation_requested' && event.callId === call.callId);
  const resolved = journal.events.find((event): event is Extract<CommandJournalEvent, { type: 'confirmation_resolved' }> =>
    event.type === 'confirmation_resolved' && event.callId === call.callId);
  return {
    call,
    result,
    ...(requested || resolved ? { confirmation: { requested, resolved } } : {}),
    partial: !result,
  };
}

export function formatDetailValue(value: unknown): string {
  if (value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}
import { describe, expect, it } from 'vitest';
import type { CommandJournal, CommandJournalSummary } from '../../shared/controlPlaneClient';
import {
  chatContextForScope,
  createLiveRun,
  isRetryableRun,
  journalToSummary,
  latestChatRun,
  mergeHistoryRuns,
  reconcileLiveRun,
  refreshLatestRuns,
  summaryToChatRun,
  targetForRef,
  toolDetail,
  toolMode,
} from '../src/renderer/chatHistory';
import { chatContextBusy, mergeScopedHistory } from '../src/renderer/scopedChat';

function summary(overrides: Partial<CommandJournalSummary> = {}): CommandJournalSummary {
  return {
    id: 'journal-1',
    resourceVersion: 1,
    createdAt: 10,
    startedAt: 10,
    status: 'succeeded',
    request: { userText: 'Show roadmap' },
    primaryScope: { kind: 'Workstream', id: 'roadmap-id',  title: 'Roadmap' },
    entityRefs: [{ kind: 'Topic', id: 'topic-id',  title: 'Ship it', relation: 'referenced' }],
    completion: { finalAssistantText: 'Here it is.', stopReason: 'completed', mutated: false },
    eventSummaries: [{ sequence: 2, timestamp: 12, toolName: 'ws-topic-read', callId: 'call-1', status: 'success' }],
    ...overrides,
  };
}

describe('chat history presentation', () => {
  it.each([mergeHistoryRuns, refreshLatestRuns, mergeScopedHistory])(
    'hydrates equal-version journal metadata after a live terminal result',
    merge => {
      const live = createLiveRun('local-result', 'Show roadmap', { kind: 'Workstream', id: 'roadmap-id' }, 10);
      const completed = reconcileLiveRun([live], live.key, {
        journalId: 'journal-1', resourceVersion: 4, status: 'succeeded', message: 'Here it is.', mutated: false,
      });
      expect(completed[0].tools).toEqual([]);
      const persisted = summary({ resourceVersion: 4, completedAt: 30 });
      const [hydrated] = merge(completed, [persisted]);
      expect(hydrated.completedAt).toBe(30);
      expect(hydrated.entityRefs).toEqual(persisted.entityRefs);
      expect(hydrated.tools).toHaveLength(1);
      expect(hydrated.tools[0].toolName).toBe('ws-topic-read');
      expect(hydrated.status).toBe('succeeded');
    },
  );
  it.each([mergeHistoryRuns, refreshLatestRuns, mergeScopedHistory])(
    'does not resurrect a locally terminal request through a stale history entry',
    merge => {
      const persisted = summary({ status: 'running', completion: undefined, resourceVersion: 20 });
      const local = reconcileLiveRun([summaryToChatRun(persisted)], persisted.id, {
        journalId: persisted.id, status: 'failed', message: 'Save failed; effects may already exist.', mutated: true,
        persistenceError: 'Journal unavailable',
      });
      const stale = merge(local, [{ ...persisted, resourceVersion: 21 }]);
      expect(stale[0]).toMatchObject({
        status: 'failed', mutated: true, unpersistedResult: true, persistenceError: 'Journal unavailable',
      });
      expect(chatContextBusy(stale, chatContextForScope(persisted.primaryScope))).toBe(false);
      expect(isRetryableRun(stale[0])).toBe(false);
      const saved = merge(stale, [summary({ resourceVersion: 22, status: 'failed' })]);
      expect(saved[0]).toMatchObject({ status: 'failed', unpersistedResult: false });
      expect(saved[0].persistenceError).toBeUndefined();
    },
  );
  it('keeps the merge/reconciliation association when a quick identical retry is nearer the older journal', () => {
    const previous = summaryToChatRun(summary({ id: 'previous', startedAt: 10000, status: 'failed' }));
    const selected = createLiveRun('retry-key', previous.userText, previous.scope, 12000);
    const merged = mergeHistoryRuns([previous, selected], [
      summary({ id: 'previous', startedAt: 10000, status: 'failed' }),
      summary({ id: 'retry-journal', startedAt: 18000, status: 'running', completion: undefined }),
    ]);
    expect(latestChatRun(selected, merged).journalId).toBe('retry-journal');
    const reconciled = reconcileLiveRun([previous, selected], selected.key, {
      journalId: 'retry-journal', status: 'running', message: '', mutated: false,
    });
    expect(latestChatRun(selected, reconciled).journalId).toBe('retry-journal');
    expect(latestChatRun(selected, [previous])).toBe(selected);
    expect(previous.status).toBe('failed');
    expect(selected.status).toBe('submitting');
  });

  it('looks up the selected optimistic run after journal creation without resolving its lifecycle', () => {
    const selected = createLiveRun('optimistic-key', 'Show roadmap', { kind: 'Workstream', id: 'roadmap-id' }, 10);
    const history = mergeHistoryRuns([selected], [summary({ status: 'running', completion: undefined, startedAt: 14 })]);
    const latest = latestChatRun(selected, history);
    expect(latest).toMatchObject({ journalId: 'journal-1', status: 'running' });
    expect(latest.tools).toHaveLength(1);
    expect(selected).toMatchObject({ key: 'optimistic-key', status: 'submitting', tools: [] });
    expect(selected.journalId).toBeUndefined();
    const updated = mergeHistoryRuns(history, [summary({ resourceVersion: 2, status: 'awaiting_confirmation', completion: undefined })]);
    expect(latestChatRun(latest, updated)).toMatchObject({ resourceVersion: 2, status: 'awaiting_confirmation' });
    expect(latest.status).toBe('running');
    expect(latestChatRun(latest, [summaryToChatRun(summary({ id: 'other-journal' }))])).toBe(latest);
  });

  it('restores host-task context and opens host-task entities without treating them as Topic documents', () => {
    const ref = { kind: 'HostTask', id: 'task-id', title: 'Greeting' };
    expect(targetForRef(ref)).toEqual({ kind: 'host-task', identifier: 'task-id' });
    expect(chatContextForScope(ref)).toEqual({ kind: 'HostTask', routeKind: 'host-task', identifier: 'task-id', title: 'Greeting' });
    const run = summaryToChatRun(summary({ primaryScope: ref,
      entityRefs: [{ ...ref, relation: 'mutated' }],
      eventSummaries: [{ sequence: 2, timestamp: 12, toolName: 'desktop-host-task-update', callId: 'call-1', status: 'success' }] }));
    expect(run.tools[0]).toMatchObject({ mode: 'write', entity: { label: 'Greeting', target: { kind: 'host-task', identifier: 'task-id' } } });
  });
  it('merges newest-first pages into deterministic chronological runs without duplicates', () => {
    const newest = summary({ id: 'new', startedAt: 30 });
    const middle = summary({ id: 'middle', startedAt: 20 });
    const oldest = summary({ id: 'old', startedAt: 10 });
    const first = mergeHistoryRuns([], [newest, middle]);
    const merged = mergeHistoryRuns(first, [middle, oldest]);
    expect(merged.map((run) => run.journalId)).toEqual(['old', 'middle', 'new']);
  });

  it('reconciles newest-page updates while preserving older and local runs', () => {
    const local = createLiveRun('local-1', 'Pending', { kind: 'DesktopChat', id: 'desktop-chat' }, 40);
    const old = summary({ id: 'old', startedAt: 10 });
    const running = summary({ id: 'running', startedAt: 30, status: 'running', completion: undefined });
    const refreshed = refreshLatestRuns(
      mergeHistoryRuns([local], [old, running]),
      [summary({ id: 'running', startedAt: 30, resourceVersion: 2, status: 'succeeded' }), summary({ id: 'external', startedAt: 35 })],
    );
    expect(refreshed.map((run) => [run.key, run.status])).toEqual([
      ['old', 'succeeded'], ['running', 'succeeded'], ['external', 'succeeded'], ['local-1', 'submitting'],
    ]);
  });

  it('hydrates persisted attachment references for transcript rendering and retries', () => {
    const attachments = [{
      id: 'attachment-1',
      filename: 'camera.jpg',
      mimeType: 'image/jpeg',
    }];

    expect(summaryToChatRun(summary({
      request: { userText: 'Read this image', attachments },
    })).attachments).toEqual(attachments);
    expect(createLiveRun(
      'local-image',
      'Read this image',
      { kind: 'DesktopChat', id: 'desktop-chat' },
      20,
      attachments,
    ).attachments).toEqual(attachments);
  });

  it('ignores an out-of-order persisted summary older than the journal-backed run', () => {
    const newest = summaryToChatRun(summary({
      resourceVersion: 4,
      status: 'failed',
      completion: { finalAssistantText: 'Newest failure', stopReason: 'error', mutated: true },
    }));
    const stale = summary({
      resourceVersion: 3,
      status: 'running',
      completion: undefined,
    });

    const [merged] = mergeHistoryRuns([newest], [stale]);

    expect(merged).toMatchObject({
      resourceVersion: 4,
      status: 'failed',
      assistantText: 'Newest failure',
      mutated: true,
    });
  });

  it('replaces an optimistic retry with its polled journal without changing the failed attempt', () => {
    const failed = summary({ id: 'failed', startedAt: 10, status: 'failed' });
    const retry = createLiveRun('local-retry', failed.request.userText, failed.primaryScope, 100);
    const runningRetry = summary({
      id: 'retry-journal',
      startedAt: 101,
      status: 'running',
      completion: undefined,
    });

    const refreshed = refreshLatestRuns([...mergeHistoryRuns([], [failed]), retry], [runningRetry]);

    expect(refreshed.map((run) => [run.key, run.status])).toEqual([
      ['failed', 'failed'],
      ['retry-journal', 'running'],
    ]);
  });

  it('reconciles a live request by stable journal id and preserves live progress', () => {
    const live = createLiveRun('local-1', 'Do it', { kind: 'DesktopChat', id: 'desktop-chat' }, 20);
    const persisted = summary({ id: 'journal-1', startedAt: 20, status: 'running', completion: undefined });
    const hydrated = mergeHistoryRuns([live], [persisted]);
    const reconciled = reconcileLiveRun(hydrated, 'local-1', {
      journalId: 'journal-1', message: 'Confirmation required.',
      status: 'awaiting_confirmation',
      progress: [{ name: 'ws-topic-read', status: 'completed', summary: 'Read Working Memory' }],
      pendingConfirmation: { id: 'confirm-1', tool: 'ws-topic-delete', arguments: { id: 'old' } },
    });
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toMatchObject({ journalId: 'journal-1', status: 'awaiting_confirmation' });
    expect(reconciled[0].progress).toHaveLength(1);
  });

  it('uses an explicit failed result to terminate a local run without a journal reread', () => {
    const live = createLiveRun('local-1', 'Do it', { kind: 'DesktopChat', id: 'desktop-chat' }, 20);
    const [reconciled] = reconcileLiveRun([live], 'local-1', {
      message: 'Unable to complete that request.',
      status: 'failed',
    });
    expect(reconciled).toMatchObject({ key: 'local-1', status: 'failed', assistantText: 'Unable to complete that request.' });
  });

  it('derives retry context from supported journal scopes and leaves global chat unscoped', () => {
    expect(chatContextForScope({ kind: 'Topic', id: 'topic-id',  title: 'Ship it' })).toEqual({
      kind: 'Topic', routeKind: 'topic', identifier: 'topic-id', title: 'Ship it',
    });
    expect(chatContextForScope({ kind: 'DesktopChat', id: 'desktop-chat' })).toBeUndefined();
    expect(chatContextForScope({ kind: 'Unknown', id: 'unknown' })).toBeUndefined();
  });

  it('retries only terminal failed or interrupted runs without a successful mutation', () => {
    const succeeded = summaryToChatRun(summary());
    expect(isRetryableRun(succeeded)).toBe(false);
    expect(isRetryableRun({ ...succeeded, status: 'failed' })).toBe(true);
    expect(isRetryableRun({ ...succeeded, status: 'interrupted' })).toBe(true);
    expect(isRetryableRun({
      ...succeeded,
      tools: [{ ...succeeded.tools[0], status: 'failure' }],
    })).toBe(false);
    expect(isRetryableRun({ ...succeeded, status: 'failed', mutated: true })).toBe(false);
    expect(isRetryableRun({ ...succeeded, status: 'interrupted', mutated: true })).toBe(false);
    expect(isRetryableRun({ ...succeeded, status: 'failed', mutated: false })).toBe(true);
    expect(isRetryableRun({ ...succeeded, status: 'failed', mutated: undefined })).toBe(true);
  });

  it('carries mutation state from persisted and optimistic run completions', () => {
    const persisted = summaryToChatRun(summary({
      status: 'failed',
      completion: { finalAssistantText: 'Stopped', stopReason: 'error', mutated: true },
    }));
    const local = createLiveRun('local-1', 'Do it', { kind: 'DesktopChat', id: 'desktop-chat' }, 20);
    const [reconciled] = reconcileLiveRun([local], 'local-1', {
      message: 'Stopped',
      status: 'failed',
      mutated: true,
    });

    expect(persisted.mutated).toBe(true);
    expect(reconciled.mutated).toBe(true);
  });

  it('presents scope targets and read/write tool rows with stable entity names', () => {
    expect(targetForRef({ kind: 'TopicType', id: 'type-1',  })).toEqual({ kind: 'topic-type', identifier: 'type-1' });
    expect(targetForRef({ kind: 'DesktopChat', id: 'desktop-chat' })).toBeUndefined();
    expect(toolMode('ws-topic-read')).toBe('read');
    expect(toolMode('ws-topic-update')).toBe('write');
    for (const action of ['acknowledge', 'resolve', 'reopen', 'restore']) {
      expect(toolMode(`ws-agent-message-${action}`)).toBe('write');
    }
    expect(summaryToChatRun(summary()).tools[0]).toMatchObject({
      mode: 'read', entity: { label: 'Ship it', target: { kind: 'topic', identifier: 'topic-id' } },
    });
  });

  it('does not offer retry for failed runs that completed agent-message lifecycle writes', () => {
    for (const action of ['acknowledge', 'resolve', 'reopen', 'restore']) {
      const run = summaryToChatRun(summary({
        status: 'failed',
        completion: { finalAssistantText: 'The update succeeded, but the follow-up failed.', stopReason: 'error', mutated: true },
        eventSummaries: [{
          sequence: 2,
          timestamp: 12,
          toolName: `ws-agent-message-${action}`,
          callId: `call-${action}`,
          status: 'success',
        }],
      }));

      expect(run.tools[0].mode).toBe('write');
      expect(isRetryableRun(run)).toBe(false);
    }
  });

  it('extracts complete and interrupted tool detail explicitly', () => {
    const base = summary();
    const journal = {
      ...base,
      updatedAt: 14,
      schemaVersion: 2,
      provider: { endpoint: 'https://example.test', mode: 'responses', model: 'test' },
      events: [
        { id: 'event-1', sequence: 1, timestamp: 11, type: 'model_turn', role: 'assistant', iteration: 1, durationMs: 1 },
        { id: 'event-2', sequence: 2, timestamp: 12, type: 'tool_call', modelTurnId: 'event-1', callId: 'call-1', toolName: 'ws-topic-read', arguments: { id: 'topic-id' } },
        { id: 'event-3', sequence: 3, timestamp: 13, type: 'tool_result', callId: 'call-1', status: 'success', result: { count: 1 }, durationMs: 4 },
      ],
    } as CommandJournal;
    expect(toolDetail(journal, 2)).toMatchObject({ partial: false, result: { status: 'success', durationMs: 4 } });
    expect(toolDetail({ ...journal, status: 'interrupted', events: journal.events.slice(0, 2) }, 2)).toMatchObject({ partial: true, result: undefined });
    expect(journalToSummary(journal).eventSummaries).toEqual([
      { sequence: 2, timestamp: 12, toolName: 'ws-topic-read', callId: 'call-1', status: 'success' },
    ]);
  });
});
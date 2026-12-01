import { z } from 'zod';
import type { MessageBoxOptions } from 'electron';
import type { CommandJournal, ControlPlaneClient } from '../../../shared/controlPlaneClient';
import type { DesktopChatAgent } from './desktopChatAgent';
import type { ChatResult } from '../shared/contracts';

const recoveryInput = z.object({
  id: z.string().min(1).max(256),
  action: z.enum(['save', 'interrupt']),
}).strict();

export async function recoverChatRun(input: unknown, options: {
  client: Pick<ControlPlaneClient, 'commandJournalRead' | 'commandJournalAppend' | 'commandJournalFinalize'>;
  agent: Pick<DesktopChatAgent, 'diagnostics' | 'retryTerminalPersistence'>;
  ensureCurrent: () => void;
  confirm: (options: MessageBoxOptions) => Promise<{ response: number }>;
  now?: () => number;
}): Promise<ChatResult | null> {
  const { id, action } = recoveryInput.parse(input);
  const ensureStoppedHere = () => {
    options.ensureCurrent();
    if (options.agent.diagnostics(id).localRun === 'tracked') {
      throw new Error('This request is still tracked on this desktop, including pending confirmations. Recovery cannot stop an active execution.');
    }
  };
  ensureStoppedHere();
  if (action === 'save') {
    const saved = await options.agent.retryTerminalPersistence(id);
    options.ensureCurrent();
    if (!saved) throw new Error('The local terminal result is no longer available. Review the journal after reloading history and use Mark interrupted only after verifying execution stopped on every desktop.');
    return saved;
  }
  const current = await options.client.commandJournalRead({ id });
  ensureStoppedHere();
  if (!current) throw new Error('The command journal no longer exists.');
  if (current.status !== 'running' && current.status !== 'awaiting_confirmation') return terminalResult(current);
  const confirmation = await options.confirm({
    type: 'warning',
    title: 'Recover a stopped chat request',
    message: 'Have you verified this request stopped on the originating desktop and every other desktop?',
    detail: 'This desktop is not tracking this request. Local absence or elapsed time does NOT prove it stopped; legacy journals do not record an execution owner. '
      + 'Cancel and check the originating desktop and any other desktops first. This action cannot stop execution elsewhere.\n\n'
      + 'Only continue after verifying no execution remains. Marking interrupted preserves all journal events, authored data and already-completed effects. '
      + 'Effects may already have occurred and may be uncertain. The old request will NOT be rerun, and Retry will not be offered for it. Inspect the journal before making a new request.',
    buttons: ['Cancel', 'I verified it stopped - mark interrupted'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  ensureStoppedHere();
  if (confirmation.response !== 1) return null;
  let latest = await options.client.commandJournalRead({ id });
  ensureStoppedHere();
  if (!latest || latest.resourceVersion !== current.resourceVersion || latest.status !== current.status) {
    throw new Error('The journal changed while recovery was being confirmed. Reload its history and review it again; nothing was overwritten.');
  }
  const completedAt = Math.max(options.now?.() ?? Date.now(), latest.startedAt);
  if (latest.status === 'awaiting_confirmation') {
    const pending = latest.events.at(-1);
    if (pending?.type !== 'confirmation_requested') {
      throw new Error('The journal has no canonical pending confirmation. Inspect its evidence before recovering it.');
    }
    latest = await options.client.commandJournalAppend({
      id, expectedResourceVersion: latest.resourceVersion,
      events: [{
        id: crypto.randomUUID(), sequence: latest.events.length + 1, timestamp: completedAt,
        type: 'confirmation_resolved', confirmationId: pending.confirmationId,
        ...(pending.callId ? { callId: pending.callId } : {}), resolution: 'cancelled',
      }],
    });
    ensureStoppedHere();
  }
  const saved = await options.client.commandJournalFinalize({
    id, expectedResourceVersion: latest.resourceVersion, status: 'interrupted', completedAt,
    completion: {
      finalAssistantText: 'Marked interrupted after you confirmed execution stopped on all desktops. '
        + 'Completed changes and journal evidence are preserved. Effects may already have occurred or be uncertain; '
        + 'inspect the journal before making a new request. The old request was not replayed.',
      stopReason: 'user_confirmed_stopped',
      // Conservative replay guard: recovery cannot prove the absence of effects.
      mutated: true,
    },
  });
  options.ensureCurrent();
  return terminalResult(saved);
}

function terminalResult(journal: CommandJournal): ChatResult {
  if (!journal.completion) throw new Error('The terminal journal has no completion evidence.');
  return {
    journalId: journal.id, resourceVersion: journal.resourceVersion, status: journal.status,
    message: journal.completion.finalAssistantText, mutated: journal.completion.mutated,
  };
}

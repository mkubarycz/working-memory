import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadKinds } from '../../control-plane/src/kinds/loader';
import { openStore } from '../../control-plane/src/store';
import { ControlPlaneClient, startServer } from '../../tests/authenticatedFixture';
import { recoverChatRun } from '../src/main/chatRecovery';
import { DesktopChatAgent } from '../src/main/desktopChatAgent';

const cleanup: Array<() => Promise<void>> = [];
beforeAll(async () => { await loadKinds(); });
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});

async function fixture() {
  const store = openStore(':memory:');
  const server = await startServer({ port: 0, store });
  const client = new ControlPlaneClient({ resolveUrl: () => `${server.url}/mcp` });
  const agent = new DesktopChatAgent({
    listTools: () => client.listTools(), callTool: (name, args) => client.callTool(name, args), callModel: vi.fn(),
    journal: {
      read: id => client.commandJournalRead({ id }),
      create: input => client.commandJournalCreate(input),
      append: input => client.commandJournalAppend(input),
      finalize: input => client.commandJournalFinalize(input),
    },
  });
  cleanup.push(async () => { await agent.reset(); await client.dispose(); await server.close(); store.close(); });
  const confirm = vi.fn(async () => ({ response: 1 }));
  const ensureCurrent = vi.fn();
  const dependencies = { client, agent, confirm, ensureCurrent };
  const create = () => client.commandJournalCreate({
    startedAt: 1, provider: { endpoint: 'https://example.test', mode: 'responses', model: 'test' },
    request: { userText: 'A partially completed request' }, primaryScope: { kind: 'DesktopChat', id: 'desktop-chat' },
  });
  return { store, client, agent, confirm, dependencies, create };
}

describe('trusted stopped-chat recovery', () => {
  it('requires explicit native confirmation for unknown-owner legacy runs and preserves all effects and evidence', async () => {
    const { store, client, confirm, dependencies, create } = await fixture();
    const topic = store.createDocument({ kind: 'Topic', spec: { title: 'Completed effect', body: '# Preserve authored text\n\nAlready saved.' } });
    const created = await create();
    const recorded = await client.commandJournalAppend({
      id: created.id, expectedResourceVersion: created.resourceVersion,
      entityRefs: [{ kind: 'Topic', id: topic.metadata.id, relation: 'mutated' }],
      events: [
        { id: 'turn', sequence: 1, timestamp: 2, type: 'model_turn', role: 'assistant', iteration: 1, assistantText: '', durationMs: 1 },
        { id: 'call', sequence: 2, timestamp: 3, type: 'tool_call', modelTurnId: 'turn', callId: 'write', toolName: 'ws-topic-update', arguments: { id: topic.metadata.id } },
        { id: 'result', sequence: 3, timestamp: 4, type: 'tool_result', callId: 'write', status: 'success', result: { id: topic.metadata.id }, durationMs: 1 },
      ],
    });
    const result = await recoverChatRun({ id: created.id, action: 'interrupt' }, dependencies);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning', defaultId: 0, cancelId: 0,
      message: expect.stringContaining('originating desktop and every other desktop'),
      detail: expect.stringContaining('does NOT prove it stopped'),
      buttons: ['Cancel', 'I verified it stopped - mark interrupted'],
    }));
    expect(result).toMatchObject({ journalId: created.id, status: 'interrupted', mutated: true });
    const saved = await client.commandJournalRead({ id: created.id });
    expect(saved).toMatchObject({
      events: recorded.events, entityRefs: recorded.entityRefs, request: recorded.request,
      completion: { stopReason: 'user_confirmed_stopped', mutated: true },
    });
    expect(saved?.events).toEqual(recorded.events);
    expect(store.getDocument({ id: topic.metadata.id })).toEqual(topic);
    await recoverChatRun({ id: created.id, action: 'interrupt' }, dependencies);
    expect(confirm).toHaveBeenCalledOnce();
    expect(await client.commandJournalRead({ id: created.id })).toEqual(saved);
  });

  it('cancels legacy awaiting confirmations without executing the protected tool or discarding events', async () => {
    const { client, dependencies, create } = await fixture();
    const created = await create();
    const awaiting = await client.commandJournalAppend({
      id: created.id, expectedResourceVersion: created.resourceVersion,
      events: [{ id: 'pending', sequence: 1, timestamp: 2, type: 'confirmation_requested', confirmationId: 'approval', prompt: 'Delete?' }],
    });
    expect(await recoverChatRun({ id: created.id, action: 'interrupt' }, dependencies)).toMatchObject({ status: 'interrupted' });
    const saved = await client.commandJournalRead({ id: created.id });
    expect(saved?.events).toEqual([
      ...awaiting.events,
      expect.objectContaining({ type: 'confirmation_resolved', confirmationId: 'approval', resolution: 'cancelled' }),
    ]);
  });

  it.each(['running', 'awaiting_confirmation'] as const)('refuses a genuinely tracked local %s execution before prompting', async status => {
    const { client, agent, confirm, dependencies } = await fixture();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const request = agent.start({
      mode: 'responses', url: 'https://example.test', model: 'test', headers: {}, message: 'Fixture request',
      modelTurn: async () => {
        if (status === 'running') { await wait; return { text: 'Done', calls: [] }; }
        return { text: '', calls: [{ id: 'delete', name: 'ws-topic-delete', arguments: { id: 'never-executed' } }] };
      },
    });
    try {
      await vi.waitFor(async () => {
        const page = await client.commandJournalRead();
        expect(page.journals[0]?.status).toBe(status);
      });
      const { journals: [journal] } = await client.commandJournalRead();
      await expect(recoverChatRun({ id: journal.id, action: 'interrupt' }, dependencies)).rejects.toThrow('still tracked');
      expect(confirm).not.toHaveBeenCalled();
      expect((await client.commandJournalRead({ id: journal.id }))?.status).toBe(status);
    } finally { release(); await request; }
  });

  it.each(['cancel', 'journal-change', 'environment-change', 'local-run-change', 'write-race'] as const)(
    'does not overwrite a run on %s during confirmation or compare-and-swap',
    async scenario => {
      const { client, agent, confirm, dependencies, create } = await fixture();
      const created = await create();
      let environmentChanged = false;
      const diagnostics = vi.spyOn(agent, 'diagnostics');
      dependencies.ensureCurrent.mockImplementation(() => {
        if (environmentChanged) throw new Error('Environment changed');
      });
      const change = () => client.commandJournalAppend({
        id: created.id, expectedResourceVersion: created.resourceVersion,
        events: [{ id: 'other-desktop', sequence: 1, timestamp: 2, type: 'run_error', stage: 'other_desktop', message: 'Concurrent evidence' }],
      });
      confirm.mockImplementationOnce(async () => {
        if (scenario === 'journal-change') await change();
        if (scenario === 'environment-change') environmentChanged = true;
        if (scenario === 'local-run-change') diagnostics.mockReturnValue({ ...agent.diagnostics(created.id), localRun: 'tracked' });
        if (scenario === 'write-race') {
          const finalize = client.commandJournalFinalize.bind(client);
          vi.spyOn(client, 'commandJournalFinalize').mockImplementationOnce(async input => {
            await change();
            return finalize(input);
          });
        }
        return { response: scenario === 'cancel' ? 0 : 1 };
      });
      if (scenario === 'cancel') expect(await recoverChatRun({ id: created.id, action: 'interrupt' }, dependencies)).toBeNull();
      else await expect(recoverChatRun({ id: created.id, action: 'interrupt' }, dependencies)).rejects.toThrow(
        scenario === 'environment-change' ? 'Environment changed' : scenario === 'local-run-change' ? 'still tracked' : /changed|Conflict/,
      );
      const after = await client.commandJournalRead({ id: created.id });
      expect(after?.status).toBe('running');
      expect(after?.completion).toBeUndefined();
      expect(after?.events).toHaveLength(scenario === 'journal-change' || scenario === 'write-race' ? 1 : 0);
    },
  );
});

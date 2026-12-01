import { describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_DEFAULT_MAX_MODEL_TURNS,
  DESKTOP_DEFAULT_TOTAL_TOOL_RUN_TIMEOUT_MS,
  DESKTOP_MODEL_REQUEST_TIMEOUT_MS,
  DesktopChatAgent,
} from '../src/main/desktopChatAgent';
import type { CommandJournal, CommandJournalAppendInput, CommandJournalEntityRef, CommandJournalFinalizeInput } from '../../shared/controlPlaneClient';
import { commandJournalSpec } from '../../control-plane/src/kinds/commandjournal';
import { recordAgentMessageDecision } from '../src/main/agentMessageLifecycle';
import { ControlPlaneClient, startServer } from '../../tests/authenticatedFixture';
import { openStore } from '../../control-plane/src/store';
import { loadKinds } from '../../control-plane/src/kinds/loader';
import { mergeHistoryRuns, reconcileLiveRun, summaryToChatRun } from '../src/renderer/chatHistory';
import { chatContextBusy } from '../src/renderer/scopedChat';
import { recoverChatRun } from '../src/main/chatRecovery';

const tools = [
  { name: 'ws-workstream-read', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
  { name: 'ws-topic-create', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } },
  { name: 'ws-topic-delete', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
];

function journalHarness(id = 'journal-1') {
  let current: CommandJournal | undefined;
  const create = vi.fn(async (input): Promise<CommandJournal> => {
    current = {
      id, resourceVersion: 1, createdAt: input.startedAt, updatedAt: input.startedAt,
      schemaVersion: 2, status: 'running', ...input, entityRefs: input.entityRefs ?? [], events: [],
    };
    return current;
  });
  const append = vi.fn(async (input): Promise<CommandJournal> => {
    if (!current || input.expectedResourceVersion !== current.resourceVersion) throw new Error('CAS mismatch');
    const refs = new Map(current.entityRefs.map((ref) => [`${ref.kind}:${ref.id}:${ref.relation}`, ref]));
    for (const ref of input.entityRefs ?? []) refs.set(`${ref.kind}:${ref.id}:${ref.relation}`, ref);
    const awaiting = input.events.some((event) => event.type === 'confirmation_requested')
      ? true
      : input.events.some((event) => event.type === 'confirmation_resolved')
        ? false
        : current.status === 'awaiting_confirmation';
    current = {
      ...current,
      resourceVersion: current.resourceVersion + 1,
      status: awaiting ? 'awaiting_confirmation' : 'running',
      events: [...current.events, ...input.events],
      entityRefs: [...refs.values()] as CommandJournalEntityRef[],
    };
    return current;
  });
  const finalize = vi.fn(async (input): Promise<CommandJournal> => {
    if (!current || input.expectedResourceVersion !== current.resourceVersion) throw new Error('CAS mismatch');
    current = { ...current, ...input, resourceVersion: current.resourceVersion + 1 };
    return current;
  });
  return { create, append, finalize, read: vi.fn(async () => current ?? null), current: () => current };
}

function schemaValidatingJournalHarness() {
  const journal = journalHarness();
  const finalize = journal.finalize.getMockImplementation()!;
  journal.finalize.mockImplementation(async (input) => {
    const current = await finalize(input);
    commandJournalSpec.parse({
      schemaVersion: current.schemaVersion,
      status: current.status,
      startedAt: current.startedAt,
      completedAt: current.completedAt,
      provider: current.provider,
      request: current.request,
      primaryScope: current.primaryScope,
      entityRefs: current.entityRefs,
      events: current.events,
      completion: current.completion,
    });
    return current;
  });
  return journal;
}

function options(
  callModel: ReturnType<typeof vi.fn>,
  callTool = vi.fn(async () => ({ ok: true, result: {} })),
  journal = journalHarness(),
) {
  return { listTools: async () => tools, callTool, callModel, journal, createId: () => 'confirm-1' };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('DesktopChatAgent', () => {
  it.each(['reconnect', 'finalize-outage', 'lost-append-response', 'newer-activity'] as const)(
    'recovers pending confirmation persistence after sustained outage: %s',
    async scenario => {
      await loadKinds();
      const store = openStore(':memory:');
      const protectedTopic = store.createDocument({ kind: 'Topic', spec: { title: 'Never delete', body: 'Preserve authored text.' } });
      const server = await startServer({ port: 0, store });
      const client = new ControlPlaneClient({ resolveUrl: () => `${server.url}/mcp` });
      let unavailable = false;
      const journal = {
        read: vi.fn(async (id: string) => {
          if (unavailable) throw new Error('Fixture network outage');
          return client.commandJournalRead({ id });
        }),
        create: client.commandJournalCreate.bind(client),
        append: vi.fn(async (input: CommandJournalAppendInput) => {
          if (unavailable) throw new Error('Fixture network outage');
          return client.commandJournalAppend(input);
        }),
        finalize: vi.fn(async (input: CommandJournalFinalizeInput) => {
          if (unavailable) throw new Error('Fixture network outage');
          return client.commandJournalFinalize(input);
        }),
      };
      const callTool = vi.fn(client.callTool.bind(client));
      const callModel = vi.fn();
      const modelTurn = vi.fn(async () => ({
        text: '', calls: [{ id: 'delete', name: 'ws-topic-delete', arguments: { id: protectedTopic.metadata.id } }],
      }));
      const agent = new DesktopChatAgent({ listTools: () => client.listTools(), callTool, callModel, journal });
      try {
        const pending = await agent.start({
          mode: 'responses', url: 'https://example.test', model: 'test', headers: {},
          message: 'Delete after confirmation', modelTurn,
        });
        unavailable = true;
        const stopped = await agent.resolveConfirmation(pending.pendingConfirmation!.id, true);
        expect(stopped).toMatchObject({ status: 'failed', persistenceError: expect.stringContaining('Fixture network outage') });
        const awaiting = await client.commandJournalRead({ id: pending.journalId });
        expect(awaiting?.status).toBe('awaiting_confirmation');
        expect(agent.diagnostics(pending.journalId).activeRunsOnThisDesktop).toBe(0);
        unavailable = false;
        const concurrentEvent = () => client.commandJournalAppend({
          id: pending.journalId, expectedResourceVersion: awaiting!.resourceVersion,
          events: [{
            id: 'concurrent-cancel', sequence: awaiting!.events.length + 1, timestamp: Date.now(),
            type: 'confirmation_resolved', confirmationId: pending.pendingConfirmation!.id, callId: 'delete',
            resolution: 'rejected',
          }],
        });
        if (scenario === 'finalize-outage') {
          journal.finalize.mockRejectedValueOnce(new Error('Fixture terminal save outage'));
        } else if (scenario === 'lost-append-response') {
          journal.append.mockImplementationOnce(async input => {
            await client.commandJournalAppend(input);
            throw new Error('Fixture cancellation response lost');
          });
        } else if (scenario === 'newer-activity') {
          journal.append.mockImplementationOnce(async input => {
            await concurrentEvent();
            return client.commandJournalAppend(input);
          });
        }
        const confirm = vi.fn();
        const save = () => recoverChatRun({ id: pending.journalId, action: 'save' }, {
          client, agent, confirm, ensureCurrent: () => {},
        });
        const retried = await save();
        if (scenario === 'lost-append-response' || scenario === 'newer-activity') {
          expect(retried?.persistenceError).toBeDefined();
          const newer = await client.commandJournalRead({ id: pending.journalId });
          expect(newer?.status).toBe('running');
          const appendCalls = journal.append.mock.calls.length;
          const finalizeCalls = journal.finalize.mock.calls.length;
          expect(await save()).toMatchObject({ persistenceError: expect.stringContaining('changed after the last acknowledged write') });
          expect(journal.append).toHaveBeenCalledTimes(appendCalls);
          expect(journal.finalize).toHaveBeenCalledTimes(finalizeCalls);
          expect(await client.commandJournalRead({ id: pending.journalId })).toEqual(newer);
        } else {
          if (scenario === 'finalize-outage') {
            expect(retried?.persistenceError).toContain('Fixture terminal save outage');
            expect((await client.commandJournalRead({ id: pending.journalId }))?.status).toBe('running');
            expect(await save()).toMatchObject({ status: 'failed', persistenceError: undefined });
          } else expect(retried).toMatchObject({ status: 'failed', persistenceError: undefined });
          const saved = await client.commandJournalRead({ id: pending.journalId });
          expect(saved).toMatchObject({
            status: 'failed', request: awaiting!.request, completion: { finalAssistantText: stopped.message },
            events: [...awaiting!.events, expect.objectContaining({
              type: 'confirmation_resolved', confirmationId: pending.pendingConfirmation!.id, callId: 'delete',
              resolution: 'cancelled',
            })],
          });
          expect(saved?.events).toHaveLength(awaiting!.events.length + 1);
        }
        expect(confirm).not.toHaveBeenCalled();
        expect(callTool).not.toHaveBeenCalled();
        expect(callModel).not.toHaveBeenCalled();
        expect(modelTurn).toHaveBeenCalledOnce();
        expect(store.getDocument({ id: protectedTopic.metadata.id })).toEqual(protectedTopic);
        await expect(agent.resolveConfirmation(pending.pendingConfirmation!.id, true)).rejects.toThrow('no longer exists');
      } finally { await agent.reset(); await client.dispose(); await server.close(); store.close(); }
    },
  );

  it('settles a failed confirmation write without executing the tool or retaining a suspended run', async () => {
    const journal = schemaValidatingJournalHarness();
    const callTool = vi.fn();
    const agent = new DesktopChatAgent(options(vi.fn(), callTool, journal));
    const pending = await agent.start({
      mode: 'responses', url: 'https://example.test', model: 'test', headers: {}, message: 'Delete after confirmation',
      modelTurn: async () => ({ text: '', calls: [{ id: 'delete', name: 'ws-topic-delete', arguments: { id: 'never-executed' } }] }),
    });
    journal.append.mockRejectedValueOnce(new Error('Confirmation resolution write failed'));
    expect(await agent.resolveConfirmation(pending.pendingConfirmation!.id, true)).toMatchObject({
      journalId: 'journal-1', status: 'failed', persistenceError: undefined,
    });
    expect(callTool).not.toHaveBeenCalled();
    expect(journal.current()?.events).toContainEqual(expect.objectContaining({
      type: 'confirmation_resolved', confirmationId: pending.pendingConfirmation!.id, resolution: 'cancelled',
    }));
    expect(agent.diagnostics('journal-1').activeRunsOnThisDesktop).toBe(0);
    await expect(agent.resolveConfirmation(pending.pendingConfirmation!.id, true)).rejects.toThrow('no longer exists');
  });

  it('recovers terminal persistence over MCP without replaying successful Topic effects', async () => {
    await loadKinds();
    const store = openStore(':memory:');
    store.createDocument({ kind: 'TopicType', spec: { label: 'Topic', icon: 'symbol-key' } });
    const server = await startServer({ port: 0, store });
    const client = new ControlPlaneClient({ resolveUrl: () => `${server.url}/mcp` });
    let unavailable = true;
    const callTool = vi.fn(client.callTool.bind(client));
    const modelTurn = vi.fn()
      .mockResolvedValueOnce({ text: '', calls: [{ id: 'create', name: 'ws-topic-create', arguments: {
        title: 'Already completed effect', body: 'Preserve this authored text.',
      } }] })
      .mockResolvedValueOnce({ text: 'Created the Topic.', calls: [] });
    const agent = new DesktopChatAgent({
      listTools: () => client.listTools(), callTool, callModel: vi.fn(),
      journal: {
        read: id => client.commandJournalRead({ id }),
        create: input => client.commandJournalCreate(input),
        append: input => client.commandJournalAppend(input),
        finalize: input => {
          if (unavailable) return Promise.reject(new Error('Fixture terminal persistence unavailable'));
          return client.commandJournalFinalize(input);
        },
      },
    });
    try {
      const result = await agent.start({
        mode: 'responses', url: 'https://example.test', model: 'test', headers: {},
        message: 'Create a Topic once', modelTurn,
      });
      expect(await callTool.mock.results[0].value).toMatchObject({ ok: true });
      expect(result).toMatchObject({
        status: 'succeeded', mutated: true, persistenceError: expect.stringContaining('Fixture terminal persistence unavailable'),
      });
      const page = await client.commandJournalRead();
      expect(page.journals).toHaveLength(1);
      expect(page.journals[0].status).toBe('running');
      const local = reconcileLiveRun(page.journals.map(summaryToChatRun), result.journalId, result);
      expect(chatContextBusy(mergeHistoryRuns(local, page.journals), undefined)).toBe(false);
      unavailable = false;
      const confirm = vi.fn();
      expect(await recoverChatRun({ id: result.journalId, action: 'save' }, {
        client, agent, confirm, ensureCurrent: () => {},
      })).toMatchObject({
        status: 'succeeded', mutated: true, persistenceError: undefined,
      });
      expect(confirm).not.toHaveBeenCalled();
      const saved = await client.commandJournalRead({ id: result.journalId });
      expect(saved).toMatchObject({ status: 'succeeded', completion: { mutated: true } });
      expect(saved?.events.some(event => event.type === 'tool_result' && event.status === 'success')).toBe(true);
      expect(store.listDocuments({ kind: 'Topic' }).filter(doc => doc.spec.title === 'Already completed effect'))
        .toMatchObject([{ spec: { body: 'Preserve this authored text.' } }]);
      expect(callTool).toHaveBeenCalledOnce();
      expect(modelTurn).toHaveBeenCalledTimes(2);
    } finally { await client.dispose(); await server.close(); store.close(); }
  });

  it.each(['append', 'finalize'] as const)('counts a blocked journal %s as outstanding without changing the run', async stage => {
    const journal = journalHarness();
    const waiting = deferred<void>();
    const operation = journal[stage].getMockImplementation()!;
    journal[stage].mockImplementationOnce(async input => {
      await waiting.promise;
      return operation(input);
    });
    const agent = new DesktopChatAgent(options(vi.fn(async () => ({
      choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }],
    })), undefined, journal));
    const pending = agent.start({
      mode: 'chat-completions', url: 'http://localhost/v1/chat/completions', model: 'test', headers: {}, message: 'Inspect',
    });
    try {
      await vi.waitFor(() => expect(journal[stage]).toHaveBeenCalledOnce());
      expect(agent.diagnostics('journal-1')).toMatchObject({
        localRun: 'tracked', outstandingOperations: 1, cancelled: false, aborted: false,
      });
      expect(journal.current()?.status).toBe('running');
    } finally { waiting.resolve(); await pending; }
    expect(agent.diagnostics('journal-1').activeRunsOnThisDesktop).toBe(0);
  });

  it('reports local run ownership and outstanding work without cancelling or exposing request headers', async () => {
    const model = deferred<unknown>();
    const journal = journalHarness();
    const agent = new DesktopChatAgent(options(vi.fn(() => model.promise), undefined, journal));
    const pending = agent.start({
      mode: 'chat-completions', url: 'http://localhost/v1/chat/completions', model: 'test',
      headers: { Authorization: 'Bearer PRIVATE_MODEL_CREDENTIAL' }, message: 'Inspect this resource',
    });
    await vi.waitFor(() => expect(agent.diagnostics('journal-1').outstandingOperations).toBe(1));
    expect(agent.diagnostics('journal-1')).toMatchObject({
      localRun: 'tracked', cancelled: false, aborted: false, awaitingConfirmation: false,
    });
    expect(JSON.stringify(agent.diagnostics('journal-1'))).not.toContain('PRIVATE_MODEL_CREDENTIAL');
    expect(agent.diagnostics('another-journal').localRun).toBe('not tracked on this desktop');
    expect(agent.diagnostics().localRun).toBe('unidentified');
    expect(journal.finalize).not.toHaveBeenCalled();
    model.resolve({ choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }] });
    expect((await pending).status).toBe('succeeded');
    expect(agent.diagnostics('journal-1')).toMatchObject({ activeRunsOnThisDesktop: 0, localRun: 'not tracked on this desktop' });
  });
  it.each([
    'ws-topic-close-tree',
    'ws-agent-message-snooze',
    'app__project__change-set-commit',
    'app__project__save_snapshot',
  ])('invalidates reads after %s without losing successful mutation deduplication', async mutation => {
    const read = { name: 'ws-topic-read', inputSchema: { type: 'object', properties: {} } };
    const update = { name: 'ws-topic-update', inputSchema: { type: 'object', properties: {} } };
    const write = { name: mutation, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } };
    const sequence = [read.name, mutation, read.name, update.name, mutation, read.name];
    let revision = 0, turn = 0;
    const reads: number[] = [];
    const callTool = vi.fn(async (name: string) => {
      if (name === read.name) reads.push(revision);
      else revision++;
      return { ok: true, result: { revision } };
    });
    const journal = journalHarness();
    const agent = new DesktopChatAgent({
      ...options(vi.fn(), callTool, journal),
      listTools: async () => [read, update, ...(mutation.startsWith('ws-') ? [write] : [])],
    });
    const result = await agent.start({
      mode: 'chat-completions', url: 'copilot://local', model: 'test', headers: {}, message: 'Apply the approved changes.',
      appTools: { tools: mutation.startsWith('app__') ? [write] : [], callTool, systemInstructions: '' },
      modelTurn: async () => {
        const name = sequence[turn++];
        return { text: name ? '' : 'Verified.', calls: name ? [{ id: `step-${turn}`, name, arguments: {} }] : [] };
      },
    });
    expect(result.status).toBe('succeeded');
    expect(callTool.mock.calls.filter(([name]) => name === mutation)).toHaveLength(1);
    expect(reads).toEqual([0, 1, 2]);
    expect(journal.current()?.completion?.mutated).toBe(true);
  });

  it('keeps cached reads and mutation state intact for an annotated application read', async () => {
    const read = { name: 'ws-topic-read' };
    const inspect = { name: 'app__project__inspect', annotations: { readOnlyHint: true } };
    const sequence = [read.name, inspect.name, read.name];
    const callTool = vi.fn(async () => ({ ok: true, result: {} }));
    const journal = journalHarness();
    const agent = new DesktopChatAgent({ ...options(vi.fn(), callTool, journal), listTools: async () => [read] });
    const result = await agent.start({
      mode: 'chat-completions', url: 'copilot://local', model: 'test', headers: {}, message: 'Inspect the project.',
      appTools: { tools: [inspect], callTool, systemInstructions: '' },
      modelTurn: async () => {
        const name = sequence.shift();
        return { text: '', calls: name ? [{ id: `step-${sequence.length}`, name, arguments: {} }] : [] };
      },
    });
    expect(result.status).toBe('succeeded');
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(journal.current()?.completion?.mutated).toBe(false);
  });

  it('discovers case references, updates the source topic, and verifies with an uncached read', async () => {
    let body = '# October MBR\n\nCase 2610260040006956\n\nKeep these notes.';
    const updated = body.replace('2610260040006956', '[2610260040006956](working-memory://open/topic/case-topic)');
    const topicTools = [
      { name: 'ws-topic-read', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
      { name: 'wm-document-query', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      { name: 'ws-topic-update', inputSchema: { type: 'object', properties: { id: { type: 'string' }, body: { type: 'string' } } } },
    ];
    const turns = [
      [{ name: 'ws-topic-read', arguments: { id: 'mbr' } }],
      [{ name: 'wm-document-query', arguments: { query: '2610260040006956' } }],
      [{ name: 'ws-topic-read', arguments: { id: 'case-topic' } }],
      [{ name: 'ws-topic-update', arguments: { id: 'mbr', body: updated } }],
      [{ name: 'ws-topic-read', arguments: { id: 'mbr' } }],
    ];
    const modelTurn = vi.fn(async conversation => {
      expect(conversation.tools.map(tool => tool.name)).toContain('wm-document-query');
      expect(conversation.systemPrompt).toContain('do not assume "document" or a case number requires a separate case-document kind');
      const calls = turns.shift();
      if (!calls) {
        expect(conversation.chatMessages.at(-1).content).toContain(JSON.stringify(updated).slice(1, -1));
        return { text: 'Linked the case and verified the saved MBR.', calls: [] };
      }
      return { text: '', calls: calls.map((call, index) => ({ id: `step-${turns.length}-${index}`, ...call })) };
    });
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'ws-topic-update') {
        expect(args.id).toBe('mbr');
        body = String(args.body);
        return { ok: true, result: { id: 'mbr', body } };
      }
      if (name === 'wm-document-query') return {
        ok: true, result: { documents: [{ id: 'case-topic', kind: 'Topic', title: '2610260040006956 - VPOST No GPU A10' }] },
      };
      return { ok: true, result: { count: 1, topics: [{
        id: args.id, title: args.id === 'mbr' ? 'October MBR' : '2610260040006956 - VPOST No GPU A10',
        body: args.id === 'mbr' ? body : 'Details for case 2610260040006956',
      }] } };
    });
    const journal = schemaValidatingJournalHarness();
    const agent = new DesktopChatAgent({
      ...options(vi.fn(), callTool, journal), listTools: async () => topicTools,
    });
    const result = await agent.start({
      mode: 'chat-completions', url: 'copilot://local', model: 'test', headers: {},
      message: 'For each of the cases listed in this mbr, add a link to their associated working memory document.',
      context: { kind: 'Topic', routeKind: 'topic', identifier: 'mbr', title: 'October MBR' },
      modelTurn,
    });
    expect(result.status).toBe('succeeded');
    expect(body).toBe(updated);
    expect(callTool.mock.calls.filter(([name, args]) => name === 'ws-topic-read' && args.id === 'mbr')).toHaveLength(2);
    expect(journal.current()?.completion?.mutated).toBe(true);
    expect(journal.current()?.events.filter(event => event.type === 'tool_result').every(event => event.status === 'success')).toBe(true);
  });

  it('routes two pending topic confirmations to their original journals and tool clients', async () => {
    const proposal = (id: string) => ({ choices: [{ message: { content: null, tool_calls: [
      { id: id, function: { name: 'ws-topic-delete', arguments: JSON.stringify({ id }) } },
    ] } }] });
    const callModel = vi.fn().mockResolvedValueOnce(proposal('first')).mockResolvedValueOnce(proposal('second'))
      .mockResolvedValueOnce({ choices: [{ message: { content: 'Second deleted.' } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: 'First cancelled.' } }] });
    const journals = [journalHarness('first-journal'), journalHarness('second-journal')];
    const clients = [vi.fn(async () => ({ ok: true, result: {} })), vi.fn(async () => ({ ok: true, result: {} }))];
    let next = 0;
    let confirmation = 0;
    const agent = new DesktopChatAgent({
      ...options(callModel),
      createId: () => `approval-${++confirmation}`,
      resolveDependencies: () => {
        const index = next++;
        return { listTools: async () => tools, callTool: clients[index], journal: journals[index] };
      },
    });
    const input = { mode: 'chat-completions' as const, url: 'https://example.test', model: 'test', headers: {} };
    const first = await agent.start({ ...input, message: 'Delete first', context: { kind: 'Topic', routeKind: 'topic', identifier: 'first', title: 'First' } });
    const second = await agent.start({ ...input, message: 'Delete second', context: { kind: 'Topic', routeKind: 'topic', identifier: 'second', title: 'Second' } });
    expect(first.pendingConfirmation!.id).not.toBe(second.pendingConfirmation!.id);
    expect(clients.every((client) => client.mock.calls.length === 0)).toBe(true);
    expect(await agent.resolveConfirmation(second.pendingConfirmation!.id, true)).toMatchObject({ journalId: 'second-journal', message: 'Second deleted.' });
    expect(journals[0].current()?.status).toBe('awaiting_confirmation');
    expect(await agent.resolveConfirmation(first.pendingConfirmation!.id, false)).toMatchObject({ journalId: 'first-journal', message: 'First cancelled.' });
    expect(clients[0]).not.toHaveBeenCalled();
    expect(clients[1]).toHaveBeenCalledWith('ws-topic-delete', { id: 'second' });
  });

  it.each(['ws-agent-message-create', 'ws-agent-message-update'])(
    'does not let approved metadata returned by %s release another run protected confirmation', async (messageTool) => {
      const decision = { outcome: 'approved', decided_by: 'Reviewer', reason: 'Communication only' };
      const messageArguments = messageTool.endsWith('-create')
        ? { title: 'Review decision', description: 'Approved review only', category: 'approval', decision }
        : { id: 'approval-message', expectedResourceVersion: 1, spec: { decision } };
      const proposal = (name: string, args: unknown) => ({ choices: [{ message: { content: null, tool_calls: [
        { id: name, function: { name, arguments: JSON.stringify(args) } },
      ] } }] });
      const callModel = vi.fn()
        .mockResolvedValueOnce(proposal('ws-topic-delete', { id: 'protected-topic' }))
        .mockResolvedValueOnce(proposal(messageTool, messageArguments))
        .mockResolvedValueOnce({ choices: [{ message: { content: 'Review decision recorded; no execution authorized.' } }] })
        .mockResolvedValueOnce({ choices: [{ message: { content: 'Deleted after trusted confirmation.' } }] });
      const protectedTool = vi.fn(async () => ({ ok: true, result: {} }));
      const messageToolCall = vi.fn(async () => ({ ok: true, result: {
        kind: 'AgentMessage',
        metadata: { id: 'approval-message',  createdAt: 1, updatedAt: 2, resourceVersion: 2, deletedAt: null },
        spec: {
          title: 'Review decision', description: 'Approved review only', category: 'approval',
          severity: 'info', status: 'open', attention: false, recommended_action: '',
          topics: [], relations: [], created_by: 'reviewer', decision: { ...decision, decided_at: 2 },
        },
      } }));
      const protectedJournal = journalHarness('protected-journal');
      const messageJournal = journalHarness('communication-journal');
      let run = 0;
      const agent = new DesktopChatAgent({
        ...options(callModel),
        resolveDependencies: () => run++ === 0
          ? { listTools: async () => tools, callTool: protectedTool, journal: protectedJournal }
          : {
              listTools: async () => [{ name: messageTool, inputSchema: { type: 'object', properties: {} } }],
              callTool: messageToolCall, journal: messageJournal,
            },
      });
      const input = { mode: 'chat-completions' as const, url: 'https://example.test', model: 'test', headers: {} };
      const protectedRun = await agent.start({ ...input, message: 'Delete the protected topic' });
      const trustedConfirmation = protectedRun.pendingConfirmation!.id;
      expect(protectedRun.status).toBe('awaiting_confirmation');
      const resolveConfirmation = vi.spyOn(agent, 'resolveConfirmation');
      const communication = await agent.start({ ...input, message: 'Record an approval decision, not execution permission' });
      expect(communication.status).toBe('succeeded');
      expect(messageToolCall).toHaveBeenCalledWith(messageTool, messageArguments);
      expect(resolveConfirmation).not.toHaveBeenCalled();
      expect(protectedTool).not.toHaveBeenCalled();
      expect(protectedJournal.current()?.status).toBe('awaiting_confirmation');
      expect(protectedJournal.current()?.events.some((event) => event.type === 'confirmation_resolved')).toBe(false);

      await agent.resolveConfirmation(trustedConfirmation, true);
      expect(protectedTool.mock.calls).toEqual([['ws-topic-delete', { id: 'protected-topic' }]]);
      expect(protectedJournal.current()?.events.filter((event) => event.type === 'confirmation_resolved')).toHaveLength(1);
    });

  it('runs two topic queries concurrently and finalizes their independent journals out of order', async () => {
    const firstModel = deferred<unknown>();
    const secondModel = deferred<unknown>();
    const callModel = vi.fn().mockImplementationOnce(() => firstModel.promise).mockImplementationOnce(() => secondModel.promise);
    const journals = [journalHarness('first-journal'), journalHarness('second-journal')];
    let next = 0;
    const agent = new DesktopChatAgent({
      ...options(callModel),
      resolveDependencies: () => ({ listTools: async () => tools, callTool: vi.fn(), journal: journals[next++] }),
    });
    const input = { mode: 'chat-completions' as const, url: 'https://example.test', model: 'test', headers: {} };
    let firstFinished = false;
    const first = agent.start({ ...input, message: 'First query', context: { kind: 'Topic', routeKind: 'topic', identifier: 'first', title: 'First' } });
    void first.then(() => { firstFinished = true; });
    const second = agent.start({ ...input, message: 'Second query', context: { kind: 'Topic', routeKind: 'topic', identifier: 'second', title: 'Second' } });
    await vi.waitFor(() => expect(callModel).toHaveBeenCalledTimes(2));
    secondModel.resolve({ choices: [{ message: { content: 'Second response' } }] });
    expect(await second).toMatchObject({ journalId: 'second-journal', message: 'Second response', status: 'succeeded' });
    expect(firstFinished).toBe(false);
    expect(journals[0].current()?.status).toBe('running');
    firstModel.resolve({ choices: [{ message: { content: 'First response' } }] });
    expect(await first).toMatchObject({ journalId: 'first-journal', message: 'First response', status: 'succeeded' });
    expect(journals[0].current()?.primaryScope.id).toBe('first');
    expect(journals[1].current()?.primaryScope.id).toBe('second');
  });

  it('executes Copilot proposals through the existing tool loop and journals the actual provider', async () => {
    const callModel = vi.fn();
    const callTool = vi.fn(async () => ({ ok: true, result: { title: 'Roadmap' } }));
    const journal = schemaValidatingJournalHarness();
    const modelTurn = vi.fn()
      .mockResolvedValueOnce({
        text: '', calls: [{ id: 'copilot-read', name: 'ws-workstream-read', arguments: { id: 'roadmap' } }],
        assistantMessage: { role: 'assistant', content: '' },
      })
      .mockResolvedValueOnce({ text: 'Roadmap found.', calls: [] });
    const result = await new DesktopChatAgent(options(callModel, callTool, journal)).start({
      mode: 'chat-completions', provider: 'copilot', url: 'copilot://local', model: 'auto',
      message: 'Read roadmap', headers: {}, modelTurn,
    });
    expect(result).toMatchObject({ status: 'succeeded', message: 'Roadmap found.' });
    expect(callTool).toHaveBeenCalledWith('ws-workstream-read', { id: 'roadmap' });
    expect(callModel).not.toHaveBeenCalled();
    expect(journal.current()?.provider).toEqual({ endpoint: 'copilot://local', mode: 'copilot', model: 'auto' });
    expect(modelTurn.mock.calls[1][0].chatMessages).toContainEqual(expect.objectContaining({ role: 'tool' }));
  });

  it('requires confirmation for Copilot destructive proposals and never calls Azure', async () => {
    const callModel = vi.fn();
    const callTool = vi.fn(async () => ({ ok: true, result: {} }));
    const modelTurn = vi.fn()
      .mockResolvedValueOnce({
        text: '', calls: [{ id: 'delete-call', name: 'ws-topic-delete', arguments: { id: 'old-topic' } }],
      })
      .mockResolvedValueOnce({ text: 'Cancelled.', calls: [] });
    const agent = new DesktopChatAgent(options(callModel, callTool));
    const pending = await agent.start({
      mode: 'chat-completions', provider: 'copilot', url: 'copilot://local', model: 'auto',
      message: 'Delete old topic', headers: {}, modelTurn,
    });
    expect(pending.pendingConfirmation).toBeDefined();
    expect(callTool).not.toHaveBeenCalled();
    await agent.resolveConfirmation(pending.pendingConfirmation!.id, false);
    expect(callTool).not.toHaveBeenCalled();
    expect(callModel).not.toHaveBeenCalled();
  });

  it('aborts a provider model turn when the environment changes', async () => {
    const callModel = vi.fn();
    const started = deferred<AbortSignal>();
    const modelTurn = vi.fn((_conversation, _timeout, signal: AbortSignal) => {
      started.resolve(signal);
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      });
    });
    const agent = new DesktopChatAgent(options(callModel));
    const run = agent.start({
      mode: 'chat-completions', provider: 'copilot', url: 'copilot://local', model: 'auto',
      message: 'Read', headers: {}, modelTurn,
    });
    const signal = await started.promise;
    await agent.reset();
    expect(signal.aborted).toBe(true);
    expect(await run).toMatchObject({ status: 'interrupted' });
    expect(callModel).not.toHaveBeenCalled();
  });

  it('allows 60 seconds for each model request by default', async () => {
    const callModel = vi.fn(async () => ({ choices: [{ message: { content: 'Done.' } }] }));

    await new DesktopChatAgent(options(callModel)).start({
      mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'read', headers: {},
    });

    expect(DESKTOP_MODEL_REQUEST_TIMEOUT_MS).toBe(60_000);
    expect(callModel).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 60_000 }));
  });

  it('allows 270 seconds for the total tool run while preserving the per-request cap', async () => {
    const callModel = vi.fn(async () => ({ choices: [{ message: { content: 'Done.' } }] }));
    let firstClockRead = true;
    const agent = new DesktopChatAgent({
      ...options(callModel),
      now: () => {
        if (firstClockRead) {
          firstClockRead = false;
          return 0;
        }
        return 240_000;
      },
    });

    const result = await agent.start({
      mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'read', headers: {},
    });

    expect(DESKTOP_DEFAULT_TOTAL_TOOL_RUN_TIMEOUT_MS).toBe(270_000);
    expect(callModel).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 30_000 }));
    expect(result.status).toBe('succeeded');
  });

  it('includes selected document identity and deictic-reference rules in model instructions', async () => {
    const callModel = vi.fn(async () => ({ id: 'resp_1', output_text: 'Found it.' }));
    const agent = new DesktopChatAgent(options(callModel));

    await agent.start({
      mode: 'responses',
      url: 'https://example.test',
      model: 'test',
      message: 'What is blocking this?',
      headers: {},
      context: { kind: 'topic', routeKind: 'topic', identifier: 'selected-topic', title: 'Selected topic' },
    });

    const instructions = callModel.mock.calls[0][0].body.instructions as string;
    expect(instructions).toContain('Selected document: kind="topic", identifier="selected-topic", title="Selected topic".');
    expect(instructions).toContain('"this", "it", and "current document"');
    expect(instructions).toContain('Use this exact kind and identifier in tool calls');
  });

  it('injects mentioned-app instructions and tools into only that model request', async () => {
    const callModel = vi.fn(async () => ({ id: 'resp_app', output_text: 'Ready.' }));
    const agent = new DesktopChatAgent(options(callModel));

    await agent.start({
      mode: 'responses',
      url: 'https://example.test',
      model: 'test',
      message: '@tasks add one',
      headers: {},
      appTools: {
        tools: [{
          name: 'app__tasks__app-contract-get',
          description: 'Get live contract.',
          inputSchema: { type: 'object', properties: {} },
        }],
        callTool: vi.fn(),
        systemInstructions: 'Ask @tasks for its live contract first, then plan resource relationships.',
      },
    });

    const body = callModel.mock.calls[0][0].body;
    expect(body.instructions).toContain('live contract first');
    expect(JSON.stringify(body.tools)).toContain('app__tasks__app-contract-get');
  });

  it('dispatches multiple read/create calls and continues to a final response', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ id: 'chatcmpl_1', usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }, choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
        { id: 'a', function: { name: 'ws-workstream-read', arguments: '{"id":"roadmap"}' } },
        { id: 'b', function: { name: 'ws-topic-create', arguments: '{"title":"Ship it"}' } },
      ] } }] })
      .mockResolvedValueOnce({ id: 'chatcmpl_2', usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 }, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Done.' } }] });
    const callTool = vi.fn()
      .mockResolvedValueOnce({ ok: true, result: { id: 'roadmap' } })
      .mockResolvedValueOnce({ ok: true, result: { id: 'ship-it' } });
    const journal = journalHarness();
    const agent = new DesktopChatAgent(options(callModel, callTool, journal));
    const result = await agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'do it', headers: {} });
    expect(result).toMatchObject({ journalId: 'journal-1', message: 'Done.', status: 'succeeded', mutated: true, navigation: { kind: 'topic', identifier: 'ship-it' } });
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(journal.current()).toMatchObject({
      status: 'succeeded',
      completion: { mutated: true, usage: { inputTokens: 30, outputTokens: 5, totalTokens: 35 } },
    });
    expect(journal.current()?.events.map((event) => event.type)).toEqual([
      'model_turn', 'tool_call', 'tool_call', 'tool_result', 'tool_result', 'model_turn',
    ]);
    expect(journal.current()?.events[0]).toMatchObject({ providerResponseId: 'chatcmpl_1', finishReason: 'tool_calls' });
    expect(journal.current()?.events.at(-1)).toMatchObject({ providerResponseId: 'chatcmpl_2', finishReason: 'stop' });
    expect(journal.current()?.entityRefs).toContainEqual(expect.objectContaining({ kind: 'Workstream', id: 'roadmap', relation: 'referenced' }));
    expect(journal.current()?.entityRefs).toContainEqual(expect.objectContaining({ kind: 'Topic', id: 'ship-it', relation: 'mutated' }));
  });

  it('dispatches a title-only workstream create without inventing a id', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
        { id: 'a', function: { name: 'ws-workstream-create', arguments: '{"title":"SunsetChess"}' } },
      ] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: 'Created.' } }] });
    const callTool = vi.fn(async () => ({ ok: true, result: { id: 'sunset-chess' } }));
    const agent = new DesktopChatAgent({
      ...options(callModel, callTool),
      listTools: async () => [{
        name: 'ws-workstream-create',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
      }],
    });

    await agent.start({
      mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'create SunsetChess', headers: {},
    });

    expect(callTool).toHaveBeenCalledWith('ws-workstream-create', { title: 'SunsetChess' });
  });

  it('classifies workstream reorder calls as mutations', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
        { id: 'a', function: { name: 'ws-workstream-reorder', arguments: '{"updates":[]}' } },
      ] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: 'Done.' } }] });
    const journal = journalHarness();
    const agent = new DesktopChatAgent({
      ...options(callModel, undefined, journal),
      listTools: async () => [
        { name: 'ws-workstream-reorder', inputSchema: { type: 'object', properties: { updates: { type: 'array' } } } },
      ],
    });

    const result = await agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'reorder', headers: {} });

    expect(result.mutated).toBe(true);
    expect(journal.current()?.completion?.mutated).toBe(true);
  });

  it('classifies topic transfer calls as mutations', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
        { id: 'a', function: { name: 'ws-topic-transfer', arguments: '{"id":"parent","sourceWorkstream":"one","targetWorkstream":"two"}' } },
      ] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: 'Done.' } }] });
    const journal = journalHarness();
    const agent = new DesktopChatAgent({
      ...options(callModel, undefined, journal),
      listTools: async () => [
        { name: 'ws-topic-transfer', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
      ],
    });

    const result = await agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'transfer', headers: {} });

    expect(result.mutated).toBe(true);
    expect(journal.current()?.completion?.mutated).toBe(true);
  });

  it.each(['acknowledge', 'resolve', 'reopen', 'restore'])(
    'preserves %s mutations when a later model request fails',
    async (action) => {
      const toolName = `ws-agent-message-${action}`;
      const callTool = vi.fn(async () => ({ ok: true, result: { id: 'message-1' } }));
      const journal = journalHarness();
      const callModel = vi.fn()
        .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
          { id: 'a', function: { name: toolName, arguments: '{"id":"message-1"}' } },
        ] } }] })
        .mockRejectedValueOnce(new Error('follow-up request failed'));
      const agent = new DesktopChatAgent({
        ...options(callModel, callTool, journal),
        listTools: async () => [{ name: toolName, inputSchema: { type: 'object', properties: { id: { type: 'string' } } } }],
      });

      const result = await agent.start({
        mode: 'chat-completions',
        url: 'https://example.test',
        model: 'test',
        message: `Mark message ${action}`,
        headers: {},
      });

      expect(callTool).toHaveBeenCalledWith(toolName, { id: 'message-1' });
      expect(result).toMatchObject({ status: 'failed', mutated: true });
      expect(journal.current()?.completion?.mutated).toBe(true);
      expect(journal.current()?.entityRefs).toContainEqual(expect.objectContaining({
        kind: 'AgentMessage',
        id: 'message-1',
        relation: 'mutated',
      }));
    },
  );

  it('creates the durable journal before the first model request and strips endpoint secrets', async () => {
    const order: string[] = [];
    const journal = journalHarness();
    const createJournal = journal.create.getMockImplementation()!;
    journal.create.mockImplementationOnce(async (input) => {
      order.push('journal');
      expect(input.provider.endpoint).toBe('https://example.test/v1/responses');
      return createJournal(input);
    });
    const callModel = vi.fn(async () => { order.push('model'); return { id: 'resp_1', output_text: 'Done.' }; });
    await new DesktopChatAgent(options(callModel, undefined, journal)).start({
      mode: 'responses', url: 'https://user:pass@example.test/v1/responses?api_key=secret', model: 'test', message: 'read', headers: { authorization: 'secret' },
    });
    expect(order).toEqual(['journal', 'model']);
    expect(journal.create.mock.calls[0][0]).not.toHaveProperty('headers');
  });

  it('records and finalizes an unexpected post-journal failure as retryable', async () => {
    const journal = journalHarness();
    journal.append.mockRejectedValueOnce(new Error('temporary append failure'));
    const agent = new DesktopChatAgent(options(
      vi.fn(async () => ({ id: 'resp_1', output_text: 'Done.' })),
      undefined,
      journal,
    ));

    const result = await agent.start({
      mode: 'responses', url: 'https://example.test', model: 'test', message: 'read', headers: {},
    });

    expect(result).toMatchObject({ status: 'failed', message: expect.stringContaining('temporary append failure') });
    expect(journal.current()).toMatchObject({ status: 'failed', completion: { stopReason: 'unexpected_error' } });
    expect(journal.current()?.events.at(-1)).toMatchObject({
      type: 'run_error', stage: 'agent_run', code: 'unexpected_error', retryable: true,
    });
  });

  it('cannot execute a destructive call before explicit confirmation', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
        { id: 'a', function: { name: 'ws-topic-delete', arguments: '{"id":"old"}' } },
      ] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: 'Deleted.' } }] });
    const callTool = vi.fn(async () => ({ ok: true, result: {} }));
    const journal = journalHarness();
    const agent = new DesktopChatAgent(options(callModel, callTool, journal));
    const pending = await agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'delete old', headers: {} });
    expect(pending.journalId).toBe('journal-1');
    expect(pending.status).toBe('awaiting_confirmation');
    expect(pending.pendingConfirmation).toEqual({ id: 'confirm-1', tool: 'ws-topic-delete', arguments: { id: 'old' } });
    const resolveConfirmation = vi.spyOn(agent, 'resolveConfirmation');
    const agentMessageUpdate = vi.fn().mockResolvedValue({});
    await recordAgentMessageDecision({ agentMessageUpdate } as never, 'approval-message', {
      outcome: 'approved', decided_by: 'Human reviewer', reason: 'Records review only, not tool execution authority.',
    });
    expect(agentMessageUpdate).toHaveBeenCalledWith({
      id: 'approval-message',
      decision: { outcome: 'approved', decided_by: 'Human reviewer', reason: 'Records review only, not tool execution authority.' },
    });
    expect(resolveConfirmation).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
    expect(journal.current()?.status).toBe('awaiting_confirmation');
    const result = await agent.resolveConfirmation('confirm-1', true);
    expect(result.journalId).toBe('journal-1');
    expect(callTool).toHaveBeenCalledWith('ws-topic-delete', { id: 'old' });
    expect(result.message).toBe('Deleted.');
    expect(journal.current()?.events.map((event) => event.type)).toEqual([
      'model_turn', 'tool_call', 'confirmation_requested', 'confirmation_resolved', 'tool_result', 'model_turn',
    ]);
  });

  it('approves repeated app create calls as one bounded batch while logging each result', async () => {
    const playerCreate = {
      name: 'app__sunset-chess__player-create',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, club: { type: 'string' } },
        required: ['name'],
      },
    };
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
        { id: 'player-1', function: { name: playerCreate.name, arguments: '{"name":"Ava","club":"Sunset"}' } },
        { id: 'player-2', function: { name: playerCreate.name, arguments: '{"name":"Milo","club":"Sunset"}' } },
        { id: 'player-3', function: { name: playerCreate.name, arguments: '{"name":"Nora","club":"Sunset"}' } },
      ] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: 'Created three players.' } }] });
    const callTool = vi.fn(async (_name, args) => ({ ok: true, result: { id: args.name } }));
    const journal = journalHarness();
    const agent = new DesktopChatAgent(options(callModel, callTool, journal));

    const pending = await agent.start({
      mode: 'chat-completions',
      url: 'https://example.test',
      model: 'test',
      message: 'Create three Sunset players',
      headers: {},
      appTools: {
        tools: [playerCreate],
        callTool,
        systemInstructions: 'Use Sunset Chess tools.',
        requiresConfirmation: () => true,
      },
    });

    expect(pending.pendingConfirmation).toEqual({
      id: 'confirm-1',
      tool: playerCreate.name,
      batchCount: 3,
      arguments: {},
      batchActions: [{
        tool: playerCreate.name,
        count: 3,
        summary: 'Create 3 players',
        arguments: {
          club: 'Sunset',
          name: '<varies across 3 calls>',
        },
      }],
    });
    expect(callTool).not.toHaveBeenCalled();
    const result = await agent.resolveConfirmation('confirm-1', true);
    expect(result).toMatchObject({ status: 'succeeded', message: 'Created three players.' });
    expect(callTool).toHaveBeenCalledTimes(3);
    expect(journal.current()?.events.filter((event) => event.type === 'confirmation_requested')).toHaveLength(1);
    expect(journal.current()?.events.filter((event) => event.type === 'confirmation_resolved')).toHaveLength(1);
    expect(journal.current()?.events.filter((event) => event.type === 'tool_result')).toHaveLength(3);
    expect(journal.current()?.events.find((event) => event.type === 'confirmation_requested')).toMatchObject({
      prompt: 'Confirm 3 mutating actions',
      payload: {
        count: 3,
        actions: [{
          tool: playerCreate.name,
          count: 3,
          summary: 'Create 3 players',
          arguments: { club: 'Sunset', name: '<varies across 3 calls>' },
        }],
      },
    });
  });

  it('uses one approval for mixed mutating tool classes and lists each action group', async () => {
    const cancelGame = { name: 'app__sunset-chess__game-cancel', inputSchema: { type: 'object', properties: {} } };
    const deletePlayer = { name: 'app__sunset-chess__player-delete', inputSchema: { type: 'object', properties: {} } };
    const queryResource = { name: 'app__sunset-chess__resource-query', inputSchema: { type: 'object', properties: {} } };
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { tool_calls: [
        { id: 'query', function: { name: queryResource.name, arguments: '{"type":"game"}' } },
        { id: 'cancel-1', function: { name: cancelGame.name, arguments: '{"id":"game-1"}' } },
        { id: 'cancel-2', function: { name: cancelGame.name, arguments: '{"id":"game-2"}' } },
        { id: 'delete-1', function: { name: deletePlayer.name, arguments: '{"id":"player-1"}' } },
        { id: 'delete-2', function: { name: deletePlayer.name, arguments: '{"id":"player-2"}' } },
        { id: 'delete-3', function: { name: deletePlayer.name, arguments: '{"id":"player-3"}' } },
      ] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: 'Database cleared.' } }] });
    const callTool = vi.fn(async () => ({ ok: true, result: {} }));
    const agent = new DesktopChatAgent(options(callModel, callTool));

    const pending = await agent.start({
      mode: 'chat-completions',
      url: 'https://example.test',
      model: 'test',
      message: 'Clear the Sunset Chess database',
      headers: {},
      appTools: {
        tools: [queryResource, cancelGame, deletePlayer],
        callTool,
        systemInstructions: 'Use Sunset Chess tools.',
        requiresConfirmation: (name) => name !== queryResource.name,
      },
    });

    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenLastCalledWith(queryResource.name, { type: 'game' });
    expect(pending.pendingConfirmation).toMatchObject({
      batchCount: 5,
      batchActions: [
        { tool: cancelGame.name, count: 2, summary: 'Cancel 2 games' },
        { tool: deletePlayer.name, count: 3, summary: 'Delete 3 players' },
      ],
    });
    const result = await agent.resolveConfirmation('confirm-1', true);
    expect(result.status).toBe('succeeded');
    expect(callTool).toHaveBeenCalledTimes(6);
  });

  it('asks for new approval when a later model turn expands a create batch', async () => {
    const playerCreate = { name: 'app__sunset-chess__player-create', inputSchema: { type: 'object', properties: {} } };
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { tool_calls: [
        { id: 'player-1', function: { name: playerCreate.name, arguments: '{"name":"Ava"}' } },
        { id: 'player-2', function: { name: playerCreate.name, arguments: '{"name":"Milo"}' } },
      ] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { tool_calls: [
        { id: 'player-3', function: { name: playerCreate.name, arguments: '{"name":"Nora"}' } },
      ] } }] });
    const callTool = vi.fn(async () => ({ ok: true, result: {} }));
    let confirmation = 0;
    const agent = new DesktopChatAgent({
      ...options(callModel, callTool),
      createId: () => `confirm-${++confirmation}`,
    });
    const input = {
      mode: 'chat-completions' as const,
      url: 'https://example.test',
      model: 'test',
      message: 'Create players',
      headers: {},
      appTools: {
        tools: [playerCreate],
        callTool,
        systemInstructions: 'Use Sunset Chess tools.',
        requiresConfirmation: () => true,
      },
    };

    expect((await agent.start(input)).pendingConfirmation).toMatchObject({ id: 'confirm-1', batchCount: 2 });
    const expanded = await agent.resolveConfirmation('confirm-1', true);
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(expanded.pendingConfirmation).toMatchObject({
      id: 'confirm-2',
      tool: playerCreate.name,
      arguments: { name: 'Nora' },
    });
  });

  it('retries failed create arguments without duplicating successful creates', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { tool_calls: [
        { id: 'first-success', function: { name: 'ws-topic-create', arguments: '{"title":"A"}' } },
        { id: 'first-failure', function: { name: 'ws-topic-create', arguments: '{"title":"B"}' } },
      ] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { tool_calls: [
        { id: 'duplicate-success', function: { name: 'ws-topic-create', arguments: '{"title":"A"}' } },
        { id: 'retry-failure', function: { name: 'ws-topic-create', arguments: '{"title":"B"}' } },
      ] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: 'Done.' } }] });
    const callTool = vi.fn()
      .mockResolvedValueOnce({ ok: true, result: { id: 'a' } })
      .mockResolvedValueOnce({ ok: false, error: 'temporary failure' })
      .mockResolvedValueOnce({ ok: true, result: { id: 'b' } });
    const journal = journalHarness();

    const result = await new DesktopChatAgent(options(callModel, callTool, journal)).start({
      mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'Create A and B', headers: {},
    });

    expect(result.status).toBe('succeeded');
    expect(callTool).toHaveBeenCalledTimes(3);
    expect(callTool.mock.calls.map(([, args]) => args)).toEqual([
      { title: 'A' },
      { title: 'B' },
      { title: 'B' },
    ]);
    const calls = journal.current()?.events.filter((event) => event.type === 'tool_call');
    expect(calls?.find((event) => event.callId === 'duplicate-success')).toMatchObject({ dedupedOfCallId: 'first-success' });
    expect(calls?.find((event) => event.callId === 'retry-failure')).toMatchObject({ retryOfCallId: 'first-failure' });
  });

  it('rejects and clears pending confirmations when the environment resets', async () => {
    const callModel = vi.fn().mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
      { id: 'a', function: { name: 'ws-topic-delete', arguments: '{"id":"old"}' } },
    ] } }] });
    const journal = journalHarness();
    const agent = new DesktopChatAgent(options(callModel, undefined, journal));
    await agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'delete old', headers: {} });

    await agent.reset();

    await expect(agent.resolveConfirmation('confirm-1', true)).rejects.toThrow('no longer exists');
    expect(journal.current()).toMatchObject({
      status: 'cancelled',
      completion: { stopReason: 'environment_changed', mutated: false },
    });
    expect(journal.current()?.events.at(-1)).toMatchObject({ type: 'confirmation_resolved', resolution: 'rejected' });
  });

  it('reset during callModel stops before tool execution and never reaches replacement persistence', async () => {
    const model = deferred<unknown>();
    const oldJournal = journalHarness();
    const replacementJournal = journalHarness();
    const oldCallTool = vi.fn(async () => ({ ok: true, result: {} }));
    const replacementCallTool = vi.fn(async () => ({ ok: true, result: {} }));
    let replacementSelected = false;
    const dependencies = () => replacementSelected
      ? { listTools: async () => tools, callTool: replacementCallTool, journal: replacementJournal }
      : { listTools: async () => tools, callTool: oldCallTool, journal: oldJournal };
    const agent = new DesktopChatAgent({
      ...options(vi.fn(() => model.promise), oldCallTool, oldJournal),
      resolveDependencies: dependencies,
    });
    const running = agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'read', headers: {} });
    await vi.waitFor(() => expect(oldJournal.create).toHaveBeenCalledOnce());
    const resetting = agent.reset();
    model.resolve({ choices: [{ message: { tool_calls: [
      { id: 'a', function: { name: 'ws-workstream-read', arguments: '{}' } },
    ] } }] });
    await resetting;
    replacementSelected = true;
    const result = await running;

    expect(result.message).toContain('environment changed');
    expect(result.status).toBe('interrupted');
    expect(oldCallTool).not.toHaveBeenCalled();
    expect(replacementCallTool).not.toHaveBeenCalled();
    expect(replacementJournal.append).not.toHaveBeenCalled();
    expect(replacementJournal.finalize).not.toHaveBeenCalled();
    expect(oldJournal.finalize).toHaveBeenCalledOnce();
    expect(oldJournal.current()).toMatchObject({
      status: 'interrupted', completion: { stopReason: 'environment_changed' },
    });
    expect(oldJournal.current()?.events.at(-1)).toMatchObject({ type: 'run_error', code: 'environment_changed' });
  });

  it('reset during callTool waits, persists only to the old journal, and finalizes once', async () => {
    const tool = deferred<{ ok: true; result: { id: string } }>();
    const oldJournal = journalHarness();
    const replacementJournal = journalHarness();
    const oldCallTool = vi.fn(() => tool.promise);
    const replacementCallTool = vi.fn(async () => ({ ok: true, result: {} }));
    let replacementSelected = false;
    const agent = new DesktopChatAgent({
      ...options(vi.fn(async () => ({ choices: [{ message: { tool_calls: [
        { id: 'a', function: { name: 'ws-workstream-read', arguments: '{"id":"roadmap"}' } },
      ] } }] })), oldCallTool, oldJournal),
      resolveDependencies: () => replacementSelected
        ? { listTools: async () => tools, callTool: replacementCallTool, journal: replacementJournal }
        : { listTools: async () => tools, callTool: oldCallTool, journal: oldJournal },
    });
    const running = agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'read', headers: {} });
    await vi.waitFor(() => expect(oldCallTool).toHaveBeenCalledOnce());
    const resetting = agent.reset();
    tool.resolve({ ok: true, result: { id: 'roadmap' } });
    await resetting;
    replacementSelected = true;
    const result = await running;

    expect(result.message).toContain('environment changed');
    expect(replacementCallTool).not.toHaveBeenCalled();
    expect(replacementJournal.append).not.toHaveBeenCalled();
    expect(replacementJournal.finalize).not.toHaveBeenCalled();
    expect(oldJournal.finalize).toHaveBeenCalledOnce();
    expect(oldJournal.current()).toMatchObject({
      status: 'interrupted', completion: { stopReason: 'environment_changed' },
    });
    expect(oldJournal.current()?.events.filter((event) => event.type === 'tool_result')).toEqual([]);
  });

  it('preserves a successful mutation when reset interrupts its in-flight tool call', async () => {
    const tool = deferred<{ ok: true; result: { id: string } }>();
    const journal = journalHarness();
    const callTool = vi.fn(() => tool.promise);
    const agent = new DesktopChatAgent(options(vi.fn(async () => ({ choices: [{ message: { tool_calls: [
      { id: 'a', function: { name: 'ws-topic-create', arguments: '{"title":"Created"}' } },
    ] } }] })), callTool, journal));
    const running = agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'create', headers: {} });
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledOnce());

    const resetting = agent.reset();
    tool.resolve({ ok: true, result: { id: 'created' } });
    await resetting;
    const result = await running;

    expect(result).toMatchObject({ status: 'interrupted', mutated: true });
    expect(journal.current()).toMatchObject({
      status: 'interrupted', completion: { stopReason: 'environment_changed', mutated: true },
    });
  });

  it('cancellation is fed back without executing the destructive call', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ id: 'resp_1', output: [{ type: 'function_call', call_id: 'a', name: 'ws-topic-delete', arguments: '{"id":"old"}' }] })
      .mockResolvedValueOnce({ id: 'resp_2', output_text: 'Cancelled.' });
    const callTool = vi.fn();
    const journal = journalHarness();
    const agent = new DesktopChatAgent(options(callModel, callTool, journal));
    await agent.start({ mode: 'responses', url: 'https://example.test', model: 'test', message: 'delete old', headers: {} });
    const result = await agent.resolveConfirmation('confirm-1', false);
    expect(callTool).not.toHaveBeenCalled();
    expect(result.status).toBe('cancelled');
    expect(result.progress.at(-1)?.status).toBe('cancelled');
    expect(callModel.mock.calls[1][0].body).toMatchObject({ previous_response_id: 'resp_1' });
    expect(journal.current()).toMatchObject({ status: 'cancelled', completion: { stopReason: 'user_rejected' } });
    expect(journal.current()?.events.map((event) => event.type)).toEqual([
      'model_turn', 'tool_call', 'confirmation_requested', 'confirmation_resolved', 'tool_result', 'model_turn',
    ]);
  });

  it('feeds failures and schema back so the model can retry', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'a', function: { name: 'ws-topic-create', arguments: '{}' } }] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: 'Fixed.' } }] });
    const callTool = vi.fn(async () => ({ ok: false, error: 'title is required' }));
    const agent = new DesktopChatAgent(options(callModel, callTool));
    const result = await agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'create', headers: {} });
    const continuation = callModel.mock.calls[1][0].body.messages.at(-1).content as string;
    expect(continuation).toContain('title is required');
    expect(continuation).toContain('"schema"');
    expect(result.message).toBe('Fixed.');
  });

  it('links a corrected call to the preceding failed call and executes it', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'failed', function: { name: 'ws-topic-create', arguments: '{}' } }] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'corrected', function: { name: 'ws-topic-create', arguments: '{"title":"Fixed"}' } }] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: 'Done.' } }] });
    const callTool = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'title is required' })
      .mockResolvedValueOnce({ ok: true, result: { id: 'fixed' } });
    const journal = journalHarness();
    await new DesktopChatAgent(options(callModel, callTool, journal)).start({
      mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'create', headers: {},
    });

    expect(callTool).toHaveBeenCalledTimes(2);
    const calls = journal.current()?.events.filter((event) => event.type === 'tool_call');
    expect(calls?.[1]).toMatchObject({ callId: 'corrected', retryOfCallId: 'failed' });
    expect(calls?.[1]).not.toHaveProperty('dedupedOfCallId');
  });

  it('chains repeated corrected failures to the immediately preceding failed call in Responses mode', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ id: 'resp_1', output: [{ type: 'function_call', call_id: 'failed', name: 'ws-topic-create', arguments: '{}' }] })
      .mockResolvedValueOnce({ id: 'resp_2', output: [{ type: 'function_call', call_id: 'correction-1', name: 'ws-topic-create', arguments: '{"title":"First"}' }] })
      .mockResolvedValueOnce({ id: 'resp_3', output: [{ type: 'function_call', call_id: 'correction-2', name: 'ws-topic-create', arguments: '{"title":"Second"}' }] })
      .mockResolvedValueOnce({ id: 'resp_4', output_text: 'Done.' });
    const callTool = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'title is required' })
      .mockResolvedValueOnce({ ok: false, error: 'title already exists' })
      .mockResolvedValueOnce({ ok: true, result: { id: 'second' } });
    const journal = journalHarness();
    await new DesktopChatAgent(options(callModel, callTool, journal)).start({
      mode: 'responses', url: 'https://example.test', model: 'test', message: 'create', headers: {},
    });

    expect(callTool).toHaveBeenCalledTimes(3);
    const calls = journal.current()?.events.filter((event) => event.type === 'tool_call');
    expect(calls?.[1]).toMatchObject({ callId: 'correction-1', retryOfCallId: 'failed' });
    expect(calls?.[2]).toMatchObject({ callId: 'correction-2', retryOfCallId: 'correction-1' });
  });

  it('stops at the iteration cap', async () => {
    const callModel = vi.fn(async () => ({ choices: [{ message: { role: 'assistant', tool_calls: [
      { id: crypto.randomUUID(), function: { name: 'ws-workstream-read', arguments: '{}' } },
    ] } }] }));
    const agent = new DesktopChatAgent({ ...options(callModel), maxIterations: 2 });
    const result = await agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'loop', headers: {} });
    expect(callModel).toHaveBeenCalledTimes(2);
    expect(result.message).toContain('Stopped after 2 model turns');
  });

  it('allows 24 model turns by default', async () => {
    const callModel = vi.fn(async () => ({ choices: [{ message: { role: 'assistant', tool_calls: [
      { id: crypto.randomUUID(), function: { name: 'ws-workstream-read', arguments: '{}' } },
    ] } }] }));
    const result = await new DesktopChatAgent(options(callModel)).start({
      mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'loop', headers: {},
    });

    expect(DESKTOP_DEFAULT_MAX_MODEL_TURNS).toBe(24);
    expect(callModel).toHaveBeenCalledTimes(DESKTOP_DEFAULT_MAX_MODEL_TURNS);
    expect(result.message).toContain('Stopped after 24 model turns');
  });

  it('keeps an exact successful mutation repeat dedupe-only', async () => {
    const repeated = { id: 'a', function: { name: 'ws-topic-create', arguments: '{"title":"One"}' } };
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', tool_calls: [repeated] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', tool_calls: [{ ...repeated, id: 'b' }] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: 'Done.' } }] });
    const callTool = vi.fn(async () => ({ ok: true, result: { id: 'one' } }));
    const journal = journalHarness();
    const agent = new DesktopChatAgent(options(callModel, callTool, journal));
    const result = await agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'create', headers: {} });
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(result.progress.at(-1)?.summary).toBe('Skipped duplicate call');
    const calls = journal.current()?.events.filter((event) => event.type === 'tool_call');
    expect(calls?.[1]).toMatchObject({ dedupedOfCallId: 'a' });
    expect(calls?.[1]).not.toHaveProperty('retryOfCallId');
  });

  it('returns a bounded result when a model HTTP call fails', async () => {
    const journal = journalHarness();
    const agent = new DesktopChatAgent(options(vi.fn(async () => { throw new Error('network unavailable'); }), undefined, journal));
    const result = await agent.start({ mode: 'responses', url: 'https://example.test', model: 'test', message: 'read', headers: {} });
    expect(result.message).toBe('Model request failed: network unavailable');
    expect(result.status).toBe('failed');
    expect(journal.current()).toMatchObject({ status: 'failed', completion: { stopReason: 'model_error' } });
    expect(journal.current()?.events.at(-1)).toMatchObject({ type: 'run_error', stage: 'model_request' });
  });

  it('persists malformed arguments as a parse failure without calling the tool', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { tool_calls: [{ id: 'bad', function: { name: 'ws-topic-create', arguments: '{' } }] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: 'Could not create it.' } }] });
    const callTool = vi.fn();
    const journal = journalHarness();
    await new DesktopChatAgent(options(callModel, callTool, journal)).start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'create', headers: {} });
    expect(callTool).not.toHaveBeenCalled();
    expect(journal.current()?.events.find((event) => event.type === 'tool_call')).toMatchObject({ callId: 'bad', argumentParseError: expect.stringContaining('invalid JSON') });
    expect(journal.current()?.events.find((event) => event.type === 'tool_result')).toMatchObject({ callId: 'bad', status: 'failure' });
  });

  it('stops before the model when journal creation fails', async () => {
    const callModel = vi.fn();
    const journal = journalHarness();
    journal.create.mockRejectedValueOnce(new Error('control plane unavailable'));
    await expect(new DesktopChatAgent(options(callModel, undefined, journal)).start({
      mode: 'responses', url: 'https://example.test', model: 'test', message: 'read', headers: {},
    })).rejects.toThrow('Command journal create failed: control plane unavailable');
    expect(callModel).not.toHaveBeenCalled();
  });

  it('stops execution and returns a failed terminal result when an incremental append fails', async () => {
    const callModel = vi.fn(async () => ({ choices: [{ message: { tool_calls: [{ id: 'a', function: { name: 'ws-workstream-read', arguments: '{}' } }] } }] }));
    const callTool = vi.fn();
    const journal = journalHarness();
    journal.append.mockRejectedValueOnce(new Error('write failed'));
    const result = await new DesktopChatAgent(options(callModel, callTool, journal)).start({
      mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'read', headers: {},
    });
    expect(result).toMatchObject({ status: 'failed', message: expect.stringContaining('Command journal append failed: write failed') });
    expect(journal.current()).toMatchObject({ status: 'failed', completion: { stopReason: 'unexpected_error' } });
    expect(callTool).not.toHaveBeenCalled();
  });

  it('retains the journal identity and terminal outcome when persistence fails, then saves without replay', async () => {
    const journal = journalHarness();
    journal.append.mockRejectedValue(new Error('journal unavailable'));
    journal.finalize.mockRejectedValue(new Error('journal unavailable'));
    const agent = new DesktopChatAgent(options(
      vi.fn(async () => ({ id: 'resp_1', output_text: 'Done.' })),
      undefined,
      journal,
    ));

    const result = await agent.start({
      mode: 'responses', url: 'https://example.test', model: 'test', message: 'read', headers: {},
    });
    expect(result).toMatchObject({
      journalId: 'journal-1', status: 'failed', persistenceError: expect.stringContaining('journal unavailable'),
    });
    expect(journal.current()?.status).toBe('running');
    expect(agent.diagnostics('journal-1').activeRunsOnThisDesktop).toBe(0);
    journal.finalize.mockImplementation(async input => ({
      ...journal.current()!, ...input, resourceVersion: 100,
    }));
    expect(await agent.retryTerminalPersistence('journal-1')).toMatchObject({
      journalId: 'journal-1', status: 'failed', resourceVersion: 100, persistenceError: undefined,
    });
  });

  it('reconciles an acknowledged-late terminal write instead of converting success to failure', async () => {
    const journal = journalHarness();
    const finalize = journal.finalize.getMockImplementation()!;
    journal.finalize.mockImplementationOnce(async input => {
      await finalize(input);
      throw new Error('Response lost after commit');
    });
    const callModel = vi.fn(async () => ({ id: 'resp_1', output_text: 'Done.' }));
    const result = await new DesktopChatAgent(options(callModel, undefined, journal)).start({
      mode: 'responses', url: 'https://example.test', model: 'test', message: 'read', headers: {},
    });
    expect(result).toMatchObject({ status: 'succeeded', message: 'Done.', persistenceError: undefined });
    expect(journal.finalize).toHaveBeenCalledOnce();
    expect(journal.read).toHaveBeenCalledOnce();
    expect(journal.current()?.status).toBe('succeeded');
    expect(callModel).toHaveBeenCalledOnce();
  });

  it('redacts credential keys and embedded secret values from persisted text and payloads', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { content: 'Using top-secret', tool_calls: [
        { id: 'a', function: { name: 'ws-workstream-read', arguments: '{"id":"roadmap","authorization":"Bearer hidden-value"}' } },
      ] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { content: 'Done with top-secret' } }] });
    const callTool = vi.fn(async () => ({ ok: true, result: { id: 'roadmap', note: 'token?api_key=hidden-value and top-secret' } }));
    const journal = journalHarness();
    await new DesktopChatAgent(options(callModel, callTool, journal)).start({
      mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'Use top-secret', headers: { authorization: 'top-secret' },
    });
    const persisted = JSON.stringify(journal.current());
    expect(persisted).not.toContain('top-secret');
    expect(persisted).not.toContain('hidden-value');
    expect(persisted).not.toContain('authorization');
    expect(persisted).toContain('[redacted]');
  });

  it('sends image data to the model without persisting it in the command journal', async () => {
    const imageData = 'data:image/png;base64,c2Vuc2l0aXZlLWltYWdlLWJ5dGVz';
    const callModel = vi.fn(async () => ({ id: 'resp_image', output_text: 'A diagram.' }));
    const journal = schemaValidatingJournalHarness();

    await new DesktopChatAgent(options(callModel, undefined, journal)).start({
      mode: 'responses',
      url: 'https://example.test',
      model: 'test',
      message: 'Describe this.',
      headers: {},
      images: [{
        id: 'attachment-1',
        dataUrl: imageData,
        filename: 'diagram.png',
        mimeType: 'image/png',
        qrPayloads: ['SC1:UE'],
      }],
    });

    expect(JSON.stringify(callModel.mock.calls[0][0].body)).toContain(imageData);
    expect(JSON.stringify(journal.current())).not.toContain(imageData);
    expect(journal.current()?.request.userText).toBe('Describe this.');
    expect(journal.current()?.request.attachments).toEqual([{
      id: 'attachment-1',
      filename: 'diagram.png',
      mimeType: 'image/png',
    }]);
    expect(callModel.mock.calls[0][0].body.instructions).toContain(
      '"diagram.png" is wm-attachment:attachment-1.',
    );
    expect(callModel.mock.calls[0][0].body.instructions).toContain(
      'use ws-topic-update to preserve its existing body and add Markdown',
    );
    expect(callModel.mock.calls[0][0].body.instructions).toContain(
      'A local QR decoder read this exact payload from the image: "SC1:UE".',
    );
  });

  it('stops before another HTTP call once the total time cap is reached', async () => {
    const callModel = vi.fn();
    let time = 0;
    const agent = new DesktopChatAgent({
      ...options(callModel),
      totalTimeoutMs: 50,
      now: () => { time += 60; return time; },
    });
    const result = await agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'read', headers: {} });
    expect(callModel).not.toHaveBeenCalled();
    expect(result.message).toContain('total tool-run time limit');
  });

  it('navigates a specific read from the canonical collection envelope', async () => {
    const callModel = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', tool_calls: [
        { id: 'a', function: { name: 'ws-workstream-read', arguments: '{"id":"roadmap","authorization":"Bearer hidden-value"}' } },
      ] } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: 'Opened.' } }] });
    const callTool = vi.fn(async () => ({ ok: true, result: { count: 1, workstreams: [{ id: 'roadmap' }] } }));
    const journal = schemaValidatingJournalHarness();
    const agent = new DesktopChatAgent(options(callModel, callTool, journal));
    const result = await agent.start({ mode: 'chat-completions', url: 'https://example.test', model: 'test', message: 'open roadmap', headers: {} });
    expect(result.navigation).toEqual({ kind: 'workstream', identifier: 'roadmap' });
    expect(journal.current()?.completion?.navigationTarget).toEqual({ kind: 'Workstream', id: 'roadmap',  });
    expect(journal.current()?.events.find((event) => event.type === 'tool_call')).toMatchObject({
      arguments: { id: 'roadmap', sensitiveField1: '[redacted]' },
    });
  });
});
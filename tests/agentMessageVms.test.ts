import { describe, expect, it, vi } from 'vitest';
import { ControlPlaneClient, ControlPlaneClientError, type AgentMessage, type Topic } from '../shared/controlPlaneClient';
import { agentMessageBubbleForTopic, agentMessageBubbleForTopics, agentMessageTopicIds, buildAgentMessageVMs, toAgentMessageVM } from '../shared/viewModels/agentMessageVms';
import { loadWorkstreamViewModel } from '../shared/viewModels/workstreamViewModel';
import { buildAgentMessagesPanel, buildTopicsPanel, buildWorkstreamTree } from '../shared/panelData';

function message(extra: Partial<AgentMessage> = {}): AgentMessage {
  return {
    id: 'message-1',  title: 'Review required', description: '# Original\n\n**Markdown**',
    agent_id: 'agent-1', agent_name: 'Review Agent',
    recommended_action: 'Review the proposal', category: 'approval', severity: 'info',
    status: 'open', attention: false, topics: ['topic-id'], relations: [],
    dedupe_key: null, created_by: 'agent', created_at: 10, updated_at: 20,
    resourceVersion: 1, ...extra,
  };
}

describe('canonical AgentMessage view models', () => {
  it('keeps the first authored Topic and deduplicates topics and canonical Topic relations in order', () => {
    expect(agentMessageTopicIds(message({
      topics: ['z-first', 'a-second', 'z-first'],
      relations: [{ kind: 'Workstream', id: 'ws' }, { kind: 'Topic', id: 'a-second' },
        { kind: 'Topic', id: 'third' }, { kind: 'Topic', id: 'third' }],
    }))).toEqual(['z-first', 'a-second', 'third']);
  });

  it('loads Workstream alert titles and type icons from existing catalogs and deduplicated metadata, retaining unavailable primaries', async () => {
    const client = new ControlPlaneClient({ resolveUrl: () => 'http://unused.invalid/mcp' });
    const topic = (id: string, title: string, status: Topic['status'] = 'open'): Topic => ({
      id, title, status, body: '', topicType: id === 'external' ? 'external-type' : id === 'open' ? 'unknown-type' : 'type',
      parents: [], workstreams: ['ws'], focusedWorkstreams: [],
      created_at: 1, updated_at: 1, resourceVersion: 1,
    });
    vi.spyOn(client, 'wsRead').mockResolvedValue([{
      id: 'ws', title: 'Workstream', status: 'progress', includeClosedTopics: false, closure: null,
      position: 0, opened_at: 1, updated_at: 1, closed_at: null, resourceVersion: 1,
    }]);
    const types = vi.spyOn(client, 'topicTypeRead').mockResolvedValue([
      { id: 'type', label: 'Bug', icon: 'bug', description: '', body_template: '', created_at: 1, updated_at: 1, resourceVersion: 1 },
      { id: 'external-type', label: 'Idea', icon: 'lightbulb', description: '', body_template: '', created_at: 1, updated_at: 1, resourceVersion: 1 },
    ]);
    const read = vi.spyOn(client, 'topicRead').mockImplementation(async (input = {}) => {
      expect(input).toHaveProperty('metadataOnly', true);
      if (input.id === 'denied') throw new ControlPlaneClientError('Topic read permission denied');
      if (input.id === 'missing') return [];
      if (input.id === 'external') return [topic('external', 'External Topic')];
      return [topic('closed', 'Closed Topic', 'closed'), topic('open', 'Open Topic')];
    });
    vi.spyOn(client, 'agentMessageRead').mockResolvedValue([
      message({ id: 'many', topics: ['closed', 'external', 'closed'],
        relations: [{ kind: 'Topic', id: 'external' }, { kind: 'Topic', id: 'open' }] }),
      message({ id: 'relation-only', topics: [], relations: [{ kind: 'Topic', id: 'closed' }] }),
      message({ id: 'missing-primary', topics: ['missing', 'external'], relations: [{ kind: 'Workstream', id: 'ws' }] }),
      message({ id: 'denied-primary', topics: ['denied'], relations: [{ kind: 'Workstream', id: 'ws' }] }),
      message({ id: 'wide', topics: [], relations: [{ kind: 'Workstream', id: 'ws' }] }),
      message({ id: 'unrelated', topics: ['unrelated'] }),
    ]);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const vm = await loadWorkstreamViewModel(client, 'ws');
      expect(vm?.topics.map(value => value.id)).toEqual(['open']);
      const byId = new Map(vm?.agentMessages.map(value => [value.id, value]));
      expect(byId.get('many')?.topicReferences).toEqual([
        { id: 'closed', title: 'Closed Topic', topicType: 'type', icon: 'bug' },
        { id: 'external', title: 'External Topic', topicType: 'external-type', icon: 'lightbulb' },
        { id: 'open', title: 'Open Topic', topicType: 'unknown-type', icon: null },
      ]);
      expect(byId.get('relation-only')?.topicReferences).toEqual([{ id: 'closed', title: 'Closed Topic', topicType: 'type', icon: 'bug' }]);
      expect(byId.get('missing-primary')?.topicReferences).toEqual([
        { id: 'missing', title: null, unavailableReason: 'Topic is missing or not readable.' },
        { id: 'external', title: 'External Topic', topicType: 'external-type', icon: 'lightbulb' },
      ]);
      expect(byId.get('denied-primary')?.topicReferences).toEqual([
        { id: 'denied', title: null, unavailableReason: 'Topic read permission denied' },
      ]);
      expect(byId.get('wide')?.topicReferences).toEqual([]);
      expect(byId.has('unrelated')).toBe(false);
      expect(read.mock.calls.map(([input]) => input)).toEqual([
        { workstream: 'ws', metadataOnly: true },
        { id: 'external', metadataOnly: true }, { id: 'missing', metadataOnly: true }, { id: 'denied', metadataOnly: true },
      ]);
      expect(warning).toHaveBeenCalledOnce();
      expect(types).toHaveBeenCalledExactlyOnceWith();
    } finally { vi.restoreAllMocks(); await client.dispose(); }
  });

  it('projects deadlines, orders open reminders by due time, and uses overdue display urgency without changing severity', () => {
    const messages = [
      message({ id: 'later', category: 'reminder', due_at: 200, attention: false }),
      message({ id: 'ordinary', attention: true }),
      message({ id: 'due', category: 'reminder', due_at: 100, attention: true }),
      message({ id: 'closed', category: 'reminder', due_at: 50, status: 'resolved', attention: false }),
    ];
    const vms = buildAgentMessageVMs(messages, ['topic-id']);
    expect(vms.map((vm) => vm.id)).toEqual(['due', 'later', 'ordinary', 'closed']);
    expect(vms[0]).toMatchObject({ category: 'reminder', dueAt: 100, severity: 'info' });
    expect(agentMessageBubbleForTopic(messages, 'topic-id')).toEqual({ count: 2, severity: 'overdue' });
    expect(messages[2].severity).toBe('info');
    expect(agentMessageBubbleForTopics(messages, { workstreamIds: ['ws'] })).toEqual({ count: 0, severity: null });
    const panel = buildAgentMessagesPanel({ available: true, agentMessages: messages });
    expect(panel.items.map((item) => item.id)).toEqual([
      'agent-message:due', 'agent-message:later', 'agent-message:ordinary', 'agent-message:closed',
    ]);
    expect(panel.items[0]).toMatchObject({ dueAt: 100, icon: 'history' });
  });

  it('preserves Markdown, canonical categories, lifecycle and object relations', () => {
    const original = message({
      relations: [{ kind: 'Workstream', id: 'ws-id' }], provenance: { agent: 'reviewer' },
      decision: { outcome: 'approved', decided_by: 'human', reason: 'Reviewed the design', decided_at: 15 },
    });
    const vm = toAgentMessageVM(original);
    expect(vm).toMatchObject({
      description: original.description, recommendedAction: original.recommended_action,
      category: 'approval', status: 'open', severity: 'info', attention: false,
      agentId: 'agent-1', agentName: 'Review Agent',
      relations: [{ kind: 'Workstream', id: 'ws-id' }], provenance: { agent: 'reviewer' },
      decision: { outcome: 'approved', decided_by: 'human', reason: 'Reviewed the design', decided_at: 15 },
      createdAt: 10, updatedAt: 20,
    });
    expect(vm.topics).not.toBe(original.topics);
    expect(vm.relations).not.toBe(original.relations);
  });
  it('scopes by topic id and preserves old resolved history indefinitely', () => {
    const messages = [
      message({ id: 'resolved', status: 'resolved', updated_at: 1 }),
      message({ id: 'other', topics: ['different-topic'] }),
    ];
    expect(buildAgentMessageVMs(messages, ['topic-id'], Date.now())).toMatchObject([{ id: 'resolved', dimmed: true }]);
  });
  it('sorts open then closed, newest-first without mutating input', () => {
    const messages = [
      message({ id: 'resolved', status: 'resolved' }),
      message({ id: 'older', updated_at: 10 }),
      message({ id: 'closed-copy', status: 'resolved' }),
      message({ id: 'newer', updated_at: 30 }),
    ];
    expect(buildAgentMessageVMs(messages, ['topic-id']).map((vm) => vm.id)).toEqual(['newer', 'older', 'resolved', 'closed-copy']);
    expect(messages.map((item) => item.id)).toEqual(['resolved', 'older', 'closed-copy', 'newer']);
  });
  it('derives a display title without rewriting the stored Markdown source', () => {
    const original = message({ title: ' ', description: '# Source title\n\nbody' });
    expect(toAgentMessageVM(original).title).toBe('# Source title');
    expect(original.title).toBe(' ');
    expect(original.description).toBe('# Source title\n\nbody');
  });
  it('counts only open explicit attention; informational completions never create badges', () => {
    const messages = [
      message({ id: 'human', attention: true }),
      message({ id: 'completion', category: 'completion' }),
      message({ id: 'resolved', status: 'resolved', attention: true }),
      message({ id: 'other', attention: true, topics: ['other'] }),
    ];
    expect(agentMessageBubbleForTopic(messages, 'topic-id')).toEqual({ count: 1, severity: 'info' });
  });
  it('deduplicates cross-topic attention and chooses canonical maximum severity', () => {
    const shared = message({ id: 'shared', attention: true, severity: 'warning', topics: ['topic-id', 'topic-two'] });
    const messages = [shared, shared, message({ id: 'error', attention: true, severity: 'error', topics: ['topic-two'] })];
    expect(agentMessageBubbleForTopics(messages, ['topic-id', 'topic-two'])).toEqual({ count: 2, severity: 'error' });
    expect(agentMessageBubbleForTopic(messages, 'missing')).toEqual({ count: 0, severity: null });
  });
  it('keeps canonical message history rows and same-id native routes, including resolved records', () => {
    const panel = buildAgentMessagesPanel({
      available: true,
      agentMessages: [message({ id: 'resolved', status: 'resolved' }), message({ id: 'request', attention: true })],
    });
    expect(panel.tab).toBe('agent-messages');
    expect(panel.items.map((row) => row.kind)).toEqual(['agent-message', 'agent-message']);
    expect(panel.items.map((row) => row.id)).toEqual(['agent-message:request', 'agent-message:resolved']);
    expect(panel.items[0].openUri).toContain('/agent-message/request');
  });
  it('uses canonical attention summaries in both topic panels and workstream trees', () => {
    const topic: Topic = {
      id: 'topic-id',  title: 'Topic', body: '', status: 'open',
      topicType: 'feature', parents: [], workstreams: ['ws-id'], focusedWorkstreams: [],
      created_at: 10, updated_at: 20, resourceVersion: 1,
    };
    const messages = [
      message({ id: 'error', attention: true, severity: 'error' }),
      message({ id: 'done', category: 'completion', attention: false }),
    ];
    const panel = buildTopicsPanel({ available: true, topics: [topic], agentMessages: messages });
    expect(panel.items[0]).toMatchObject({ agentMessageCount: 1, agentMessageSeverity: 'error' });
    const tree = buildWorkstreamTree('ws-id', 'active', [topic], new Map(), messages);
    expect(tree.groups[0].children[0]).toMatchObject({ agentMessageCount: 1, agentMessageSeverity: 'error' });
    expect(topic.status).toBe('open');
  });
});

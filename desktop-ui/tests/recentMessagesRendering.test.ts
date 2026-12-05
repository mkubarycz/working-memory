import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import type { Component } from 'svelte';
import type { ChatRun } from '../src/renderer/chatHistory';
import type { AgentMessageVM, TopicVM } from '../src/renderer/documents/types';

let server: ViteDevServer;
let render: typeof import('svelte/server').render;
let RecentMessages: Component<any>;
let ToolActivity: Component<any>;
let AgentMessageCard: Component<any>;
let AgentMessageCallouts: Component<any>;
let MessageTimeline: Component<any>;
const context = { kind: 'topic', routeKind: 'topic', identifier: 'selected', title: 'Selected' };
const noop = vi.fn();

function run(index: number, overrides: Partial<ChatRun> = {}): ChatRun {
  return {
    key: `run-${index}`, journalId: `run-${index}`, startedAt: index * 2000, status: 'succeeded',
    userText: `Prompt ${index}`, assistantText: `Response ${index}`,
    scope: { kind: 'Topic', id: 'selected' }, entityRefs: [], attachments: [], tools: [],
    ...overrides,
  };
}

function props(runs: ChatRun[], extra = {}) {
  return {
    runs, context, humanName: 'Ada Lovelace', unreadResponses: [], onViewed: noop, onSetAgentMessageStatus: noop,
    onFocus: noop, onRetry: noop, runBlocked: () => false, onInspect: noop, onOpen: noop,
    attachmentUrl: (id: string) => `wm-attachment:${id}`, assistantFallback: (item: ChatRun) => item.status,
    onReload: noop, onResolve: noop, ...extra,
  };
}

function timelineDisclosures(html: string) {
  return [...html.matchAll(/<details\b([^>]*class="chat-run message-entry[^"]*"[^>]*)>\s*<summary\b([^>]*)>([\s\S]*?)<\/summary>/g)]
    .map((match) => ({
      open: /\sopen(?:\s|=|$)/.test(match[1]),
      summaryAttributes: match[2],
      summary: match[3],
    }));
}

beforeAll(async () => {
  server = await createServer({
    configFile: false, root: new URL('..', import.meta.url).pathname,
    plugins: [svelte()], server: { middlewareMode: true }, appType: 'custom',
  });
  ({ render } = await server.ssrLoadModule('svelte/server'));
  RecentMessages = (await server.ssrLoadModule('/src/renderer/RecentMessages.svelte')).default;
  ToolActivity = (await server.ssrLoadModule('/src/renderer/ToolActivity.svelte')).default;
  AgentMessageCard = (await server.ssrLoadModule('/src/renderer/documents/AgentMessageCard.svelte')).default;
  AgentMessageCallouts = (await server.ssrLoadModule('/src/renderer/documents/AgentMessageCallouts.svelte')).default;
  MessageTimeline = (await server.ssrLoadModule('/src/renderer/MessageTimeline.svelte')).default;
});

afterAll(async () => { await server?.close(); });

describe('rendered recent messages (Svelte server rendering, not browser layout)', () => {
  function message(index: number, extra: Partial<AgentMessageVM> = {}): AgentMessageVM {
    return { id: `canonical-${index}`, agentId: 'agent-1', agentName: 'Review Agent', title: `Canonical ${index}`, description: `Message body ${index}`,
      recommendedAction: '', category: 'completion', severity: 'info', status: 'open', attention: false,
      topics: ['selected'], relations: [], createdAt: index * 2 + 1, updatedAt: index * 2 + 1, ...extra };
  }

  it.each(['topic', 'Workstream'])('omits all AgentMessages from %s Recent messages without removing global history', (kind) => {
    const messages = (['open', 'resolved'] as const).map((status, index) =>
      message(index, { category: 'reminder', dueAt: 1_000_000, status,
        relations: [{ kind, id: 'selected' }] }));
    messages.push(message(9, { relations: [{ kind, id: 'selected' }] }));
    const html = render(RecentMessages, { props: props([], {
      context: { ...context, kind }, agentMessages: messages, expanded: true,
    }) }).body;
    for (let index = 0; index < 3; index++) expect(html).not.toContain(`canonical-${index}`);
    expect(html).not.toContain('Canonical 9');
    expect(html).toContain('No messages for this scope.');
    const log = render(MessageTimeline, { props: {
      ...props([]), agentMessages: messages, expanded: true,
    } }).body;
    expect(log).toContain('canonical-0');
  });

  it('retains a reminder in its dedicated message document so its lifecycle controls remain available', () => {
    const reminder = message(1, { category: 'reminder', dueAt: 1_000_000 });
    const html = render(RecentMessages, { props: props([], {
      context: { kind: 'AgentMessage', routeKind: 'agent-message', identifier: reminder.id },
      agentMessages: [reminder], expanded: true,
    }) }).body;
    expect(html).toContain(reminder.title);
    expect(html).toContain('Close card');
  });

  it('shows the requester and friendly deadline in a footer without category/severity/status clutter', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000_000);
    try {
      const reminder = message(1, { category: 'reminder', dueAt: 1_000_000 - 180 });
      const html = render(AgentMessageCard, { props: { message: reminder, onSetStatus: noop } }).body;
      const footer = html.slice(html.indexOf('<footer'), html.indexOf('</footer>'));
      expect(footer).toContain('Due 3 minutes ago');
      expect(footer.indexOf('Review Agent')).toBeLessThan(footer.indexOf('message-time'));
      expect(footer).toContain(`datetime="${new Date(reminder.dueAt! * 1000).toISOString()}"`);
      expect(html).not.toContain('Overdue by');
      expect(html.match(/Review Agent/g)).toHaveLength(1);
      expect(footer).not.toContain('reminder · info');
    } finally { vi.restoreAllMocks(); }
  });

  it.each([false, true])('shows lifecycle status instead of received age for inactive messages (compact=%s)', (compact) => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000_000);
    try {
      for (const category of ['completion', 'request', 'approval', 'error', 'reminder'] as const) {
        for (const status of ['open', 'resolved'] as const) {
          const value = message(1, { category, status, createdAt: 1_000_000 - 180,
            ...(category === 'reminder' ? { dueAt: 1_000_000 + 480 } : {}) });
          const html = render(AgentMessageCard, { props: {
            message: value, onSetStatus: noop, compact,
          } }).body;
          const footer = html.slice(html.indexOf('<footer'), html.indexOf('</footer>'));
          const label = footer.match(/<time\b[^>]*>([\s\S]*?)<\/time>/)?.[1];
          expect(label).toBe(status === 'resolved' ? 'Closed'
            : category === 'reminder' ? 'Due in 8 minutes' : '3 minutes ago');
          const timestamp = category === 'reminder' ? value.dueAt! : value.createdAt;
          expect(footer).toContain(`datetime="${new Date(timestamp * 1000).toISOString()}"`);
        }
      }
    } finally { vi.restoreAllMocks(); }
  });

  it.each([false, true])('offers only open/closed lifecycle and no expand icon (compact=%s)', (compact) => {
    for (const status of ['open', 'resolved'] as const) {
      const html = render(AgentMessageCard, { props: {
        message: message(1, { status }), onSetStatus: noop, compact,
      } }).body;
      expect(html).toContain(`aria-label="${status === 'open' ? 'Close card' : 'Reopen'}"`);
      expect(html).not.toContain('Acknowledge');
      expect(html).not.toContain('codicon-expand-all');
      expect(html).not.toContain('codicon-collapse-all');
    }
  });

  it('renders one compact card per message without a separate detail stage', () => {
    const reminder = message(1, { category: 'reminder', dueAt: 1_000_000, recommendedAction: 'Full reminder action' });
    const ordinary = message(2);
    const html = render(AgentMessageCallouts, { props: {
      agentMessages: [reminder, ordinary], onSetAgentMessageStatus: noop,
    } }).body;
    expect(html).toContain('agent-message-slider');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('Full reminder action');
    expect(html).not.toContain('aria-label="Full agent message"');
    expect(html).not.toContain('agent-message-stage');
    expect(html.match(/<article\b/g)).toHaveLength(2);
    expect(html).toContain(ordinary.description);
    expect(html).toContain(ordinary.title);
    expect(html.match(/class="card-preview\b/g)).toHaveLength(2);
  });

  it('renders Workstream navigation with first Topic/+N and common expand/close controls without initial full text', () => {
    const messages = [
      message(1, { topicReferences: [{ id: 'first', title: 'First authored Topic', topicType: 'bug-type', icon: 'bug' },
        { id: 'second', title: 'Second Topic' }, { id: 'third', title: null }] }),
      message(2, { topics: [], topicReferences: [] }),
      message(3, { topicReferences: [{ id: 'missing', title: null, unavailableReason: 'Topic is missing or not readable.' },
        { id: 'second', title: 'Second Topic' }] }),
    ];
    const html = render(AgentMessageCallouts, { props: {
      agentMessages: messages, onSetAgentMessageStatus: noop, onOpenMessage: noop,
    } }).body;
    expect(html).toContain('First authored Topic');
    expect(html).toContain('codicon-bug');
    expect(html).toContain('+2 more');
    expect(html).toContain('2 more linked Topics');
    expect(html).toContain('title="Second Topic\nUnavailable Topic (third)"');
    expect(html).toContain('Workstream-wide');
    expect(html).toContain('Topic unavailable');
    expect(html).toContain('Open Topic: First authored Topic');
    expect(html).toContain('Open Agent Message: Canonical 2 (Workstream-wide)');
    expect(html).toContain('Open Agent Message: Canonical 3 (Topic unavailable)');
    expect(html).not.toContain('Show full alert');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Close card');
    for (const value of messages) expect(html).toContain(value.description);
    expect(html).not.toContain('aria-label="Acknowledge"');
  });

  it('renders only the timestamp when compact, restoring the agent only in expanded or full nonembedded cards', () => {
    const value = message(1, { topicReferences: [{ id: 'first', title: 'Untyped Topic' }] });
    const card = (extra = {}) => render(AgentMessageCard, { props: {
      message: value, onSetStatus: noop, compact: true, ...extra,
    } }).body;
    const footer = (html: string) => html.match(/<footer\b[^>]*>.*?<\/footer>/s)?.[0] ?? '';
    expect(footer(card())).toContain('message-time');
    expect(footer(card())).not.toContain('message-from');
    expect(footer(card())).not.toContain(value.agentName);
    expect(footer(card())).not.toContain('|');
    expect(footer(card({ detailsExpanded: true }))).toContain(value.agentName);
    expect(footer(card({ detailsExpanded: true, embedded: true }))).not.toContain('message-from');
    expect(card({ onOpenMessage: noop })).toContain('codicon-symbol-key');
    const standalone = render(AgentMessageCard, { props: { message: value, onSetStatus: noop } }).body;
    expect(standalone).toContain('message-meta');
    expect(standalone).toContain('Received');
    expect(footer(standalone)).toContain(value.agentName);
    expect(footer(render(AgentMessageCard, { props: { message: value, onSetStatus: noop, embedded: true } }).body)).not.toContain('message-from');
  });

  it('renders expanded callout content and keyboard disclosure without an extra expand/minimize control', () => {
    const value = message(1, {
      title: 'The full authored title', description: '**Full authored body**',
      recommendedAction: '[Review this](https://example.com/review)',
    });

    const html = render(AgentMessageCard, { props: {
      message: value, onSetStatus: noop, compact: true, detailsExpanded: true, onShowDetails: noop,
    } }).body;
    expect(html.match(/<article\b/g)).toHaveLength(1);
    const article = html.slice(html.indexOf('<article'), html.indexOf('</article>'));
    expect(article).toContain(value.title);
    expect(article).toContain('<strong>Full authored body</strong>');
    expect(article).toContain('href="https://example.com/review"');
    expect(article).not.toContain('aria-label="Minimize alert"');
    expect(article).not.toContain('codicon-collapse-all');
    expect(article.match(/aria-expanded="true"/g)).toHaveLength(1);
    const header = article.slice(article.indexOf('<header'), article.indexOf('</header>'));
    expect(header).toContain('aria-label="Close card"');
    expect(article.slice(article.indexOf('</header>'))).not.toContain('aria-label="Minimize alert"');
    expect(article).not.toContain('minimize-alert');
    const target = article.match(/aria-controls="([^"]+)"/)?.[1];
    expect(target).toBeTruthy();
    expect(article).toContain(`id="${target}"`);
    expect(article).not.toContain('aria-label="Show full alert"');
    expect(article).not.toContain('agent-message-stage');
  });

  it('shortens only the compact placement caption while retaining its full title for access and expansion', () => {
    const value = message(1, { title: 'Full authored placement recommendation', category: 'request',
      card: { type: 'placement', result: { state: 'ready', sourceVersion: 1, limited: false, suggestions: [] } } });
    const heading = (expanded: boolean) => {
      const html = render(AgentMessageCard, { props: {
        message: value, onSetStatus: noop, compact: true, detailsExpanded: expanded, onShowDetails: noop,
      } }).body;
      return html.match(/<button class="message-title[^>]*>.*?<\/button>/s)?.[0] ?? '';
    };
    const compact = heading(false);
    expect(compact).toContain(`title="${value.title}"`);
    expect(compact).toContain(`aria-label="${value.title}"`);
    expect(compact.replace(/<[^>]*>/g, '').trim()).toBe('Placement');
    expect(heading(true).replace(/<[^>]*>/g, '').trim()).toBe(value.title);
  });

  it('hides resolved placement cards from the active strip while retaining typed history and Reopen', () => {
    const value = message(1, { category: 'request', status: 'resolved',
      card: { type: 'placement', result: { state: 'ready', sourceVersion: 1, limited: false, suggestions: [] } } });
    const active = render(AgentMessageCallouts, { props: {
      agentMessages: [value], onSetAgentMessageStatus: noop,
    } }).body;
    expect(active).not.toContain('<article');
    const history = render(AgentMessageCard, { props: { message: value, onSetStatus: noop } }).body;
    expect(history).toContain('No new placement justified');
    expect(history).toContain('aria-label="Reopen"');
    expect(history).toContain('working-memory://open/topic/selected');
    expect(history).not.toContain('aria-label="Acknowledge"');
  });

  it('resolves AgentMessage attachment references in description and recommended action on both surfaces', () => {
    const value = message(1, {
      description: '![Description image](wm-attachment:11111111-1111-1111-1111-111111111111)',
      recommendedAction: '![Action image](wm-attachment:22222222-2222-2222-2222-222222222222)',
    });
    const attachmentBaseUrl = 'https://control.example';
    const expectedDescription = 'src="https://control.example/attachments/11111111-1111-1111-1111-111111111111"';
    const expectedAction = 'src="https://control.example/attachments/22222222-2222-2222-2222-222222222222"';
    const card = render(AgentMessageCard, { props: {
      message: value, onSetStatus: noop, attachmentBaseUrl,
    } }).body;
    expect(card).toContain(expectedDescription);
    expect(card).toContain(expectedAction);
    const expandedCard = render(AgentMessageCard, { props: {
      message: value, onSetStatus: noop, attachmentBaseUrl, compact: true, detailsExpanded: true,
    } }).body;
    expect(expandedCard).toContain(expectedDescription);
    expect(expandedCard).toContain(expectedAction);

    const callouts = render(AgentMessageCallouts, { props: {
      agentMessages: [value], onSetAgentMessageStatus: noop, attachmentBaseUrl,
    } }).body;
    expect(callouts).not.toContain(expectedDescription);
    expect(callouts).not.toContain(expectedAction);
    expect(callouts).toContain('aria-expanded="false"');

    const timeline = render(MessageTimeline, { props: {
      ...props([run(1)]), agentMessages: [value], expanded: true, attachmentBaseUrl,
    } }).body;
    expect(timeline).toContain(expectedDescription);
    expect(timeline).toContain(expectedAction);
  });

  it('shows target URLs on message headers and links in message content and chat', () => {
    const internal = 'working-memory://open/topic/selected';
    const external = 'https://example.com/docs';
    const value = message(1, {
      description: `[Topic](${internal})`,
      recommendedAction: `[Docs](${external})`,
    });
    const card = render(AgentMessageCard, { props: { message: value, onSetStatus: noop } }).body;
    expect(card).toContain(`href="working-memory://open/agent-message/${value.id}" title="working-memory://open/agent-message/${value.id}"`);
    expect(card).toContain(`href="${internal}" title="${internal}"`);
    expect(card).toContain(`href="${external}" title="${external}"`);
    const timeline = render(MessageTimeline, { props: {
      ...props([run(1, { userText: `[Topic](${internal})`, assistantText: `[Docs](${external})` })]),
      agentMessages: [],
      expanded: true,
    } }).body;
    expect(timeline).toContain(`href="${internal}" title="${internal}"`);
    expect(timeline).toContain(`href="${external}" title="${external}"`);
  });

  it('collapses to the latest conversation without duplicating system messages from the slider', () => {
    const messages = [message(0, { attention: true, category: 'approval' }), message(4), message(7)];
    const html = render(RecentMessages, { props: props(Array.from({ length: 8 }, (_, i) => run(i)),
      { agentMessages: messages }) }).body;
    expect(html.match(/<details class="chat-run message-entry/g)).toHaveLength(1);
    expect(html).not.toContain('Canonical 7');
    expect(html).not.toContain('Needs your attention');
    expect(html).not.toContain('Canonical 0');
    expect(html).not.toContain('class="agent-message"');
    const timeline = html.slice(html.indexOf('id="scoped-messages"'));
    expect(timeline).not.toContain('Response 6');
    expect(timeline).toContain('Response 7');
  });

  it.each([false, true])('keeps a dedicated message document within the shared message scroller when expanded=%s', (expanded) => {
    const html = render(RecentMessages, { props: props([run(2)], {
      expanded, agentMessages: [message(1, { attention: true, category: 'approval' })],
      context: { kind: 'AgentMessage', routeKind: 'agent-message', identifier: 'canonical-1' },
    }) }).body;
    const scroller = html.indexOf('<div class="scope-preview-history">');
    expect(scroller).toBeGreaterThan(-1);
    expect(html.indexOf('needs-attention')).toBeGreaterThan(scroller);
    expect(html).not.toContain('message-attention');
    expect(html.match(/data-agent-message-id="canonical-1"/g)).toHaveLength(expanded ? 2 : 1);
    expect(html.match(/class="agent-message(?:\s|")/g) ?? []).toHaveLength(expanded ? 1 : 0);
    expect(html.indexOf('id="scoped-messages"')).toBeGreaterThan(scroller);
    expect(html.match(/class="scope-preview-history"/g)).toHaveLength(1);
    expect(html.indexOf('class="scope-preview-heading"')).toBeLessThan(scroller);
  });

  it('keeps a single collapsed row while older pending confirmations remain available on expansion', () => {
    const pending = run(0, { status: 'awaiting_confirmation', userText: 'Protected write',
      pendingConfirmation: { id: 'protected', tool: 'ws-topic-update', arguments: { status: 'closed' } } });
    const messages = Array.from({ length: 8 }, (_, index) => message(index + 1));
    const runs = [pending, ...Array.from({ length: 8 }, (_, index) => run(index + 1))];
    const html = render(RecentMessages, { props: props(runs, { agentMessages: messages }) }).body;
    expect(html.match(/<details class="chat-run message-entry/g)).toHaveLength(1);
    expect(html).toContain('Response 8');
    expect(html).not.toContain('Protected write');
    expect(html).not.toContain('class="confirm"');
    expect(html).not.toContain('class="cancel"');
    const expanded = render(RecentMessages, { props: props(runs, { agentMessages: messages, expanded: true }) }).body;
    expect(expanded).toContain('Protected write');
    expect(expanded).toContain('awaiting confirmation');
    expect(expanded).toContain('class="confirm"');
    expect(expanded).toContain('class="cancel"');
  });

  it('expands canonical open/closed history with safe Markdown and explicit reopen, never execution controls', () => {
    const messages = [
      message(0, { status: 'resolved', description: '**History** <script>execute()</script>' }),
      message(1, { status: 'open' }), message(2, { category: 'approval', attention: true }),
    ];
    const html = render(MessageTimeline, { props: props([run(3)], { agentMessages: messages, expanded: true }) }).body;
    expect(html).toContain('<strong>History</strong>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('Reopen');
    expect(html).toContain('agent-message-entry');
    expect(html.match(/class="message-from"/g)).toHaveLength(3);
    expect(html.match(/>Review Agent</g)).toHaveLength(3);
    expect(html.match(/class="message-avatar assistant-avatar"[^>]*>RA</g)).toHaveLength(3);
    expect(html).not.toContain('acknowledged');
    expect(html).toContain('Response 3');
    const approval = render(AgentMessageCard, { props: { message: messages[2], onSetStatus: noop } }).body;
    expect(approval).not.toContain('Acknowledge');
    expect(approval).toContain('Close card');
    expect(approval).not.toContain('class="confirm"');
    expect(approval).not.toContain('class="cancel"');
    expect(approval).toContain('working-memory://open/agent-message/canonical-2');
    const timestamp = render(AgentMessageCard, { props: {
      message: message(3, { createdAt: 1_792_540_000 }), onSetStatus: noop,
    } }).body;
    expect(timestamp).toContain(`datetime="${new Date(1_792_540_000_000).toISOString()}"`);
  });

  it('shows a display-only placeholder for preserved blank history in cards and both timelines', () => {
    const historical = message(1, { description: ' \t\r\n ' });
    const standalone = render(AgentMessageCard, { props: { message: historical, onSetStatus: noop } }).body;
    const shared = { ...props([]), agentMessages: [historical], expanded: true };
    const recent = render(RecentMessages, { props: shared }).body;
    const log = render(MessageTimeline, { props: shared }).body;
    for (const html of [standalone, log]) expect(html).toContain('No message content');
    expect(recent).not.toContain('No message content');
    expect(historical.description).toBe(' \t\r\n ');
  });

  it('uses identical exchange markup in both surfaces with explicit scope, focus and stable-id options', () => {
    const runs = [run(1)];
    const shared = { ...props(runs), agentMessages: [], expanded: true };
    const log = render(MessageTimeline, { props: { ...shared, attachRunIds: true } }).body;
    const scoped = render(MessageTimeline, { props: {
      ...shared, scoped: true, showScope: false, showInLog: true,
    } }).body;
    for (const html of [log, scoped]) {
      expect(html).toContain('class="timeline-command"');
      expect(html).toContain('class="user-entry"');
      expect(html).toContain('class="assistant-entry"');
      expect(html).toContain('class="message-avatar human-avatar" title="Ada Lovelace" aria-hidden="true">AL</span>');
      expect(html).toContain('class="message-avatar assistant-avatar" title="Working Memory" aria-hidden="true">WM</span>');
      expect(html.indexOf('human-avatar')).toBeLessThan(html.indexOf('class="tool-activity"'));
      expect(html.indexOf('class="tool-activity"')).toBeLessThan(html.indexOf('assistant-avatar'));
      const [entry] = timelineDisclosures(html);
      expect(entry.open).toBe(true);
      expect(entry.summary).toContain('succeeded');
      expect(entry.summaryAttributes).not.toMatch(/aria-label(?:ledby)?=/);
      expect(html).toContain('class="timeline-dot"');
    }
    expect(log).toContain('id="chat-run-run-1"');
    expect(scoped).not.toContain('id="chat-run-run-1"');
    expect(log).toContain('class="user-scope"');
    expect(scoped).not.toContain('class="user-scope"');
    expect(scoped).toContain('Show in Log');
    expect(log).not.toContain('Show in Log');
  });

  it('renders global attention messages once and collapses either kind to escaped text and status only', () => {
    const messages = [message(1, { attention: true, description: '<script>unsafe()</script>' })];
    const shared = { ...props([run(2)]), agentMessages: messages };
    const expanded = render(MessageTimeline, { props: shared }).body;
    expect(expanded.match(/class="agent-message(?:\s|")/g)).toHaveLength(1);
    expect(expanded).not.toContain('global-attention');
    const collapsed = render(MessageTimeline, { props: { ...shared, expanded: false } }).body;
    const entries = timelineDisclosures(collapsed);
    expect(entries).toHaveLength(2);
    expect(entries.every((entry) => !entry.open)).toBe(true);
    expect(entries[0].summary).toContain('Canonical 1: &lt;script>');
    expect(entries[0].summary).toContain('Needs your attention');
    expect(entries[0].summary).toContain('open');
    expect(entries[1].summary).toContain('Response 2');
    expect(entries[1].summary).toContain('succeeded');
    expect(entries.every((entry) => !/aria-label(?:ledby)?=/.test(entry.summaryAttributes))).toBe(true);
    expect(collapsed).toContain('Response 2');
    expect(collapsed).toContain('succeeded');
    expect(collapsed).toContain('&lt;script>');
    expect(collapsed).not.toContain('<script>');
    expect(collapsed).not.toContain('class="timeline-details"');
    expect(collapsed.match(/class="timeline-dot"/g)).toHaveLength(2);
  });

  it.each([false, true])('retains native disclosure state and text-derived names in both surfaces when expanded=%s', (expanded) => {
    const shared = {
      ...props([run(2)]), expanded,
      agentMessages: [message(1, { category: 'request', attention: true })],
    };
    const recent = render(RecentMessages, { props: shared }).body;
    const log = render(MessageTimeline, { props: shared }).body;
    for (const html of [log]) {
      const entries = timelineDisclosures(html);
      expect(entries).toHaveLength(2);
      for (const entry of entries) {
        expect(entry.open).toBe(expanded);
        expect(entry.summaryAttributes).not.toMatch(/aria-label(?:ledby)?=|aria-expanded=|role=/);
        expect(entry.summary).toContain('timeline-dot');
        if (expanded) expect(entry.summary).toContain('<time ');
      }
      expect(entries[0].summary).toContain('Needs your attention');
      expect(entries[1].summary).toContain('succeeded');
      if (!expanded) {
        expect(entries[0].summary).toContain('Canonical 1: Message body 1');
        expect(entries[1].summary).toContain('Response 2');
      }
    }
    const recentEntries = timelineDisclosures(recent);
    expect(recentEntries).toHaveLength(1);
    expect(recentEntries[0].open).toBe(expanded);
    expect(recentEntries[0].summary).toContain('succeeded');
    expect(recent).not.toContain('Canonical 1');
  });

  it.each(['selected-id', 'selected-id'])('puts the topic-type context icon above initials for scope %s', (identifier) => {
    const document: TopicVM = {
      kind: 'topic', id: 'selected-id',  title: 'Selected',
      status: 'open', topicType: 'experiment', typeMeta: {
        id: 'experiment', label: 'Experiment', icon: 'beaker', description: '',
      },
      body: '', createdAt: 1, updatedAt: 1, resourceVersion: 1, editable: true,
      parents: [], children: [], workstreams: [], focusedWorkstreams: [], agentMessages: [],
    };
    const html = render(MessageTimeline, { props: {
      ...props([run(1, { scope: { kind: 'Topic', id: identifier } })]),
      agentMessages: [], documents: [document],
    } }).body;
    expect(html).toContain('codicon codicon-beaker');
    expect(html.indexOf('class="user-scope"')).toBeLessThan(html.indexOf('class="user-entry"'));
    expect(html).not.toContain('codicon-link');
  });

  it('displays recorded approval decisions as escaped communication, never executable confirmation controls', () => {
    for (const outcome of ['approved', 'rejected'] as const) {
      const value = message(1, { category: 'approval', decision: {
        outcome, decided_by: '<img src=x onerror=execute()>', reason: '<script>execute()</script>',
        decided_at: 1_792_540_000,
      } });
      const html = render(AgentMessageCard, { props: { message: value, onSetStatus: noop } }).body;
      expect(html).toContain(`Recorded decision: ${outcome}`);
      expect(html).toContain('aria-label="Recorded approval decision"');
      expect(html).toContain('&lt;img');
      expect(html).toContain('&lt;script');
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('<img');
      expect(html).toContain(`datetime="${new Date(1_792_540_000_000).toISOString()}"`);
      expect(html).toContain('not authorization');
      expect(html).not.toContain('class="confirm"');
      expect(html).not.toContain('class="cancel"');
      const informational = render(AgentMessageCard, { props: {
        message: { ...value, category: 'completion' }, onSetStatus: noop,
      } }).body;
      expect(informational).not.toContain('Recorded decision:');
    }
  });

  it.each([false, true])('offers communication-only decision buttons solely for undecided nonresolved approvals (compact=%s)', (compact) => {
    const html = render(AgentMessageCard, { props: {
      message: message(1, { category: 'approval' }), onSetStatus: noop, onRecordDecision: noop, compact,
    } }).body;
    expect(html).toContain('Record approved');
    expect(html).toContain('Record rejected');
    expect(html).toContain('Recorded by');
    expect(html).toContain('Display name, not proof of identity');
    expect(html.match(/<button\b[^>]*\bdisabled\b/g)).toHaveLength(2);
    expect(html).toContain('codicon-check');
    expect(html).toContain('codicon-close');
    expect(html).toContain('aria-label="Record approved"');
    expect(html).toContain('aria-label="Record rejected"');
    expect(html).toContain('not execution authorization');
    expect(html).not.toContain('class="confirm"');
    expect(html).not.toContain('class="cancel"');
    for (const value of [
      message(1, { category: 'completion' }),
      message(1, { category: 'approval', status: 'resolved' }),
      message(1, { category: 'approval', decision: { outcome: 'approved', decided_by: 'Human' } }),
    ]) {
      const restricted = render(AgentMessageCard, { props: {
        message: value, onSetStatus: noop, onRecordDecision: noop, compact,
      } }).body;
      expect(restricted).not.toContain('Record approved');
      expect(restricted).not.toContain('Record rejected');
    }
  });

  it('renders exactly one compact scoped row and a clear expansion prompt', () => {
    const runs = Array.from({ length: 9 }, (_, i) => run(i));
    runs.push(run(100, { scope: { kind: 'Topic', id: 'unrelated' } }));
    const html = render(RecentMessages, { props: props(runs) }).body;
    expect(html.match(/<details class="chat-run message-entry/g)).toHaveLength(1);
    expect(html.match(/message-entry latest"/g)).toHaveLength(1);
    expect(html).toContain('Response 8');
    expect(html).not.toContain('Response 7');
    expect(html).not.toContain('Response 100');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Expand for all messages and details');
  });

  it('renders every scoped exchange when expanded, with safe Markdown, attachments and no unrelated conversation', () => {
    const runs = Array.from({ length: 9 }, (_, i) => run(i));
    runs[0].assistantText = '**Old response** <script>alert(1)</script>';
    runs[0].attachments = [{ id: 'image', filename: 'image.png', mimeType: 'image/png' }];
    runs.push(run(100, { scope: { kind: 'Workstream', id: 'selected' } }));
    const html = render(RecentMessages, { props: props(runs, { expanded: true }) }).body;
    expect(html.match(/<details class="chat-run message-entry/g)).toHaveLength(9);
    expect(html).toContain('<strong>Old response</strong>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('alt="image.png"');
    expect(html).not.toContain('Prompt 100');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('Show in Log');
  });

  it('renders fewer rows and makes no-context, loading, errors and retry explicit', () => {
    expect(render(RecentMessages, { props: props([run(1)]) }).body.match(/<details class="chat-run message-entry/g)).toHaveLength(1);
    const empty = render(RecentMessages, { props: props([run(1)], { context: undefined }) }).body;
    expect(empty).toContain('No document selected');
    expect(empty).not.toContain('Response 1');
    const loading = render(RecentMessages, { props: props([], { loading: true }) }).body;
    expect(loading).toContain('role="status"');
    expect(loading).not.toContain('No messages for this scope');
    const failed = render(RecentMessages, { props: props([], { error: 'offline' }) }).body;
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('Retry loading messages');
  });

  it('keeps confirmation actions outside collapsed tools and shows failed/cancelled/running states', () => {
    const pending = run(1, { status: 'awaiting_confirmation',
      pendingConfirmation: { id: 'approval', tool: 'ws-topic-update', arguments: { title: 'Review' } } });
    const html = render(RecentMessages, { props: props([
      pending, run(2, { status: 'failed', assistantText: undefined }), run(3, { status: 'cancelled' }),
      run(4, { status: 'running', assistantText: undefined }),
    ], { expanded: true }) }).body;
    expect(html).toContain('aria-label="Tool action confirmation"');
    expect(html).toContain('class="confirm"');
    expect(html).toContain('class="cancel"');
    expect(html.indexOf('class="confirm"')).toBeGreaterThan(html.indexOf('</details>'));
    expect(html).toContain('failed');
    expect(html).toContain('cancelled');
    expect(html).toContain('running');
    expect(html).toContain('class="retry-button"');
  });
});

describe('rendered shared tool disclosure', () => {
  function tools(item: ChatRun) {
    return render(ToolActivity, { props: { run: item, onInspect: noop, onOpen: noop } }).body;
  }

  it('uses native keyboard-accessible details/summary for zero, singular and live counts', () => {
    expect(tools(run(1))).toMatch(/<summary>.*?0 tool calls/s);
    const live = run(1, { status: 'running', tools: [{
      journalId: 'run-1', sequence: 1, toolName: 'ws-topic-read', mode: 'read', status: 'pending',
    }] });
    expect(tools(live)).toContain('1 tool call');
    expect(tools(live)).toContain('codicon codicon-tools');
    expect(tools(live)).toContain('1 pending');
    live.tools.push({ ...live.tools[0], sequence: 2, status: 'failure' });
    expect(tools(live)).toContain('2 tool calls');
    expect(tools(live)).toContain('1 failed');
    expect(tools(live)).toContain('<details class="tool-activity">');
    expect(tools(live)).toContain('aria-label="Inspect ws-topic-read"');
  });

  it('counts calls once, preserves useful outcomes, and exposes failures and cancellations without opening details', () => {
    const item = run(1, { tools: [{
      journalId: 'run-1', sequence: 1, toolName: 'ws-topic-update', mode: 'write', status: 'cancelled',
    }], progress: [{ name: 'ws-topic-update', status: 'cancelled', summary: 'User declined the write' }] });
    const html = tools(item);
    expect(html).toContain('1 tool call');
    expect(html).not.toContain('2 tool calls');
    expect(html).toContain('1 cancelled');
    expect(html).toContain('User declined the write');
    const staleTools = tools({ ...item, progress: [
      ...item.progress!, { name: 'read', status: 'failed', summary: 'Permission denied' },
    ] });
    expect(staleTools).toContain('2 tool calls');
    expect(staleTools).toContain('1 failed');
    expect(tools(run(2, { progress: [
      { name: 'read', status: 'completed', summary: 'Found the topic' },
      { name: 'write', status: 'failed', summary: 'Permission denied' },
    ] }))).toContain('2 tool calls');
  });
});

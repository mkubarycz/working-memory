<script lang="ts">
  import { fade } from 'svelte/transition';
  import { prefersReducedMotion } from 'svelte/motion';
  import type { AgentMessageVM, RecordAgentMessageDecision, SnoozeAgentMessage } from './types';
  import { renderMarkdown } from './markdown';
  import { messageNeedsAttention, messageStatusActions, reminderTiming } from '../agentMessages';
  import { formatRelativeDocumentTime } from '../documentDates';
  import SnoozeReminderDialog from './SnoozeReminderDialog.svelte';
  import { agentMessageTopicIds } from '../../../../shared/viewModels/agentMessageVms';
  let { message, onSetStatus, onRecordDecision, onSnooze, attachmentBaseUrl = '', embedded = false,
    compact = false, onShowDetails, detailsExpanded = false, onOpenMessage }: {
    message: AgentMessageVM;
    onSetStatus: (id: string, status: AgentMessageVM['status']) => void;
    onRecordDecision?: RecordAgentMessageDecision;
    onSnooze?: SnoozeAgentMessage;
    attachmentBaseUrl?: string;
    embedded?: boolean;
    compact?: boolean;
    onShowDetails?: (event: MouseEvent) => void;
    detailsExpanded?: boolean;
    onOpenMessage?: () => void;
  } = $props();
  const detailsId = $props.id();
  const showContent = $derived(!onOpenMessage && (!compact || detailsExpanded));
  const topicReferences = $derived(message.topicReferences
    ?? agentMessageTopicIds(message).map(id => ({ id, title: null, unavailableReason: 'Topic context unavailable.' })));
  const firstTopic = $derived(topicReferences[0]);
  const openLabel = $derived(firstTopic?.title !== null && firstTopic?.title !== undefined
    ? `Open Topic: ${firstTopic.title}. Alert: ${message.title}`
    : `Open Agent Message: ${message.title}${firstTopic ? ' (Topic unavailable)' : ' (Workstream-wide)'}`);
  let recording = $state(false);
  let decidedBy = $state('');
  let now = $state(Date.now());
  let showSnooze = $state(false);
  const timing = $derived(reminderTiming(message, now));
  const timestamp = $derived(timing && message.dueAt !== undefined ? message.dueAt : message.createdAt);
  const timeText = $derived(message.status === 'resolved' ? 'Resolved'
    : message.status === 'acknowledged' ? 'Acknowledged'
    : timing?.text ?? `Received ${formatRelativeDocumentTime(message.createdAt, now)}`);
  const attention = $derived(messageNeedsAttention(message));
  const messageUrl = $derived(`working-memory://open/agent-message/${encodeURIComponent(message.id)}`);
  $effect(() => {
    void message;
    now = Date.now();
  });
  $effect(() => {
    if (message.status !== 'open') return;
    const timer = window.setInterval(() => { now = Date.now(); }, message.category === 'reminder' ? 1000 : 30_000);
    return () => window.clearInterval(timer);
  });

  $effect(() => {
    if (message.category !== 'reminder' || message.status === 'resolved') showSnooze = false;
  });

  async function recordDecision(outcome: 'approved' | 'rejected'): Promise<void> {
    if (!onRecordDecision || recording || !decidedBy.trim()) return;
    recording = true;
    try { await onRecordDecision(message.id, outcome, decidedBy.trim()); }
    finally { recording = false; }
  }
</script>

{#snippet statusActions()}
  {#each messageStatusActions(message.status) as action (action.status)}
    <button title={action.label} aria-label={action.label}
      class:primary-action={(message.status === 'open' && action.status === 'acknowledged')
        || (message.status === 'acknowledged' && action.status === 'resolved')}
      onclick={() => onSetStatus(message.id, action.status)}>
      <span class="codicon codicon-{action.status === 'acknowledged' ? 'verified' : action.status === 'resolved' ? 'archive' : 'discard'}" aria-hidden="true"></span>
      {#if showContent}{action.label}{/if}
    </button>
  {/each}
{/snippet}

<article class="agent-message" class:embedded class:expandable={compact} class:compact={compact && !detailsExpanded} class:reminder={timing !== null}
  class:navigable={!!onOpenMessage}
  class:selected={detailsExpanded} class:overdue={timing?.overdue}
  class:needs-attention={attention} class:message-error={attention && message.severity === 'error'}
  class:message-warning={attention && message.severity === 'warning'}
  class:muted={message.status !== 'open'} data-agent-message-id={message.id}>
  <header>
    <div class="message-heading">
      {#if onOpenMessage}
        <button class="message-title" title={message.title} aria-label={openLabel} onclick={onOpenMessage}>{message.title}</button>
      {:else if compact}
        <button class="message-title" title={message.title} onclick={onShowDetails} aria-expanded={detailsExpanded} aria-controls={detailsId}>{message.title}</button>
      {:else}
        <a href={messageUrl} title={messageUrl}>{message.title}</a>
      {/if}
      {#if compact || onOpenMessage}
        <div class="header-controls">
          {#if compact}
            <div class="message-actions" aria-label="Agent message status">
              {@render statusActions()}
            </div>
          {/if}
          {#if onOpenMessage}
            <button class="show-full-alert" title={openLabel} aria-label={openLabel} onclick={onOpenMessage}>
              <span class="codicon codicon-go-to-file" aria-hidden="true"></span>
            </button>
          {:else}
            <button class="show-full-alert" title={detailsExpanded ? 'Minimize alert' : 'Show full alert'}
              aria-label={detailsExpanded ? 'Minimize alert' : 'Show full alert'} onclick={onShowDetails}
              aria-expanded={detailsExpanded} aria-controls={detailsId}>
              <span class="codicon codicon-{detailsExpanded ? 'collapse-all' : 'expand-all'}" aria-hidden="true"></span>
            </button>
          {/if}
        </div>
      {/if}
    </div>
      <div class="message-meta">
        {#if !embedded}<span class="message-from">{message.agentName}</span>{/if}
        <time class="message-time" datetime={new Date(timestamp * 1000).toISOString()}
          title={`${timing ? 'Due' : 'Received'} ${new Date(timestamp * 1000).toLocaleString()}`}
          role={timing?.overdue ? 'status' : undefined}>{timeText}</time>
      </div>
  </header>
  {#if onOpenMessage}
    <div class="message-topic-context">
      {#if firstTopic}
        {#if firstTopic.title !== null}
          <button class="message-topic-link" title={firstTopic.title} aria-label="Open Topic: {firstTopic.title}"
            onclick={onOpenMessage}>{firstTopic.title}</button>
        {:else}
          <span class="topic-unavailable" title={firstTopic.unavailableReason}>Topic unavailable</span>
        {/if}
        {#if topicReferences.length > 1}
          <span class="more-topics" role="note" title={topicReferences.slice(1).map(topic => topic.title ?? `Unavailable Topic (${topic.id})`).join('\n')}
            aria-label="{topicReferences.length - 1} more linked Topics: {topicReferences.slice(1).map(topic => topic.title ?? 'Topic unavailable').join(', ')}">+{topicReferences.length - 1} more</span>
        {/if}
      {:else}
        <span class="workstream-wide">Workstream-wide</span>
      {/if}
    </div>
  {/if}
  <div id={detailsId} class="message-details" inert={!showContent}>
    {#if showContent}
      <div transition:fade={{ duration: compact && !prefersReducedMotion.current ? 200 : 0 }}>
        <div class="markdown-body">
          {#if message.description.trim()}
            {@html renderMarkdown(message.description, attachmentBaseUrl)}
          {:else}
            <p>No message content</p>
          {/if}
        </div>
        {#if message.recommendedAction}
          <strong>Recommended action</strong>
          <div class="markdown-body">{@html renderMarkdown(message.recommendedAction, attachmentBaseUrl)}</div>
        {/if}
      </div>
    {/if}
  </div>
  {#if message.category === 'approval'}
    <p class="approval-notice">This message is not authorization to execute an action. Review any tool action confirmation separately.</p>
    {#if message.decision}
      <section class="approval-decision" aria-label="Recorded approval decision">
        <strong>Recorded decision: {message.decision.outcome}</strong>
        <span>by {message.decision.decided_by}</span>
        {#if message.decision.decided_at !== undefined}
          <time datetime={new Date(message.decision.decided_at * 1000).toISOString()}>
            {new Date(message.decision.decided_at * 1000).toLocaleString()}
          </time>
        {/if}
        {#if message.decision.reason}<p>{message.decision.reason}</p>{/if}
      </section>
    {/if}
    {#if !message.decision && message.status !== 'resolved' && onRecordDecision}
      <label>Recorded by
        <input bind:value={decidedBy} placeholder="Display name, not proof of identity" disabled={recording} />
      </label>
      <div class="message-actions" aria-label="Record a decision, not execution authorization">
        <button title="Record approved" aria-label="Record approved" disabled={recording || !decidedBy.trim()} onclick={() => void recordDecision('approved')}>
          <span class="codicon codicon-check" aria-hidden="true"></span>{#if showContent}Record approved{/if}
        </button>
        <button title="Record rejected" aria-label="Record rejected" disabled={recording || !decidedBy.trim()} onclick={() => void recordDecision('rejected')}>
          <span class="codicon codicon-close" aria-hidden="true"></span>{#if showContent}Record rejected{/if}
        </button>
      </div>
    {/if}
  {/if}
  {#if !compact || (message.category === 'reminder' && message.status !== 'resolved' && onSnooze)}
    <div class="message-actions" aria-label="Agent message status">
      {#if !compact}{@render statusActions()}{/if}
      {#if message.category === 'reminder' && message.status !== 'resolved' && onSnooze}
        <button title="Snooze" aria-label="Snooze" aria-haspopup="dialog" aria-expanded={showSnooze} onclick={() => { showSnooze = true; }}>
          <span class="codicon codicon-clock" aria-hidden="true"></span>{#if showContent}Snooze{/if}
        </button>
      {/if}
    </div>
  {/if}
  {#if showSnooze && message.category === 'reminder' && message.status !== 'resolved' && onSnooze}
    <SnoozeReminderDialog {message} {onSnooze} onClose={() => { showSnooze = false; }} />
  {/if}
</article>

<style>
  .agent-message { border: 1px solid var(--vscode-widget-border, #555); border-left: 3px solid #a3a3a3; border-radius: 5px; padding: 10px; margin: 6px 0; overflow-wrap: anywhere; }
  .agent-message.embedded { border: 0; border-radius: 0; padding: 0; margin: 0; }
  .agent-message.navigable { position: relative; }
  .navigable .message-title::after { content: ''; position: absolute; inset: 0; cursor: pointer; }
  .navigable button:not(.message-title), .navigable input, .navigable label { position: relative; z-index: 1; }
  .message-topic-context { display: flex; align-items: baseline; gap: 6px; min-width: 0; font-size: .85em; }
  .message-topic-link { display: block; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; border: 0; padding: 0; background: transparent; color: var(--vscode-textLink-foreground, #3794ff); font: inherit; text-align: left; cursor: pointer; }
  .more-topics { flex-shrink: 0; color: var(--vscode-descriptionForeground, #777); }
  .more-topics, .topic-unavailable { position: relative; z-index: 1; }
  .workstream-wide, .topic-unavailable { color: var(--vscode-descriptionForeground, #777); }
  .agent-message.needs-attention { border-left-color: var(--vscode-textLink-foreground, #3794ff); }
  .agent-message.message-warning { border-left-color: #b78308; }
  .agent-message.message-error { border-left-color: #c42b1c; }
  .agent-message.reminder { border-left-color: #a3a3a3; }
  .agent-message.overdue { border-left-color: #c42b1c; }
  .agent-message.expandable { box-sizing: border-box; width: 100%; min-width: 0; display: flex; flex-direction: column; gap: 12px; margin: 0; container: agent-message / inline-size; }
  .expandable.selected { box-shadow: 0 0 0 1px var(--vscode-widget-border, #777); }
  .expandable header { flex-direction: column; gap: 8px; }
  .expandable .message-heading { display: grid; grid-template-columns: minmax(0, 1fr) auto; width: 100%; align-items: start; }
  .expandable .message-meta { max-width: 100%; align-self: flex-end; }
  .message-title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; border: 0; padding: 0; background: transparent; font: inherit; font-weight: 600; text-align: left; color: var(--desktop-chat-fg); cursor: pointer; }
  .expandable .message-title { flex: 1; min-width: 0; }
  .selected .message-title { display: block; overflow: visible; -webkit-line-clamp: unset; }
  .compact > .message-actions[aria-label="Agent message status"] { margin-top: auto; }
  .header-controls { display: flex; align-items: flex-start; justify-content: flex-end; justify-self: end; gap: 6px; min-width: 0; max-width: 100%; }
  .header-controls button { min-height: 30px; }
  .show-full-alert { flex-shrink: 0; display: inline-flex; align-items: center; gap: 6px; min-width: 30px; min-height: 30px; }
  @container agent-message (max-width: 520px) {
    .expandable .message-heading { grid-template-columns: minmax(0, 1fr); }
    .header-controls { grid-row: 1; }
    .message-title { grid-row: 2; }
  }
  .compact button:not(.message-title) { min-width: 30px; min-height: 30px; }
  .compact input { box-sizing: border-box; min-width: 0; max-width: 100%; }
  .message-details { min-width: 0; }
  /* Grid tracks live text wrapping during width changes; fade retains content through collapse. */
  .expandable .message-details { display: grid; grid-template-rows: 0fr; margin-block: -6px; transition: grid-template-rows .2s ease-in-out, margin-block .2s ease-in-out; }
  .expandable.selected .message-details { grid-template-rows: 1fr; margin-block: 0; }
  .expandable .message-details > div { min-height: 0; overflow: hidden; }
  @media (prefers-reduced-motion: reduce) {
    .expandable .message-details { transition: none; }
  }
  .message-details :global(img) { max-width: 100%; height: auto; }
  .message-details :global(pre) { overflow-x: auto; }
  .message-title:focus-visible, .show-full-alert:focus-visible { outline: 2px solid var(--vscode-focusBorder, #bd1f66); outline-offset: 2px; }
  .message-meta { display: flex; flex-direction: column; align-items: flex-end; text-align: right; gap: 4px; max-width: 45%; flex-shrink: 0; }
  .message-time { font-weight: 600; }
  .message-meta .message-from { color: var(--vscode-descriptionForeground, #777); font-size: .8em; font-weight: normal; }
  .overdue .message-time { color: #c42b1c; }
  header { display: flex; align-items: flex-start; gap: 12px; }
  .message-heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; min-width: 0; }
  .message-heading { flex: 1; }
  header a { font-weight: 600; color: var(--desktop-chat-fg); text-decoration: none; }
  .message-meta span, time, .approval-notice { font-size: .85em; color: var(--vscode-descriptionForeground); }
  .muted { opacity: .75; }
  .message-actions { display: flex; flex-wrap: wrap; gap: 6px; }
  .message-actions button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
  .message-actions .primary-action { background: transparent; color: var(--desktop-accent-strong, #bd1f66); border: 1px solid var(--desktop-accent-strong, #bd1f66); font-weight: 700; }
  .message-actions .primary-action:hover { border-color: var(--desktop-accent, #e83e8c); }
  .message-actions .primary-action:focus-visible { outline: 2px solid var(--desktop-accent-strong, #bd1f66); outline-offset: 2px; }
  .approval-decision { display: grid; gap: 4px; margin: 8px 0; }
  .markdown-body :global(p) { margin: 6px 0; }
</style>

<script lang="ts">
  import { fade } from 'svelte/transition';
  import { prefersReducedMotion } from 'svelte/motion';
  import type { AgentMessageVM, RecordAgentMessageDecision, SnoozeAgentMessage } from './types';
  import { markdownPreviewText, renderMarkdown } from './markdown';
  import { messageNeedsAttention, reminderTiming } from '../agentMessages';
  import { formatRelativeDocumentTime } from '../documentDates';
  import SnoozeReminderDialog from './SnoozeReminderDialog.svelte';
  import { agentMessageTopicIds, type AgentMessageTopicReference } from '../../../../shared/viewModels/agentMessageVms';
  import { iconForTopic } from './viewRegistry';
  import CardControls from './CardControls.svelte';
  import PlacementContent from './PlacementContent.svelte';
  import TopicPlacement from './TopicPlacement.svelte';
  import { CARD_CONFIGURATION, type PlacementCardState } from './cardConfiguration';

  let { message, onSetStatus, onRecordDecision, onSnooze, attachmentBaseUrl = '', embedded = false,
    compact = false, onShowDetails, detailsExpanded = false, onOpenMessage, actionsBusy = false,
    placementState, onOpenTopic, onOpenWorkstream }: {
    message: AgentMessageVM; onSetStatus: (id: string, status: AgentMessageVM['status']) => void;
    onRecordDecision?: RecordAgentMessageDecision; onSnooze?: SnoozeAgentMessage;
    attachmentBaseUrl?: string; embedded?: boolean; compact?: boolean;
    onShowDetails?: (event: MouseEvent) => void; detailsExpanded?: boolean;
    actionsBusy?: boolean;
    onOpenMessage?: () => void; placementState?: PlacementCardState | null;
    onOpenTopic?: (id: string) => void; onOpenWorkstream?: (id: string) => void;
  } = $props();
  const detailsId = $props.id();
  const showContent = $derived(!compact || detailsExpanded);
  const configuration = $derived(CARD_CONFIGURATION[message.card?.type ?? 'standard']);
  let ownPlacementState = $state<PlacementCardState | null>(null);
  const placement = $derived(placementState ?? ownPlacementState);
  const proposal = $derived(message.card?.type === 'placement' ? message.card.result.suggestions[0] : undefined);
  const previewText = $derived(markdownPreviewText(message.description));
  const topicReferences = $derived<AgentMessageTopicReference[]>(message.topicReferences
    ?? agentMessageTopicIds(message).map(id => ({ id, title: null, unavailableReason: 'Topic context unavailable.' })));
  const firstTopic = $derived(topicReferences[0]);
  const openLabel = $derived(firstTopic?.title != null ? `Open Topic: ${firstTopic.title}. Alert: ${message.title}`
    : `Open Agent Message: ${message.title}${firstTopic ? ' (Topic unavailable)' : ' (Workstream-wide)'}`);
  const hasMenu = $derived(configuration.actions === 'placement' || !!onOpenMessage
    || message.status === 'resolved' || message.category === 'approval'
    || (message.category === 'reminder' && !!onSnooze));
  let recording = $state(false);
  let decidedBy = $state('');
  let now = $state(Date.now());
  let showSnooze = $state(false);
  const timing = $derived(reminderTiming(message, now));
  const timestamp = $derived(timing && message.dueAt !== undefined ? message.dueAt : message.createdAt);
  const timeText = $derived(message.status === 'resolved' ? 'Closed'
    : timing?.text ?? formatRelativeDocumentTime(message.createdAt, now));
  const attention = $derived(messageNeedsAttention(message));
  const messageUrl = $derived(`working-memory://open/agent-message/${encodeURIComponent(message.id)}`);
  $effect(() => { void message; now = Date.now(); });
  $effect(() => {
    if (message.status !== 'open') return;
    const timer = window.setInterval(() => { now = Date.now(); }, message.category === 'reminder' ? 1000 : 30_000);
    return () => clearInterval(timer);
  });
  $effect(() => { if (message.category !== 'reminder' || message.status === 'resolved') showSnooze = false; });
  async function recordDecision(outcome: 'approved' | 'rejected'): Promise<void> {
    if (!onRecordDecision || recording || !decidedBy.trim()) return;
    recording = true;
    try { await onRecordDecision(message.id, outcome, decidedBy.trim()); }
    finally { recording = false; }
  }
  function disclose(event: MouseEvent): void {
    if (actionsBusy || event.button !== 0 || !compact || !onShowDetails || !(event.target instanceof Element)
      || event.target.closest('button,a,input,label,select,textarea,summary,[role="menu"]')
      || window.getSelection()?.toString()) return;
    onShowDetails(event);
  }
</script>

{#snippet menuItems()}
  {#if configuration.actions === 'placement'}
    <button role="menuitem" aria-label="Refresh" disabled={!placement || !placement.saved || placement.applying}
      onclick={() => placement?.refresh()}><span class="codicon codicon-refresh" aria-hidden="true"></span>Refresh</button>
    <button role="menuitem" aria-label="Bug Report" disabled={!placement} onclick={() => placement?.report()}>
      <span class="codicon codicon-bug" aria-hidden="true"></span>Bug Report</button>
  {/if}
  {#if onOpenMessage}
    <button class="open-topic show-full-alert" role="menuitem" aria-label={openLabel} onclick={onOpenMessage}>
      <span class="codicon codicon-go-to-file" aria-hidden="true"></span>{firstTopic?.title != null ? 'Open Topic' : 'Open Agent Message'}</button>
  {:else if message.card?.type === 'placement'}
    <a role="menuitem" href="working-memory://open/topic/{encodeURIComponent(message.topics[0])}">
      <span class="codicon codicon-go-to-file" aria-hidden="true"></span>Open Topic</a>
  {/if}
  {#if message.category === 'reminder' && message.status !== 'resolved' && onSnooze}
    <button role="menuitem" aria-label="Snooze" aria-haspopup="dialog" onclick={() => { showSnooze = true; }}>
      <span class="codicon codicon-clock" aria-hidden="true"></span>Snooze</button>
  {/if}
  {#if message.status === 'resolved'}
    <button role="menuitem" aria-label="Reopen" onclick={() => onSetStatus(message.id, 'open')}>
      <span class="codicon codicon-discard" aria-hidden="true"></span>Reopen</button>
  {/if}
  {#if message.category === 'approval'}
    <p class="approval-notice">This message is not authorization to execute an action. Review any tool action confirmation separately.</p>
    {#if message.decision}
      <p>Recorded decision: {message.decision.outcome} by {message.decision.decided_by}</p>
      {#if message.decision.reason}<p>{message.decision.reason}</p>{/if}
      {#if message.decision.decided_at !== undefined}<time datetime={new Date(message.decision.decided_at * 1000).toISOString()}>{new Date(message.decision.decided_at * 1000).toLocaleString()}</time>{/if}
    {:else if message.status !== 'resolved' && onRecordDecision}
      <div role="group" aria-label="Record a decision, not execution authorization">
      <label>Recorded by<input bind:value={decidedBy} placeholder="Display name, not proof of identity" disabled={recording} /></label>
      <button role="menuitem" title="Record approved" aria-label="Record approved" disabled={recording || !decidedBy.trim()}
        onclick={() => void recordDecision('approved')}><span class="codicon codicon-check" aria-hidden="true"></span>Record approved</button>
      <button role="menuitem" title="Record rejected" aria-label="Record rejected" disabled={recording || !decidedBy.trim()}
        onclick={() => void recordDecision('rejected')}><span class="codicon codicon-close" aria-hidden="true"></span>Record rejected</button>
      </div>
    {/if}
  {/if}
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_click_events_have_key_events (the native title button provides keyboard disclosure) -->
<article class="agent-message" class:embedded class:expandable={compact} class:compact={compact && !detailsExpanded}
  class:placement-card={message.card?.type === 'placement'}
  class:selected={detailsExpanded} class:reminder={timing !== null} class:overdue={timing?.overdue}
  class:needs-attention={attention} class:message-error={attention && message.severity === 'error'}
  class:message-warning={attention && message.severity === 'warning'} class:muted={message.status !== 'open'}
  data-agent-message-id={message.id} onclick={disclose}>
  <header>
    <div class="message-heading">
      {#if compact}
        <button class="message-title"
          title={message.title} aria-label={!detailsExpanded && configuration.compactTitle ? message.title : undefined}
          onclick={onShowDetails} aria-expanded={detailsExpanded} aria-controls={detailsId}>
          {detailsExpanded ? message.title : configuration.compactTitle ?? message.title}
        </button>
      {:else}<a href={messageUrl} title={messageUrl}>{message.title}</a>{/if}
      <CardControls {configuration} {actionsBusy} onAccept={placement ? () => { void placement.apply(); } : undefined}
        acceptDisabledReason={placement?.acceptDisabledReason ?? 'Open the Topic to review this recommendation.'}
        onClose={message.status !== 'resolved' ? () => onSetStatus(message.id, 'resolved') : undefined}
        menu={hasMenu ? menuItems : undefined} />
    </div>
  </header>
  {#if message.card?.type === 'placement' && !placementState}
    <TopicPlacement id={message.topics[0]} title={message.title} resourceVersion={message.card.result.sourceVersion}
      editable={false} environment={attachmentBaseUrl} initialResult={message.card.result} storedMessage={message}
      bind:operation={ownPlacementState} {onOpenTopic} {onOpenWorkstream} />
  {/if}
  {#if onOpenMessage}
    <div class="message-topic-context">
      {#if firstTopic}
        {#if firstTopic.title !== null}
          <button class="message-topic-link" title={firstTopic.title} aria-label="Open Topic: {firstTopic.title}" onclick={onOpenMessage}>
            <span class="codicon codicon-{iconForTopic(firstTopic.topicType ?? '', firstTopic.icon)}" aria-hidden="true"></span><span class="message-topic-title">{firstTopic.title}</span>
          </button>
        {:else}<span class="topic-unavailable" title={firstTopic.unavailableReason}>Topic unavailable</span>{/if}
        {#if topicReferences.length > 1}
          <span class="more-topics" role="note" title={topicReferences.slice(1).map(topic => topic.title ?? `Unavailable Topic (${topic.id})`).join('\n')}
            aria-label="{topicReferences.length - 1} more linked Topics: {topicReferences.slice(1).map(topic => topic.title ?? 'Topic unavailable').join(', ')}">+{topicReferences.length - 1} more</span>
        {/if}
      {:else}<span class="workstream-wide">Workstream-wide</span>{/if}
    </div>
  {/if}
  {#if compact}
    <div class="card-preview" aria-hidden={detailsExpanded}>
      <div>
        {#if message.card?.type === 'placement'}
          <div class="compact-placement">
            {#if proposal}
              <span title="Existing parents are unchanged unless a parent is explicitly recommended.">Parent: {proposal.parent?.title ?? 'No parent recommended'}</span>
              <span>Workstream: {proposal.workstream.title}</span>
            {:else}<span>No new placement recommended.</span><span>Existing relationships are unchanged.</span>{/if}
          </div>
        {:else}<p class="compact-text">{previewText || 'No message content'}</p>{/if}
      </div>
    </div>
  {/if}
  <div id={detailsId} class="message-details" inert={!showContent}>
    {#if showContent}
      <div transition:fade={{ duration: compact && !prefersReducedMotion.current ? 200 : 0 }}>
        {#if message.card?.type === 'placement'}
          <PlacementContent result={placement?.loading || placement?.error ? placement.result : placement?.result ?? message.card.result}
            state={placement} {onOpenTopic} {onOpenWorkstream} />
        {:else}
          <div class="markdown-body">{#if message.description.trim()}{@html renderMarkdown(message.description, attachmentBaseUrl)}{:else}<p>No message content</p>{/if}</div>
          {#if message.recommendedAction}
            <strong>Recommended action</strong><div class="markdown-body">{@html renderMarkdown(message.recommendedAction, attachmentBaseUrl)}</div>
          {/if}
        {/if}
        {#if message.category === 'approval'}
          <p class="approval-notice">This message is not authorization to execute an action.</p>
          {#if message.decision}<section class="approval-decision" aria-label="Recorded approval decision">Recorded decision: {message.decision.outcome} by {message.decision.decided_by}</section>{/if}
        {/if}
      </div>
    {/if}
  </div>
    <footer class="message-meta">
      {#if !embedded && showContent}<span class="message-from">{message.agentName}</span>{/if}
      <time class="message-time" datetime={new Date(timestamp * 1000).toISOString()}
        title={`${timing ? 'Due' : 'Received'} ${new Date(timestamp * 1000).toLocaleString()}`}
        role={timing?.overdue ? 'status' : undefined}>{timeText}</time>
    </footer>
  {#if showSnooze && message.category === 'reminder' && message.status !== 'resolved' && onSnooze}
    <SnoozeReminderDialog {message} {onSnooze} onClose={() => { showSnooze = false; }} />
  {/if}
</article>

<style>
  .agent-message { display: flex; flex-direction: column; gap: 3px; border: 1px solid var(--vscode-widget-border, #555); border-left: 3px solid #a3a3a3; border-radius: 5px; padding: 10px; margin: 6px 0; overflow-wrap: anywhere; }
  .agent-message.embedded { border: 0; border-radius: 0; padding: 0; margin: 0; }
  .compact.placement-card { padding-block: 5px; gap: 2px; }
  .message-topic-context { display: flex; align-items: baseline; gap: 6px; min-width: 0; font-size: .85em; }
  .message-topic-link { display: flex; align-items: center; gap: 6px; min-width: 0; border: 0; padding: 0; background: transparent; color: var(--vscode-textLink-foreground); font: inherit; text-align: left; cursor: pointer; }
  .message-topic-link .codicon { flex-shrink: 0; }
  .message-topic-title { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .more-topics { flex-shrink: 0; color: var(--vscode-descriptionForeground); }
  .workstream-wide, .topic-unavailable { color: var(--vscode-descriptionForeground); }
  .needs-attention { border-left-color: var(--vscode-textLink-foreground); }
  .message-warning { border-left-color: #b78308; }
  .message-error, .overdue { border-left-color: #c42b1c; }
  .reminder:not(.overdue) { border-left-color: #a3a3a3; }
  .expandable { box-sizing: border-box; width: 100%; min-width: 0; margin: 0; container: agent-message / inline-size; }
  .selected { box-shadow: 0 0 0 1px var(--vscode-widget-border, #777); }
  .expandable header { flex-direction: column; }
  .expandable .message-heading { display: grid; grid-template-columns: minmax(0, 1fr) auto; width: 100%; align-items: start; gap: 8px; }
  .message-title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; border: 0; padding: 0; background: transparent; font: inherit; font-weight: 600; text-align: left; color: var(--desktop-chat-fg); cursor: pointer; min-width: 0; }
  .selected .message-title { display: block; overflow: visible; -webkit-line-clamp: unset; }
  /* Reintroduce the preview after details begin collapsing, without premeasured heights. */
  .card-preview { display: grid; grid-template-rows: 1fr; transition: grid-template-rows .1s ease-in-out .1s; font: inherit; line-height: 1.2; }
  .card-preview > div { min-height: 0; overflow: hidden; }
  .selected .card-preview { grid-template-rows: 0fr; transition: grid-template-rows .2s ease-in-out; }
  .compact-placement { display: flex; flex-direction: column; gap: 2px; font-weight: normal; }
  .compact-text { margin: 0; display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden; }
  .message-details { min-width: 0; }
  .expandable .message-details { display: grid; grid-template-rows: 0fr; transition: grid-template-rows .2s ease-out; }
  .expandable.selected .message-details { grid-template-rows: 1fr; margin-block: 0; transition-timing-function: ease-in; }
  .expandable .message-details > div { min-height: 0; overflow: hidden; }
  @media (prefers-reduced-motion: reduce) { .expandable .message-details, .card-preview, .selected .card-preview { transition: none; } }
  .message-details :global(img) { max-width: 100%; height: auto; }
  .message-details :global(pre) { overflow-x: auto; }
  .message-title:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
  .message-meta { display: block; align-self: stretch; margin-top: auto; text-align: right; max-width: 100%; font-size: .8em; color: var(--vscode-descriptionForeground); }
  .message-from::after { content: ' | '; white-space: pre-wrap; }
  .message-time, .message-from { font: inherit; }
  .overdue .message-time { color: #c42b1c; }
  header { display: flex; align-items: flex-start; gap: 12px; }
  .message-heading { flex: 1; display: flex; align-items: baseline; gap: 8px; min-width: 0; }
  header a { font-weight: 600; color: var(--desktop-chat-fg); text-decoration: none; }
  .approval-notice { font-size: .85em; color: var(--vscode-descriptionForeground); }
  .muted { opacity: .75; }
  .markdown-body :global(p) { margin: 6px 0; }
  input { box-sizing: border-box; min-width: 0; max-width: 100%; width: 100%; }
</style>

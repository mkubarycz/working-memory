<script lang="ts">
  import type { AgentMessageVM, AttachmentRef, SaveState, TopicPatch, TopicVM } from './types';
  import { formatDocumentTimestamp as fmtTs } from '../documentDates';
  import UnreadBadge from '../UnreadBadge.svelte';
  import { unreadResponseCount, type UnreadResponse } from '../chatUnread';
  import { getTopicTypeConfig, iconForTopic } from './viewRegistry';
  import { renderMarkdown } from './markdown';
  import { imageFilesFromTransfer } from './imageFiles';
  import { markdownFromClipboard } from './markdownPaste';
  import SaveStatus from './SaveStatus.svelte';
  import AgentMessageCallouts from './AgentMessageCallouts.svelte';
  import HybridMarkdownEditor from './HybridMarkdownEditor.svelte';
  import RelatedTopics from './RelatedTopics.svelte';
  import TopicPlacement from './TopicPlacement.svelte';
  import DisclosureMenu from '../DisclosureMenu.svelte';
  import type { PlacementCardState } from './cardConfiguration';
  import type { ActiveResourceDrag, TopicLinkReference } from '../resourceDrag';

  interface Props {
    unreadResponses?: UnreadResponse[];
    topic: TopicVM;
    saveState: SaveState;
    onSaveTopic: (patch: TopicPatch) => void;
    onOpenTopic: (id: string) => void;
    onOpenWorkstream: (id: string) => void;
    onSetAgentMessageStatus: (id: string, status: AgentMessageVM['status']) => void;
    onRecordDecision?: import('./types').RecordAgentMessageDecision;
    onSnooze?: import('./types').SnoozeAgentMessage;
    revealMessageId?: string;
    onMessageRevealed?: (id: string) => void;
    attachmentBaseUrl?: string;
    onAttachImages?: (files: File[]) => Promise<AttachmentRef[]>;
    onOpenLink?: (href: string) => void;
    titlePlaceholder?: string;
    draft?: boolean;
    showRelatedTopics?: boolean;
    placementAutoLoad?: boolean;
    placementEnvironment?: string;
    activeDrag?: ActiveResourceDrag | null;
    onAddChild?: (parent: TopicLinkReference, workstream: TopicLinkReference) => Promise<void>;
    onTopicAdded?: () => Promise<void>;
    onBeforePlacementApply?: (id: string) => void;
    newWorkstreamTitle?: string;
    onNewWorkstreamTitleChange?: (title: string) => void;
  }

  let {
    unreadResponses = [],
    topic,
    saveState,
    onSaveTopic,
    onOpenTopic,
    onOpenWorkstream,
    onSetAgentMessageStatus,
    onRecordDecision,
    onSnooze,
    revealMessageId,
    onMessageRevealed,
    attachmentBaseUrl = '',
    onAttachImages = async () => [],
    onOpenLink,
    titlePlaceholder = '',
    draft = false,
    showRelatedTopics = false,
    placementAutoLoad = false,
    placementEnvironment = '',
    activeDrag = $bindable(null),
    onAddChild,
    onTopicAdded,
    onBeforePlacementApply,
    newWorkstreamTitle,
    onNewWorkstreamTitleChange,
  }: Props = $props();

  const STATUSES = ['open', 'closed'];

  function onTitleInput(event: Event): void {
    topic.title = (event.currentTarget as HTMLInputElement).value;
    onSaveTopic({ title: topic.title });
  }

  function onStatusChange(event: Event): void {
    topic.status = (event.currentTarget as HTMLSelectElement).value;
    onSaveTopic({ status: topic.status });
  }

  function onTopicTypeChange(event: Event): void {
    const topicType = (event.currentTarget as HTMLSelectElement).value;
    const typeMeta = topic.topicTypes?.find((candidate) => candidate.id === topicType) ?? null;
    topic.topicType = topicType;
    topic.typeMeta = typeMeta;
    onSaveTopic({ topicType });
  }

  function onBodyInput(event: Event): void {
    topic.body = (event.currentTarget as HTMLTextAreaElement).value;
    onSaveTopic({ body: topic.body });
  }

  function updateBody(target: TopicVM, save: (patch: TopicPatch) => void, body: string): void {
    target.body = body;
    save({ body });
  }

  let bodyInput = $state<HTMLTextAreaElement | null>(null);
  let attachmentError = $state('');
  let attachingImages = $state(false);

  async function attachImages(files: File[]): Promise<void> {
    if (files.length === 0 || attachingImages) {
      return;
    }
    const target = topic;
    const save = onSaveTopic;
    const selectionStart = bodyInput?.selectionStart ?? topic.body.length;
    const selectionEnd = bodyInput?.selectionEnd ?? selectionStart;
    attachingImages = true;
    attachmentError = '';
    try {
      const attachments = await onAttachImages(files);
      const markdown = attachments
        .map((attachment) => `![${attachment.filename.replace(/[\[\]]/g, '')}](wm-attachment:${attachment.id})`)
        .join('\n\n');
      const before = target.body.slice(0, selectionStart);
      const after = target.body.slice(selectionEnd);
      const prefix = before && !before.endsWith('\n') ? '\n\n' : '';
      const suffix = after && !after.startsWith('\n') ? '\n\n' : '';
      updateBody(target, save, `${before}${prefix}${markdown}${suffix}${after}`);
      requestAnimationFrame(() => {
        const cursor = before.length + prefix.length + markdown.length;
        bodyInput?.focus();
        bodyInput?.setSelectionRange(cursor, cursor);
      });
    } catch (error) {
      attachmentError = error instanceof Error ? error.message : String(error);
    } finally {
      attachingImages = false;
    }
  }

  function onBodyPaste(event: ClipboardEvent): void {
    const files = imageFilesFromTransfer(event.clipboardData);
    if (files.length > 0) {
      event.preventDefault();
      void attachImages(files);
      return;
    }
    try {
      const source = markdownFromClipboard(event.clipboardData);
      if (source === null || !bodyInput) return;
      event.preventDefault();
      attachmentError = '';
      if (source) {
        bodyInput.setRangeText(source, bodyInput.selectionStart, bodyInput.selectionEnd, 'end');
        updateBody(topic, onSaveTopic, bodyInput.value);
      }
    } catch (error) {
      event.preventDefault();
      attachmentError = error instanceof Error ? error.message : String(error);
    }
  }

  function onBodyDragOver(event: DragEvent): void {
    if ([...(event.dataTransfer?.items ?? [])].some((item) => item.kind === 'file' && item.type.startsWith('image/'))) {
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
    }
  }

  function onBodyDrop(event: DragEvent): void {
    const files = imageFilesFromTransfer(event.dataTransfer);
    if (files.length === 0) {
      return;
    }
    event.preventDefault();
    void attachImages(files);
  }

  // Type-aware icon + label: the control-plane TopicType icon drives the header,
  // with a registry override / shared fallback resolved in `iconForTopic`.
  const icon = $derived(iconForTopic(topic.topicType, topic.typeMeta?.icon));
  const typeLabel = $derived(topic.typeMeta?.label ?? topic.topicType);
  // Per-type extra settings (empty for types with no registry entry).
  const extraSettings = $derived(
    getTopicTypeConfig(topic.topicType).extraSettings ?? [],
  );

  // Ids of workstreams this topic is focused/pinned in — drives the glow-up
  // treatment on the merged Workstreams list.
  const focusedIds = $derived(
    new Set(topic.focusedWorkstreams.map((w) => w.id)),
  );

  let bodyMode = $state<'hybrid' | 'source' | 'preview' | 'related'>('hybrid');
  $effect(() => {
    if (!topic.editable && bodyMode !== 'related') bodyMode = 'preview';
    else if (topic.editable && bodyMode === 'preview') bodyMode = 'hybrid';
  });
  const renderedBody = $derived(renderMarkdown(topic.body || '', attachmentBaseUrl));

  // Family-tree scroll cues: show top/bottom fades only when there's more to
  // scroll in that direction, so the lineage reads as scrollable.
  let scrollEl = $state<HTMLDivElement | null>(null);
  let placementController = $state<{ refresh: () => Promise<void> }>();
  let placementState = $state<PlacementCardState | null>(null);
  const hasFamily = $derived(topic.parents.length > 0 || topic.children.length > 0);
  const initialPlacement = $derived(topic.agentMessages.find(message => message.card?.type === 'placement' && message.status !== 'resolved'));
  const storedPlacement = $derived(initialPlacement ?? topic.agentMessages.find(message => message.card?.type === 'placement'));
  const cardMessages = $derived.by(() => {
    const updated = placementState?.message;
    if (updated === null) return topic.agentMessages.filter(message => message.card?.type !== 'placement' || message.status === 'resolved');
    const version = Math.max(0, ...topic.agentMessages.filter(message => message.card?.type === 'placement')
      .map(message => message.resourceVersion ?? 0));
    if (!updated || !updated.topics.includes(topic.id) || (updated.resourceVersion ?? 0) <= version) return topic.agentMessages;
    return [...topic.agentMessages.filter(message => message.card?.type !== 'placement'), updated];
  });
  let canUp = $state(false);
  let canDown = $state(false);

  function updateScrollCues(): void {
    const el = scrollEl;
    if (!el) {
      canUp = false;
      canDown = false;
      return;
    }
    canUp = el.scrollTop > 1;
    canDown = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
  }

  $effect(() => {
    const el = scrollEl;
    // Re-run when the lineage changes so cues track the new content height.
    void topic.parents;
    void topic.children;
    if (!el) {
      canUp = false;
      canDown = false;
      return;
    }
    updateScrollCues();
    const ro = new ResizeObserver(() => updateScrollCues());
    ro.observe(el);
    return () => ro.disconnect();
  });
</script>

<header class="head">
  {#if topic.editable}
    <div class="title-field">
      {#if (topic.topicTypes?.length ?? 0) > 0}
        <label class="type-picker" title={`Topic type: ${typeLabel}`}>
          <span aria-hidden="true" class="type-icon codicon codicon-{icon}"></span>
          <span aria-hidden="true" class="type-picker-chevron codicon codicon-chevron-down"></span>
          <select value={topic.topicType} onchange={onTopicTypeChange} aria-label="Topic type">
            {#each topic.topicTypes ?? [] as topicType (topicType.id)}
              <option value={topicType.id ?? ''}>{topicType.label}</option>
            {/each}
          </select>
        </label>
      {/if}
      <input
        class="title-input"
        class:with-type-picker={(topic.topicTypes?.length ?? 0) > 0}
        value={topic.title}
        oninput={onTitleInput}
        aria-label="Topic title"
        title={topic.title}
        placeholder={titlePlaceholder}
      />
    </div>
  {:else}
    <span class="type-icon codicon codicon-{icon}" title={typeLabel}></span>
    <h1 class="title" title={topic.title}>{topic.title}</h1>
  {/if}
  {#if !draft}
    <UnreadBadge count={unreadResponseCount(unreadResponses, 'topic', topic.id)} />
    <span class="rv-label mono" title="Resource version">v{topic.resourceVersion}</span>
    <SaveStatus state={saveState} />
  {/if}
</header>

<section class="topic-metadata" aria-label="Topic metadata">
<section class="attrs" aria-label="Topic attributes">
  <div class="attr">
    <span class="v" aria-label="Status">
      {#if topic.editable}
        <select value={topic.status} onchange={onStatusChange} aria-label="Status">
          {#each STATUSES as s}
            <option value={s}>{s}</option>
          {/each}
        </select>
      {:else}
        {topic.status}
      {/if}
    </span>
  </div>
  <div class="attr">
    <span class="v ws-cell">
      {#if draft && newWorkstreamTitle !== undefined}
        <input
          class="new-workstream-input"
          value={newWorkstreamTitle}
          oninput={(event) => onNewWorkstreamTitleChange?.(event.currentTarget.value)}
          placeholder="New workstream"
          aria-label="New workstream"
          maxlength="120"
        />
      {/if}
      {#if topic.workstreams.length > 1}
        <DisclosureMenu label="Workstreams">
          {#snippet caption()}
            <span>{topic.workstreams[0].title}</span>
            {#if focusedIds.has(topic.workstreams[0].id)}<span class="codicon codicon-pinned" aria-label="Focused here"></span>{/if}
          {/snippet}
          {#each topic.workstreams as w (w.id)}
            <button role="menuitem" class="ws-chip" class:pinned={focusedIds.has(w.id)}
              onclick={() => onOpenWorkstream(w.id)} title={w.id}>
              <span>{w.title}</span>{#if focusedIds.has(w.id)}<span class="codicon codicon-pinned pin-badge" aria-label="Focused here"></span>{/if}
            </button>
          {/each}
        </DisclosureMenu>
      {:else}
      {#each topic.workstreams as w (w.id)}
        <button
          class="ws-chip"
          class:pinned={focusedIds.has(w.id)}
          onclick={() => onOpenWorkstream(w.id)}
          title={w.id}
        >
          <span class="ws-chip-title">{w.title}</span>
          {#if focusedIds.has(w.id)}
            <span class="codicon codicon-pinned pin-badge" title="Focused here"></span>
          {/if}
        </button>
      {/each}
      {/if}
      {#if topic.workstreams.length === 0 && newWorkstreamTitle === undefined}<span aria-label="No workstreams">—</span>{/if}
    </span>
  </div>
  {#each extraSettings as setting (setting.label)}
    <div class="attr">
      <span class="k">{setting.label}</span>
      <span class="v">{setting.value(topic)}</span>
    </div>
  {/each}
</section>
{#if !draft}
  <div class="head-meta">
    <DisclosureMenu label="Topic dates" title={`Updated ${fmtTs(topic.updatedAt)}`}>
      {#snippet caption()}<span>Updated {fmtTs(topic.updatedAt)}</span>{/snippet}
      <span role="menuitem" tabindex="0" title={`Created ${fmtTs(topic.createdAt)}`}>Created {fmtTs(topic.createdAt)}</span>
    </DisclosureMenu>
  </div>
{/if}
{#if !draft && topic.id}
  <DisclosureMenu label="Topic actions" icon="ellipsis" disabled={saveState !== 'idle' && saveState !== 'saved'}>
    <button role="menuitem" aria-label="Refresh placement" onclick={() => placementController?.refresh()}>
      <span class="codicon codicon-refresh" aria-hidden="true"></span>Refresh placement
    </button>
  </DisclosureMenu>
{/if}
</section>

{#snippet relatedPanel()}
  <aside class="family" aria-label="Family tree">
    <div class="family-heading">
    <h2 class="family-title">
      <span class="codicon codicon-type-hierarchy"></span>
      Family tree
    </h2>
    </div>
    <div class="family-scroll" bind:this={scrollEl} onscroll={updateScrollCues}>
      {#if topic.parents.length > 0}
        <div class="fam-group">
          <span class="fam-label">Parents</span>
          {#each topic.parents as p (p.id)}
            <button class="fam-row" onclick={() => onOpenTopic(p.id)} title={p.id}>
              <span class="fam-row-title">{p.title}</span>
              {#if p.agentMessageCount > 0}
                <span
                  class="alert-count"
                  class:sev-alert={p.agentMessageSeverity === 'error' || p.agentMessageSeverity === 'overdue'}
                  title="{p.agentMessageCount} agent messages needing attention"
                >{p.agentMessageCount}</span>
              {/if}
            </button>
          {/each}
        </div>
      {/if}

      {#if topic.children.length > 0}
        <div class="fam-group">
          <span class="fam-label">Children</span>
          {#each topic.children as c (c.id)}
            <button class="fam-row" onclick={() => onOpenTopic(c.id)} title={c.id}>
              <span class="fam-row-title">{c.title}</span>
              {#if c.agentMessageCount > 0}
                <span
                  class="alert-count"
                  class:sev-alert={c.agentMessageSeverity === 'error' || c.agentMessageSeverity === 'overdue'}
                  title="{c.agentMessageCount} agent messages needing attention"
                >{c.agentMessageCount}</span>
              {/if}
            </button>
          {/each}
        </div>
      {/if}

      {#if topic.parents.length === 0 && topic.children.length === 0}
        <p class="fam-empty">No lineage.</p>
      {/if}
    </div>
    <div class="fam-fade fam-fade-top" class:show={canUp} aria-hidden="true"></div>
    <div class="fam-fade fam-fade-bottom" class:show={canDown} aria-hidden="true">
      <span class="codicon codicon-chevron-down fam-fade-chevron"></span>
    </div>
  </aside>
  {#if showRelatedTopics && !draft && topic.id}
    <RelatedTopics id={topic.id} resourceVersion={topic.resourceVersion} {onOpenTopic} {attachmentBaseUrl}
      bind:activeDrag {onAddChild} onAdded={onTopicAdded} />
  {/if}
{/snippet}

{#if !draft && topic.id}
  <TopicPlacement bind:this={placementController} bind:operation={placementState}
    id={topic.id} title={topic.title} resourceVersion={topic.resourceVersion}
    autoLoad={placementAutoLoad && !hasFamily} environment={placementEnvironment}
    initialResult={initialPlacement?.card?.type === 'placement' ? initialPlacement.card.result : undefined}
    storedMessage={storedPlacement}
    storedMessageIds={topic.agentMessages.filter(message => message.card?.type === 'placement').map(message => message.id)}
    saved={saveState === 'idle' || saveState === 'saved'} editable={topic.editable}
    {onOpenTopic} {onOpenWorkstream} onBeforeApply={onBeforePlacementApply} onApplied={onTopicAdded}
    onUpdated={onTopicAdded} />
{/if}

<AgentMessageCallouts agentMessages={cardMessages} {placementState} {onOpenTopic} {onOpenWorkstream}
  {onSetAgentMessageStatus} {onRecordDecision} {onSnooze} {attachmentBaseUrl} {revealMessageId} {onMessageRevealed} />

<section class="body-section" aria-label="Topic body">
  <div class="tab-panel">
    <div class="tab-bar" role="tablist" aria-label="Body view mode">
      {#if topic.editable}
        <button
          type="button"
          role="tab"
          id="tab-hybrid"
          class="tab"
          class:active={bodyMode === 'hybrid'}
          aria-selected={bodyMode === 'hybrid'}
          aria-controls="tabpanel-body"
          onclick={() => (bodyMode = 'hybrid')}
        >
          Live
        </button>
        <button
          type="button"
          role="tab"
          id="tab-source"
          class="tab"
          class:active={bodyMode === 'source'}
          aria-selected={bodyMode === 'source'}
          aria-controls="tabpanel-body"
          onclick={() => (bodyMode = 'source')}
        >
          Source
        </button>
      {:else}
        <button type="button" class="tab" class:active={bodyMode === 'preview'} id="tab-preview"
          role="tab" aria-selected={bodyMode === 'preview'} aria-controls="tabpanel-body" onclick={() => bodyMode = 'preview'}>Preview</button>
      {/if}
      <button type="button" class="tab" class:active={bodyMode === 'related'} id="tab-related"
        role="tab" aria-selected={bodyMode === 'related'} aria-controls="tabpanel-body" onclick={() => bodyMode = 'related'}>Related</button>
    </div>
    <div
      class="tab-content"
      id="tabpanel-body"
      role="tabpanel"
      aria-labelledby={`tab-${bodyMode}`}
    >
      {#if bodyMode === 'related'}
        {@render relatedPanel()}
      {:else if topic.editable && bodyMode === 'hybrid'}
        <HybridMarkdownEditor
          value={topic.body}
          {attachmentBaseUrl}
          onInput={updateBody.bind(null, topic, onSaveTopic)}
          {onAttachImages}
          {onOpenLink}
        />
      {:else if topic.editable && bodyMode === 'source'}
        <textarea
          bind:this={bodyInput}
          class="body-input"
          value={topic.body}
          oninput={onBodyInput}
          onpaste={onBodyPaste}
          ondragover={onBodyDragOver}
          ondrop={onBodyDrop}
          spellcheck="false"
          aria-label="Topic body (Markdown)"
        ></textarea>
        {#if attachingImages}<p class="attachment-status">Attaching image…</p>{/if}
        {#if attachmentError}<p class="attachment-error" role="alert">{attachmentError}</p>{/if}
      {:else if topic.body}
        <!-- Safe to inject: renderMarkdown uses markdown-it `html: false`, so any
             authored raw HTML is escaped rather than emitted as live markup. -->
        <div class="markdown-body">{@html renderedBody}</div>
      {:else}
        <p class="body-empty">—</p>
      {/if}
    </div>
  </div>
</section>

<style>
  .topic-metadata { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px 20px; margin: 8px 0; }
  .head {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  /* Id + timestamps as a compact plain-text subline under the title bar,
     freeing those cells out of the attributes grid. */
  .head-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin: 2px 0 6px;
    font-size: 0.8em;
    color: var(--vscode-descriptionForeground);
  }


  .type-icon {
    font-size: 1.4em;
    color: var(--vscode-symbolIcon-keywordForeground, var(--vscode-foreground));
  }

  .type-picker {
    position: absolute;
    z-index: 1;
    top: 1px;
    bottom: 1px;
    left: 1px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 1px;
    width: 48px;
    padding: 0 4px;
    border-right: 1px solid var(--vscode-input-border, rgba(128, 128, 128, 0.25));
    border-radius: 4px 0 0 4px;
    cursor: pointer;
  }

  .type-picker:hover,
  .type-picker:focus-within {
    background: var(--vscode-toolbar-hoverBackground);
  }

  .type-picker-chevron {
    color: var(--vscode-descriptionForeground);
    font-size: 10px;
  }

  .type-picker select {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    cursor: pointer;
  }

  .title {
    margin: 0;
    font-size: 1.5em;
    font-weight: 600;
  }

  .title-input {
    width: 100%;
    font-size: 1.5em;
    font-weight: 600;
    padding: 4px 8px;
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: 4px;
  }

  .title-field {
    position: relative;
    flex: 1;
    min-width: 0;
  }

  .title-input.with-type-picker {
    padding-left: 60px;
  }

  .title-input:focus {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: -1px;
  }

  .attrs {
    display: flex;
    flex-direction: row;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 12px;
    padding: 0;
    background: var(--vscode-editor-background);
  }

  .attr {
    display: flex;
    align-items: baseline;
    gap: 6px;
  }

  .attr .k {
    font-size: 0.75em;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--vscode-descriptionForeground);
  }

  .attr .v {
    font-size: 0.95em;
    word-break: break-word;
  }

  .mono {
    font-family: var(--vscode-editor-font-family, monospace);
  }

  select {
    color: var(--vscode-dropdown-foreground);
    background: var(--vscode-dropdown-background);
    border: 1px solid var(--vscode-dropdown-border, transparent);
    border-radius: 4px;
    padding: 2px 6px;
  }

  h2 {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 1.05em;
    margin: 0 0 10px;
  }

  /* Tabbed body panel: a bordered content box with editor-style tabs sitting
     on its top edge. The active tab merges into the box (shares the top
     border, no seam) via a -1px bottom margin that overlaps the box border. */
  .tab-panel {
    margin-top: 8px;
  }

  .tab-bar {
    display: flex;
    gap: 2px;
    padding-left: 4px;
  }

  .tab {
    position: relative;
    padding: 5px 16px;
    border: 1px solid transparent;
    border-bottom: none;
    border-top-left-radius: 5px;
    border-top-right-radius: 5px;
    background: var(--vscode-tab-inactiveBackground, rgba(128, 128, 128, 0.12));
    color: var(--vscode-tab-inactiveForeground, var(--vscode-descriptionForeground));
    cursor: pointer;
    font-size: 0.85em;
  }

  .tab:hover {
    background: var(--vscode-tab-hoverBackground, var(--vscode-list-hoverBackground));
    color: var(--vscode-foreground);
  }

  .tab.active {
    /* Merge into the box: same background + shared border, pulled down 1px so
       the tab covers the box's top border and no seam shows. */
    background: var(--vscode-editor-background);
    color: var(--vscode-tab-activeForeground, var(--vscode-foreground));
    border-color: var(
      --vscode-panel-border,
      var(--vscode-widget-border, rgba(128, 128, 128, 0.35))
    );
    margin-bottom: -1px;
    z-index: 1;
  }

  .tab-content {
    min-height: 220px;
    padding: 12px 14px;
    background: var(--vscode-editor-background);
    border: 1px solid var(
      --vscode-panel-border,
      var(--vscode-widget-border, rgba(128, 128, 128, 0.35))
    );
    border-radius: 0 4px 4px 4px;
  }

  .body-input {
    display: block;
    width: 100%;
    min-height: 200px;
    resize: vertical;
    padding: 0;
    color: var(--vscode-input-foreground);
    background: transparent;
    border: none;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 0.9em;
    line-height: 1.5;
  }

  .body-input:focus {
    outline: none;
  }

  .body-empty {
    margin: 0;
    color: var(--vscode-descriptionForeground);
  }

  /* Rendered markdown — themed with --vscode-* vars so it reads in light+dark. */
  .markdown-body {
    line-height: 1.6;
    word-break: break-word;
  }

  .markdown-body :global(h1),
  .markdown-body :global(h2),
  .markdown-body :global(h3),
  .markdown-body :global(h4),
  .markdown-body :global(h5),
  .markdown-body :global(h6) {
    margin: 1em 0 0.5em;
    font-weight: 600;
    line-height: 1.3;
  }

  .markdown-body :global(h1) {
    font-size: 1.5em;
  }

  .markdown-body :global(h2) {
    font-size: 1.3em;
  }

  .markdown-body :global(h3) {
    font-size: 1.1em;
  }

  .markdown-body :global(:first-child) {
    margin-top: 0;
  }

  .markdown-body :global(p),
  .markdown-body :global(ul),
  .markdown-body :global(ol) {
    margin: 0.5em 0;
  }

  .markdown-body :global(ul),
  .markdown-body :global(ol) {
    padding-left: 1.5em;
  }

  .markdown-body :global(li) {
    margin: 0.2em 0;
  }

  .markdown-body :global(a) {
    color: var(--vscode-textLink-foreground);
    text-decoration: none;
  }

  .markdown-body :global(a:hover) {
    color: var(--vscode-textLink-activeForeground, var(--vscode-textLink-foreground));
    text-decoration: underline;
  }

  .markdown-body :global(code) {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 0.9em;
    padding: 0.15em 0.35em;
    border-radius: 3px;
    background: var(--vscode-textCodeBlock-background, rgba(128, 128, 128, 0.1));
  }

  .markdown-body :global(pre) {
    margin: 0.5em 0;
    padding: 10px 12px;
    overflow-x: auto;
    border-radius: 4px;
    background: var(--vscode-textCodeBlock-background, rgba(128, 128, 128, 0.1));
  }

  .markdown-body :global(pre code) {
    padding: 0;
    background: none;
    font-size: 0.9em;
  }

  .markdown-body :global(blockquote) {
    margin: 0.5em 0;
    padding: 0.2em 1em;
    color: var(--vscode-descriptionForeground);
    border-left: 3px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.5));
  }

  .markdown-body :global(hr) {
    border: none;
    border-top: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.35));
    margin: 1em 0;
  }

  .markdown-body :global(table) {
    border-collapse: collapse;
    margin: 0.5em 0;
  }

  .markdown-body :global(th),
  .markdown-body :global(td) {
    padding: 4px 10px;
    border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.35));
  }

  .markdown-body :global(th) {
    background: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.08));
    font-weight: 600;
  }

  .markdown-body :global(img) {
    max-width: 100%;
  }

  .family-heading { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

  .family {
    position: relative;
    background: var(--vscode-editor-background);
    padding: 10px 12px;
    min-width: 0;
    overflow: hidden;
  }

  .family-title {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    font-size: 0.95em;
  }

  .family-scroll {
    max-height: 112px;
    margin-top: 8px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  /* Scroll affordances: a fade at the top/bottom of the family list, shown only
     when there's more lineage to scroll in that direction. The bottom one holds
     a down-chevron so the cue reads unambiguously. Aligned to .family-scroll's
     insets; pointer-events:none so they never block clicks. */
  .fam-fade {
    position: absolute;
    left: 12px;
    right: 12px;
    height: 22px;
    pointer-events: none;
    opacity: 0;
    transition: opacity 0.12s ease;
  }

  .fam-fade.show {
    opacity: 1;
  }

  .fam-fade-top {
    top: 34px;
    background: linear-gradient(to bottom, var(--vscode-editor-background), transparent);
  }

  .fam-fade-bottom {
    bottom: 10px;
    background: linear-gradient(to top, var(--vscode-editor-background), transparent);
    display: flex;
    align-items: flex-end;
    justify-content: center;
  }

  .fam-fade-chevron {
    font-size: 0.9em;
    color: var(--vscode-descriptionForeground);
  }

  .fam-group {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .fam-label {
    font-size: 0.7em;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--vscode-descriptionForeground);
  }

  .fam-row {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    text-align: left;
    padding: 4px 6px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--vscode-textLink-foreground);
    cursor: pointer;
    font-size: 0.88em;
  }

  .fam-row:hover {
    background: var(--vscode-list-hoverBackground);
    text-decoration: underline;
  }

  .fam-row-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Open-alert count bubble on a family-tree row (neutral / red for actionable). */
  .alert-count {
    margin-left: auto;
    flex: none;
    min-width: 16px;
    height: 16px;
    padding: 0 5px;
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 8px;
    font-size: 0.72em;
    font-weight: 600;
    line-height: 1;
    color: var(--vscode-badge-foreground, #fff);
    background: var(--vscode-badge-background, #4d4d4d);
  }

  .alert-count.sev-alert {
    color: #fff;
    background: var(--vscode-editorError-foreground, #f14c4c);
  }

  .fam-empty {
    margin: 0;
    color: var(--vscode-descriptionForeground);
    font-style: italic;
    font-size: 0.88em;
  }

  /* Workstreams live in the attributes grid (where resource-version used to be),
     rendered as small clickable chips with the same warm-yellow pin glow. */
  .ws-cell {
    display: flex;
    flex-direction: column;
    gap: 2px;
    align-items: flex-start;
  }

  .ws-chip {
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    text-align: left;
    padding: 2px 6px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--vscode-textLink-foreground);
    cursor: pointer;
    font-size: 0.95em;
  }

  .new-workstream-input {
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
    padding: 4px 6px;
    border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
    border-radius: 4px;
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    font: inherit;
  }

  .ws-chip:hover {
    background: var(--vscode-list-hoverBackground);
    text-decoration: underline;
  }

  .ws-chip-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ws-chip.pinned {
    color: var(--vscode-charts-yellow, #d7ba7d);
    background: color-mix(in srgb, var(--vscode-charts-yellow, #d7ba7d) 12%, transparent);
    font-weight: 600;
  }

  .ws-chip.pinned:hover {
    background: color-mix(in srgb, var(--vscode-charts-yellow, #d7ba7d) 20%, transparent);
  }

  .pin-badge {
    color: var(--vscode-charts-yellow, #d7ba7d);
    font-size: 0.85em;
    flex: none;
  }

  .rv-label {
    font-size: 0.8em;
    color: var(--vscode-descriptionForeground);
    white-space: nowrap;
  }
</style>

<script lang="ts">
  import type { TopicPlacement } from '../../../../control-plane/src/topicPlacementContract';
  import type { MatchConfidence } from '../../../../control-plane/src/embeddingContract';
  import TopicLink from './TopicLink.svelte';
  import type { PlacementCardState } from './cardConfiguration';
  let { result, state, onOpenTopic, onOpenWorkstream }: {
    result: TopicPlacement | null; state?: PlacementCardState | null;
    onOpenTopic?: (id: string) => void; onOpenWorkstream?: (id: string) => void;
  } = $props();
  const selected = $derived(result?.state === 'ready' ? result.suggestions[0] : undefined);
</script>

{#snippet confidence(relation: string, value: MatchConfidence | null, relationship: 'current' | 'proposed' | null)}
  {@const current = relationship === 'current'}
  {@const level = current ? 'Current' : value ? value.level[0].toUpperCase() + value.level.slice(1) : 'Unavailable'}
  {@const reason = current ? `This ${relation.toLowerCase()} relationship is already authored. It is not an uncertain recommendation.`
    : value?.reason ?? `Separate ${relation} confidence is unavailable from this backend. Update the backend and refresh placement.`}
  <span class="placement-confidence" class:confidence-high={!current && value?.level === 'high'} role="note"
    title={reason} aria-label={`${relation} ${current ? 'relationship' : 'confidence'}: ${level}. ${reason}`}>
    <span class="confidence-level">{level}</span>
    {#if !current && (value?.level === 'high' || value?.level === 'low')}
      <span class="codicon codicon-arrow-{value.level === 'high' ? 'up' : 'down'}" aria-hidden="true"></span>
    {/if}
  </span>
{/snippet}

<div class="placement-content">
  {#if state?.loading}<p role="status">Suggesting placement…</p>{/if}
  {#if state?.error}<p role="alert">{state.error}</p>{/if}
  {#if state?.notice}<p role="status">{state.notice}</p>{/if}
  {#if result?.limited}<p role="note">Only the first 32,000 body characters were indexed.</p>{/if}
  {#if result?.state === 'disabled'}
    <p role="status">Search and Embeddings must be enabled in Settings &gt; Features.</p>
  {:else if result?.state === 'pending'}
    <p role="status">Placement suggestions are waiting for indexing.
      {#if state?.autoLoad && state.checksStopped}Automatic checks stopped. Refresh to check again.
      {:else if state?.autoLoad}Checking again automatically.
      {:else}Refresh when ready.{/if}
    </p>
  {:else if result?.state === 'ready'}
    {#if selected}
      <article>
        <div class="placement-relation">
          <span class="relation-label">Parent</span>
          {#if selected.parent && onOpenTopic}<TopicLink topic={selected.parent} onOpen={onOpenTopic} />
          {:else if selected.parent}<a href="working-memory://open/topic/{encodeURIComponent(selected.parent.id)}">{selected.parent.title}</a>
          {:else}<span>No parent recommended</span>{/if}
          {#if selected.parent}{@render confidence('Parent', selected.parentConfidence, selected.parentRelationship)}{/if}
        </div>
        <div class="placement-relation">
          <span class="relation-label">Workstream</span>
          {#if onOpenWorkstream}
          <button class="ws-chip" title={selected.workstream.title} onclick={() => onOpenWorkstream?.(selected!.workstream.id)}>
            <span class="codicon codicon-briefcase" aria-hidden="true"></span>
            <span class="ws-chip-title">{selected.workstream.title}</span>
          </button>
          {:else}<a href="working-memory://open/workstream/{encodeURIComponent(selected.workstream.id)}">{selected.workstream.title}</a>{/if}
          {@render confidence('Workstream', selected.workstreamConfidence, selected.workstreamRelationship)}
        </div>
      </article>
    {:else}<p>No new placement justified by authored evidence. No parent recommended. You can place the topic manually.</p>{/if}
  {/if}
</div>

<style>
  .placement-content { container-type: inline-size; }
  article { margin-top: 8px; display: grid; grid-template-columns: max-content minmax(0, 1fr) max-content; gap: 8px; }
  p { margin: 8px 0 0; font-size: .9em; }
  .placement-relation { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; align-items: center; gap: 8px; min-width: 0; }
  .relation-label { min-width: 104px; color: var(--desktop-chat-muted); font-size: .85em; }
  .placement-confidence { display: flex; align-items: center; justify-content: space-between; gap: 4px; font-size: .85em; }
  .confidence-high { font-weight: 700; }
  .ws-chip { display: flex; align-items: center; gap: 8px; min-width: 0; max-width: 100%; padding: 2px 8px; border: none; background: transparent; color: var(--vscode-textLink-foreground); cursor: pointer; font: inherit; }
  .ws-chip-title { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  @container (max-width: 420px) {
    article { grid-template-columns: minmax(0, 1fr); }
    .placement-relation { grid-template-columns: minmax(0, 1fr); }
  }
</style>

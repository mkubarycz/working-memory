<script lang="ts">
  import type { FlowItem } from '../../../shared/flows';
  import { normalizeScopeKind } from './scopeIdentity';
  let { items, selectedItemId = $bindable(''), itemOffset, busy, onPage, onRetry, onOpenTopic, onOpenDocument }: {
    items: FlowItem[]; selectedItemId: string; itemOffset: number; busy: boolean;
    onPage: (offset: number) => void; onRetry: (id: string) => void; onOpenTopic: (id: string) => void;
    onOpenDocument: (id: string) => void;
  } = $props();
  const selectedItem = $derived(items.find(item => item.id === selectedItemId));
</script>
<section class="stage-items">
  <div class="pagination">
    <button class="icon-button" title="Previous items" aria-label="Previous items" disabled={itemOffset === 0 || busy}
      onclick={() => onPage(Math.max(0, itemOffset - 50))}><span class="codicon codicon-chevron-left" aria-hidden="true"></span></button>
    <small>Items {items.length ? itemOffset + 1 : 0}–{itemOffset + items.length}</small>
    <button class="icon-button" title="Next items" aria-label="Next items" disabled={items.length < 50 || busy}
      onclick={() => onPage(itemOffset + 50)}><span class="codicon codicon-chevron-right" aria-hidden="true"></span></button>
  </div>
  {#each items as item (item.id)}
    {#if item.documentReference}
      {@const reference = item.documentReference}
      {@const isTopic = normalizeScopeKind(reference.kind) === 'topic'}
      <div class="item" class:selected={item.id === selectedItemId}>
        <a href={`working-memory://open/${isTopic ? 'topic' : 'document'}/${encodeURIComponent(reference.id)}`}
          onclick={event => { event.preventDefault(); (isTopic ? onOpenTopic : onOpenDocument)(reference.id); }}>
          {String(reference.title ?? item.payload.title ?? item.payload.sourceId ?? item.id).slice(0, 100)}
        </a>
        <button class="inspect" aria-label={`Inspect ${String(item.payload.title ?? item.id)}`}
          onclick={() => selectedItemId = item.id}>
          {#if item.state !== 'queued'}<strong>{item.state}</strong>{/if}
          <small>{item.deadLetterQueue ?? (item.version ? `v${item.version}` : 'Awaiting runner')}</small>
          {#if item.outputCount !== undefined}<small>{item.outputCount} outputs</small>{/if}
          <span class="codicon codicon-inspect" aria-hidden="true"></span>
        </button>
      </div>
    {:else}
      <button class="item" class:selected={item.id === selectedItemId} onclick={() => selectedItemId = item.id}>
        {#if item.state !== 'queued'}<strong>{item.state}</strong>{/if}
        {String(item.payload.title ?? item.payload.sourceId ?? item.id).slice(0, 100)}
        <small>{item.deadLetterQueue ?? (item.version ? `v${item.version}` : 'Awaiting runner')}</small>
        {#if item.outputCount !== undefined}<small>{item.outputCount} outputs</small>{/if}
      </button>
    {/if}
  {:else}<p>No items in this stage yet.</p>{/each}
  {#if selectedItem}
    <p>Run: <code>{selectedItem.runId}</code></p>
    <p>Image: <code>{selectedItem.image ?? 'Not dispatched'}</code></p>
    {#if selectedItem.deadLetterQueue === 'Duplicates'}
      <p>Duplicate ID retained for inspection only, not forwarded. No automatic bug report was requested.</p>
      {#if selectedItem.duplicateOf}<p>Original item: <code>{selectedItem.duplicateOf}</code></p>{/if}
    {/if}
    {#if selectedItem.error}<p class="error">{selectedItem.error}</p>{/if}
    {#if selectedItem.state === 'quarantined'}
      <p>Inspect side effects before retrying an uncertain outcome.</p>
      <button disabled={busy} onclick={() => onRetry(selectedItem.id)}>Retry this stage</button>
    {/if}
    {#if selectedItem.bugId}<button onclick={() => onOpenTopic(selectedItem.bugId!)}>Open bug report</button>{/if}
    <h4>Item</h4><pre>{JSON.stringify(selectedItem.payload, null, 2)}</pre>
    <h4>Runner logs</h4><pre>{selectedItem.logs || 'No runner output.'}</pre>
  {/if}
</section>
<style>
  .pagination { display: flex; gap: 4px; align-items: center; margin-bottom: 6px; }
  .item { display: flex; flex-wrap: wrap; gap: 5px; width: 100%; text-align: left; margin-bottom: 4px; font-size: 11px; background: var(--vscode-input-background); color: var(--vscode-foreground); }
  div.item { padding: 4px 8px; box-sizing: border-box; align-items: center; }
  .item a { flex: 1; overflow-wrap: anywhere; color: var(--vscode-textLink-foreground); text-decoration: underline; }
  .inspect { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; font-size: inherit; }
  .selected { outline: 1px solid var(--vscode-focusBorder); } .error { color: var(--vscode-errorForeground); }
  pre, code { white-space: pre-wrap; overflow-wrap: anywhere; } p, small { font-size: 11px; }
  small { color: var(--vscode-descriptionForeground); }
</style>

<script lang="ts">
  import { tick } from 'svelte';
  import type { AgentMessageVM, RecordAgentMessageDecision, SnoozeAgentMessage } from './types';
  import AgentMessageCard from './AgentMessageCard.svelte';
  let { agentMessages, onSetAgentMessageStatus, onRecordDecision, onSnooze, attachmentBaseUrl = '',
    onOpenMessage, revealMessageId, onMessageRevealed }: {
    agentMessages: AgentMessageVM[];
    onSetAgentMessageStatus: (id: string, status: AgentMessageVM['status']) => void;
    onRecordDecision?: RecordAgentMessageDecision;
    onSnooze?: SnoozeAgentMessage;
    attachmentBaseUrl?: string;
    onOpenMessage?: (message: AgentMessageVM) => void;
    revealMessageId?: string;
    onMessageRevealed?: (id: string) => void;
  } = $props();
  let slider = $state<HTMLDivElement>();
  let selectedMessageId = $state<string | null>(null);
  const selectedMessage = $derived(agentMessages.find((message) => message.id === selectedMessageId));
  $effect(() => {
    if (selectedMessageId && !selectedMessage) selectedMessageId = null;
  });
  $effect(() => {
    const id = revealMessageId;
    if (!id || onOpenMessage || !agentMessages.some(message => message.id === id)) return;
    selectedMessageId = id;
    let cancelled = false;
    void tick().then(() => {
      if (cancelled || !slider) return;
      const tile = [...slider.querySelectorAll<HTMLElement>('.agent-message-tile')]
        .find(element => element.dataset.messageId === id);
      if (tile) {
        revealTile(tile);
        tile.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'instant' });
        tile.querySelector<HTMLButtonElement>('.message-title')?.focus({ preventScroll: true });
        onMessageRevealed?.(id);
      }
    });
    return () => { cancelled = true; };
  });

  function revealTile(tile: HTMLElement): void {
    tile.parentElement?.scrollTo({ left: tile.offsetLeft });
  }

  async function toggleDetails(id: string, event: MouseEvent): Promise<void> {
    selectedMessageId = selectedMessageId === id ? null : id;
    const tile = event.currentTarget instanceof HTMLElement
      ? event.currentTarget.closest<HTMLElement>('.agent-message-tile') : null;
    await tick();
    if (tile && selectedMessageId === id) revealTile(tile);
  }
</script>

{#if agentMessages.length}
  <section class="agent-message-callouts" aria-label="Agent messages">
      <div class="agent-message-slider" role="region" aria-label="Agent message slider" bind:this={slider}>
        {#each agentMessages as message (message.id)}
          <div class="agent-message-tile" data-message-id={message.id} class:expanded={selectedMessageId === message.id}
            ontransitionend={(event) => {
              if (event.target === event.currentTarget && event.propertyName === 'flex-basis'
                && selectedMessageId === message.id) revealTile(event.currentTarget);
            }}>
            <AgentMessageCard {message} compact detailsExpanded={selectedMessageId === message.id}
              onOpenMessage={onOpenMessage ? () => onOpenMessage?.(message) : undefined}
              onShowDetails={(event) => { void toggleDetails(message.id, event); }}
              onSetStatus={onSetAgentMessageStatus} {onRecordDecision} {onSnooze} {attachmentBaseUrl} />
          </div>
        {/each}
      </div>
  </section>
{/if}

<style>
  .agent-message-callouts { min-width: 0; max-width: 100%; }
  .agent-message-slider { position: relative; display: flex; align-items: flex-start; gap: 10px; overflow-x: auto; scroll-snap-type: x proximity; scroll-behavior: smooth; padding: 4px 2px 10px; }
  .agent-message-tile { display: flex; flex: 0 0 240px; min-width: 0; max-width: 100%; scroll-snap-align: start; transition: flex-basis .2s ease-in-out; }
  .agent-message-tile.expanded { flex-basis: 100%; }
  @media (prefers-reduced-motion: reduce) {
    .agent-message-slider { scroll-behavior: auto; }
    .agent-message-tile { transition: none; }
  }
</style>

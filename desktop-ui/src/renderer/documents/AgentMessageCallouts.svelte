<script lang="ts">
  import { tick } from 'svelte';
  import { prefersReducedMotion } from 'svelte/motion';
  import emblaCarouselSvelte from 'embla-carousel-svelte';
  import type { EmblaCarouselType, EmblaOptionsType } from 'embla-carousel';
  import { WheelGesturesPlugin } from 'embla-carousel-wheel-gestures';
  import ClassNames from 'embla-carousel-class-names';
  import type { AgentMessageVM, RecordAgentMessageDecision, SnoozeAgentMessage } from './types';
  import AgentMessageCard from './AgentMessageCard.svelte';
  import { CARD_CONFIGURATION, type PlacementCardState, type CardView } from './cardConfiguration';

  let { agentMessages, onSetAgentMessageStatus, onRecordDecision, onSnooze, attachmentBaseUrl = '',
    onOpenMessage, revealMessageId, onMessageRevealed, placementState, onOpenTopic, onOpenWorkstream, view = 'topic' }: {
    agentMessages: AgentMessageVM[];
    onSetAgentMessageStatus: (id: string, status: AgentMessageVM['status']) => void;
    onRecordDecision?: RecordAgentMessageDecision; onSnooze?: SnoozeAgentMessage;
    attachmentBaseUrl?: string; onOpenMessage?: (message: AgentMessageVM) => void;
    revealMessageId?: string; onMessageRevealed?: (id: string) => void;
    placementState?: PlacementCardState | null;
    onOpenTopic?: (id: string) => void; onOpenWorkstream?: (id: string) => void; view?: CardView;
  } = $props();
  const activeMessages = $derived(agentMessages.filter(message => message.status !== 'resolved'
    && (CARD_CONFIGURATION[message.card?.type ?? 'standard'].visibleIn as readonly CardView[]).includes(view)));
  const slideKeys = $derived(activeMessages.map(message => message.id).join('\0'));
  let carousel = $state.raw<EmblaCarouselType>();
  let magnifiedMessageId = $state<string | null>(null);
  let selectedMessageId = $state<string | null>(null);
  let anchorMessageId: string | null = null;
  let moving = false;
  let resizePending = false;
  let pausedWidths: Animation[] = [];
  const selectedMessage = $derived(activeMessages.find(message => message.id === selectedMessageId));
  const options = $derived<EmblaOptionsType>({
    loop: false, align: 'start', containScroll: 'keepSnaps',
    duration: prefersReducedMotion.current ? 0 : 25,
    // Embla reinitialization during a width transition would interrupt an active gesture.
    watchResize: api => {
      if (moving || api.rootNode().classList.contains('is-dragging')) {
        resizePending = true;
        return false;
      }
      return true;
    },
    watchDrag: (_api, event) => !(event.target instanceof Element
      && event.target.closest('.message-details,.card-preview,.message-meta,input,select,textarea,summary,[contenteditable="true"],[role="menu"]')),
  });
  const plugins = [ClassNames({ inView: '' }), WheelGesturesPlugin()];
  function magnifySnapped(api: EmblaCarouselType): void {
    magnifiedMessageId = api.slideNodes().find(node => node.classList.contains('is-snapped'))?.dataset.messageId ?? null;
  }
  function pauseWidths(api: EmblaCarouselType): void {
    // Keep changing CSS widths from disturbing native drag and wheel transport.
    const animations = api.slideNodes().flatMap(node => node.getAnimations()).filter(animation => animation.playState === 'running');
    animations.forEach(animation => animation.pause());
    pausedWidths.push(...animations);
  }
  function resumeWidths(): void {
    pausedWidths.forEach(animation => { if (animation.playState === 'paused') animation.play(); });
    pausedWidths = [];
  }
  function settleAppearance(api: EmblaCarouselType, resetMoving = false): void {
    // Commit after native zero-duration scroll/select/settle ordering completes.
    queueMicrotask(() => {
      if (carousel !== api) return;
      if (resetMoving) moving = false;
      if (moving || api.rootNode().classList.contains('is-dragging')) return;
      if (resizePending) { resizePending = false; api.reInit(); }
      resumeWidths();
      magnifySnapped(api);
    });
  }
  function initialized(event: CustomEvent<EmblaCarouselType>): void {
    const api = event.detail;
    carousel = api;
    moving = false;
    resizePending = false;
    magnifySnapped(api);
    api.on('pointerDown', pauseWidths);
    api.on('pointerUp', () => { if (!moving) settleAppearance(api); });
    api.on('scroll', () => { moving = true; });
    api.on('settle', () => {
      settleAppearance(api, true);
    });
    api.on('reInit', () => { moving = false; resizePending = false; resumeWidths(); magnifySnapped(api); });
    api.on('select', () => {
      const snaps = api.scrollSnapList();
      // Duplicate end snaps and reduced-motion jumps may not emit settle.
      if (prefersReducedMotion.current || (!moving && snaps[api.selectedScrollSnap()] === snaps[api.previousScrollSnap()])) {
        settleAppearance(api, prefersReducedMotion.current);
      }
    });
    api.on('destroy', () => { pausedWidths = []; if (carousel === api) carousel = undefined; });
  }
  $effect(() => {
    if (selectedMessageId && !selectedMessage) selectedMessageId = null;
  });
  $effect(() => {
    const id = selectedMessageId;
    const api = carousel;
    void slideKeys;
    if (!api) return;
    let cancelled = false;
    void tick().then(async () => {
      if (cancelled || carousel !== api) return;
      const target = id ?? anchorMessageId;
      const align = () => {
        api.reInit();
        const index = api.slideNodes().findIndex(node => node.dataset.messageId === target);
        if (index >= 0) api.scrollTo(index, true);
        magnifySnapped(api);
      };
      align();
      // Embla observes widths during transition; ensure the final full-width snap is aligned.
      const animations = api.slideNodes().flatMap(node => node.getAnimations());
      await Promise.all(animations.map(animation => animation.finished.catch((error: unknown) => {
        if (!(error instanceof DOMException) || error.name !== 'AbortError') throw error;
      })));
      if (cancelled || carousel !== api) return;
      align();
      if (anchorMessageId === target) anchorMessageId = null;
    });
    return () => { cancelled = true; };
  });
  $effect(() => {
    const id = revealMessageId;
    const api = carousel;
    if (!id || !api || onOpenMessage || !activeMessages.some(message => message.id === id)) return;
    selectedMessageId = id;
    let cancelled = false;
    void tick().then(() => {
      if (cancelled || carousel !== api) return;
      api.slideNodes().find(node => node.dataset.messageId === id)
        ?.querySelector<HTMLButtonElement>('.message-title')?.focus({ preventScroll: true });
      onMessageRevealed?.(id);
    });
    return () => { cancelled = true; };
  });
  function toggleDetails(id: string): void {
    anchorMessageId = id;
    selectedMessageId = selectedMessageId === id ? null : id;
  }
  function keyboard(event: KeyboardEvent): void {
    const api = carousel;
    if (!api || event.target !== api.rootNode()) return;
    const jump = prefersReducedMotion.current;
    if (event.key === 'ArrowLeft') api.scrollPrev(jump);
    else if (event.key === 'ArrowRight') api.scrollNext(jump);
    else if (event.key === 'Home') api.scrollTo(0, jump);
    else if (event.key === 'End') api.scrollTo(api.scrollSnapList().length - 1, jump);
    else return;
    event.preventDefault();
  }
</script>

{#if activeMessages.length}
  <section class="agent-message-callouts" aria-label="Agent messages">
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (the focusable carousel viewport provides arrow-key navigation) -->
    <div class="agent-message-viewport" role="region" aria-roledescription="carousel" aria-label="Agent message carousel" aria-busy={!carousel}
      tabindex="0" onkeydown={keyboard} use:emblaCarouselSvelte={{ options, plugins }} onemblaInit={initialized}>
      <div class="agent-message-slider">
        {#each activeMessages as message (message.id)}
          <div class="agent-message-tile" data-message-id={message.id} class:magnified={magnifiedMessageId === message.id}
            class:expanded={selectedMessageId === message.id}>
            <AgentMessageCard {message} compact detailsExpanded={selectedMessageId === message.id}
              placementState={message.card?.type === 'placement' ? placementState : undefined}
              {onOpenTopic} {onOpenWorkstream} onOpenMessage={onOpenMessage ? () => onOpenMessage?.(message) : undefined}
              onShowDetails={() => toggleDetails(message.id)} onSetStatus={onSetAgentMessageStatus}
              {onRecordDecision} {onSnooze} {attachmentBaseUrl} />
          </div>
        {/each}
      </div>
    </div>
  </section>
{/if}

<style>
  .agent-message-callouts { min-width: 0; max-width: 100%; padding: 4px 2px 10px; }
  .agent-message-viewport { overflow: hidden; min-width: 0; }
  .agent-message-viewport:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: -2px; }
  .agent-message-slider { display: flex; align-items: stretch; gap: 10px; touch-action: pan-y pinch-zoom; }
  .agent-message-slider:has(.expanded) { align-items: flex-start; }
  .agent-message-tile { display: flex; flex: 0 0 240px; min-width: 0; max-width: 100%; transition: flex-basis .2s ease-in-out; }
  .agent-message-slider:not(:has(.expanded)) .agent-message-tile.magnified { flex-basis: 420px; }
  .agent-message-tile.expanded { flex-basis: 100%; align-self: stretch; }
  @media (prefers-reduced-motion: reduce) { .agent-message-tile { transition: none; } }
</style>

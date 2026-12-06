<script lang="ts">
  import { tick, untrack } from 'svelte';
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
  let selectedMessageId = $state<string | null>(null);
  let anchorMessageId: string | null = null;
  let alignment = $state<'start' | 'end'>('start');
  let navigationClosing = false;
  let navigationAbort: AbortController | undefined;
  let actionResizeCount = $state(0);
  const actionsBusy = $derived(actionResizeCount > 0);
  type MouseIntent = { x: number; y: number; lastX: number; lastY: number; held: boolean; started: boolean; handedOff: boolean; moved: boolean; cancelled: boolean; key: string };
  let mouseIntent: MouseIntent | undefined;
  let controlPress: { x: number; y: number } | undefined;
  let suppressDragClick = false;
  const pendingNavigation: { key: string; kind: 'key' | 'wheel' | 'drag'; drag?: MouseIntent }[] = [];
  let scaleNodes: HTMLElement[] = [];
  const selectedMessage = $derived(activeMessages.find(message => message.id === selectedMessageId));
  const options = $derived<EmblaOptionsType>({
    loop: false, align: alignment, containScroll: 'keepSnaps', skipSnaps: true,
    duration: prefersReducedMotion.current ? 0 : 25,
    watchDrag: (_api, event) => nativeDragTarget(event.target)
      && !((selectedMessageId || navigationClosing) && event instanceof MouseEvent && event.isTrusted && collapseDragTarget(event.target)),
  });
  const plugins = [ClassNames({ inView: '' }), WheelGesturesPlugin()];
  function scaleCards(api: EmblaCarouselType): void {
    if (carousel !== api) return;
    const progress = api.scrollProgress();
    const snaps = api.scrollSnapList();
    const interval = snaps.find(snap => snap > 0) ?? 1;
    scaleNodes.forEach((card, index) => {
      const snap = snaps.length === 1 ? snaps[0] : snaps[index];
      if (snap === undefined) throw new Error('Agent message slide has no native scroll snap.');
      const expanded = api.slideNodes()[index].dataset.messageId === selectedMessageId;
      const scale = prefersReducedMotion.current || expanded ? 1
        : 1 - .06 * Math.min(1, Math.abs(snap - progress) / interval);
      card.style.transform = `scale(${scale})`;
    });
  }
  function refreshScale(api: EmblaCarouselType): void {
    scaleNodes = api.slideNodes().map(slide => {
      const card = slide.querySelector<HTMLElement>('.agent-message');
      if (!card) throw new Error('Agent message carousel slide is missing its card.');
      return card;
    });
    scaleCards(api);
  }
  function initialized(event: CustomEvent<EmblaCarouselType>): void {
    const api = event.detail;
    carousel = api;
    refreshScale(api);
    api.on('scroll', scaleCards).on('reInit', refreshScale).on('slideFocus', scaleCards);
    api.on('pointerUp', () => {
      const drag = mouseIntent;
      if (!drag?.handedOff) return;
      mouseIntent = undefined;
      if (!drag.moved) navigate(api, drag.key);
    });
    api.on('destroy', () => {
      navigationAbort?.abort();
      navigationAbort = undefined;
      navigationClosing = false;
      controlPress = undefined;
      if (mouseIntent) { mouseIntent.cancelled = true; mouseIntent.held = false; }
      mouseIntent = undefined;
      pendingNavigation.length = 0;
      scaleNodes.forEach(card => card.style.removeProperty('transform'));
      scaleNodes = [];
      if (carousel === api) carousel = undefined;
    });
  }
  $effect(() => {
    if (selectedMessageId && !selectedMessage) selectedMessageId = null;
  });
  $effect(() => {
    const id = selectedMessageId;
    const api = carousel;
    void slideKeys;
    if (!api) return;
    if (navigationClosing && !id) return;
    const releaseActions = id || anchorMessageId ? holdActions() : () => {};
    let cancelled = false;
    void tick().then(async () => {
      try {
        if (cancelled || carousel !== api) return;
        const target = id ?? anchorMessageId;
        const align = (reset = false) => {
          if (reset) alignment = 'start';
          api.reInit(reset ? { align: 'start' } : undefined);
          const index = api.slideNodes().findIndex(node => node.dataset.messageId === target);
          if (index >= 0) api.scrollTo(index, true);
          scaleCards(api);
        };
        align();
        const animations = api.slideNodes().flatMap(node => node.getAnimations());
        await Promise.all(animations.map(animation => animation.finished.catch((error: unknown) => {
          if (!(error instanceof DOMException) || error.name !== 'AbortError') throw error;
        })));
        if (cancelled || carousel !== api) return;
        align(!!id && !navigationClosing);
        if (anchorMessageId === target) anchorMessageId = null;
      } finally { releaseActions(); }
    });
    return () => { cancelled = true; releaseActions(); };
  });
  $effect(() => {
    const id = revealMessageId;
    const api = carousel;
    if (!id || !api || onOpenMessage || !activeMessages.some(message => message.id === id)) return;
    cancelNavigation();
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
    cancelNavigation();
    anchorMessageId = id;
    selectedMessageId = selectedMessageId === id ? null : id;
  }
  function holdActions(): () => void {
    untrack(() => { actionResizeCount += 1; });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      untrack(() => { actionResizeCount -= 1; });
    };
  }
  function navigate(api: EmblaCarouselType, key: string): void {
    const jump = prefersReducedMotion.current;
    if (key === 'ArrowLeft') api.scrollPrev(jump);
    else if (key === 'ArrowRight') api.scrollNext(jump);
    else if (key === 'Home') api.scrollTo(0, jump);
    else if (key === 'End') api.scrollTo(api.scrollSnapList().length - 1, jump);
  }
  async function shrinkThenNavigate(api: EmblaCarouselType, key: string, kind: 'key' | 'wheel' | 'drag' = 'key', drag?: MouseIntent): Promise<void> {
    const previous = pendingNavigation.at(-1);
    if (kind !== 'wheel' || previous?.kind !== 'wheel' || previous.key !== key) pendingNavigation.push({ key, kind, drag });
    if (navigationClosing) return;
    const slide = api.slideNodes().find(node => node.dataset.messageId === selectedMessageId);
    if (!slide) { pendingNavigation.length = 0; return; }
    navigationClosing = true;
    const controller = new AbortController();
    navigationAbort = controller;
    const releaseActions = holdActions();
    try {
      await tick();
      await Promise.all(slide.getAnimations().map(animation => animation.finished.catch((error: unknown) => {
        if (!(error instanceof DOMException) || error.name !== 'AbortError') throw error;
      })));
      if (controller.signal.aborted || navigationAbort !== controller) return;
      if (carousel !== api || !api.containerNode().contains(slide)) { cancelNavigation(); return; }
      const root = api.rootNode();
      const compactReady = () => Math.abs(slide.getBoundingClientRect().width - Math.min(240, root.clientWidth)) < .5;
      const ready = new Promise<boolean>(resolve => {
        if (compactReady()) { resolve(true); return; }
        const finish = (measured: boolean) => {
          api.off('resize', resized).off('slidesChanged', resized).off('destroy', destroyed);
          controller.signal.removeEventListener('abort', destroyed);
          resolve(measured);
        };
        const resized = () => {
          if (!api.slideNodes().includes(slide)) finish(false);
          else if (compactReady()) finish(true);
        };
        const destroyed = () => finish(false);
        api.on('resize', resized).on('slidesChanged', resized).on('destroy', destroyed);
        controller.signal.addEventListener('abort', destroyed, { once: true });
      });
      root.classList.add('shrinking-details');
      const requestedAlignment = key === 'ArrowRight' || key === 'End' ? 'start' : 'end';
      if (alignment !== requestedAlignment) { alignment = requestedAlignment; await tick(); }
      else api.reInit();
      selectedMessageId = null;
      await tick();
      const animations = api.slideNodes().flatMap(node => node.getAnimations());
      const [measured] = await Promise.all([ready, Promise.all(animations.map(animation => animation.finished.catch((error: unknown) => {
        if (!(error instanceof DOMException) || error.name !== 'AbortError') throw error;
      })))]);
      if (controller.signal.aborted || navigationAbort !== controller) return;
      navigationAbort = undefined;
      navigationClosing = false;
      root.classList.remove('shrinking-details');
      if (!measured || carousel !== api) { pendingNavigation.length = 0; cancelMouse(); return; }
      scaleCards(api);
      for (const queued of pendingNavigation.splice(0)) {
        if (queued.drag?.cancelled) continue;
        if (queued.drag?.held && api.scrollSnapList().at(-1) !== api.scrollSnapList()[0]) {
          queued.drag.handedOff = true;
          api.containerNode().dispatchEvent(new MouseEvent('mousedown', {
            bubbles: true, cancelable: true, view: window, button: 0, buttons: 1,
            clientX: queued.drag.lastX, clientY: queued.drag.lastY,
          }));
        } else {
          navigate(api, queued.drag?.key ?? queued.key);
          if (queued.drag === mouseIntent) mouseIntent = undefined;
        }
      }
    } finally {
      releaseActions();
    }
  }
  function nativeDragTarget(target: EventTarget | null): boolean {
    return !(target instanceof Element && target.closest('.message-details,.card-preview,.message-meta,input,select,textarea,summary,[contenteditable="true"],[role="menu"]'));
  }
  function collapseDragTarget(target: EventTarget | null): boolean {
    return nativeDragTarget(target) && !(target instanceof Element && target.closest('button:not(.message-title),a'));
  }
  function pointerPressed(event: PointerEvent): void {
    if (!event.isTrusted || !event.isPrimary || event.button !== 0) return;
    // Disabled controls can suppress mousedown but still emit pointerdown.
    suppressDragClick = actionsBusy && !(event.target instanceof Element && event.target.closest('.message-title'));
  }
  function mousePressed(event: MouseEvent): void {
    if (!event.isTrusted) return;
    cancelMouse();
    if (event.button !== 0) return;
    if (nativeDragTarget(event.target) && !collapseDragTarget(event.target)) {
      controlPress = { x: event.clientX, y: event.clientY };
      return;
    }
    if (!selectedMessageId && !navigationClosing || !collapseDragTarget(event.target)) return;
    mouseIntent = { x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, held: true, started: false, handedOff: false, moved: false, cancelled: false, key: '' };
  }
  function mouseMoved(event: MouseEvent): void {
    if (controlPress && event.isTrusted) {
      if (!(event.buttons & 1)) controlPress = undefined;
      else if (Math.abs(event.clientX - controlPress.x) > 10 || Math.abs(event.clientY - controlPress.y) > 10) suppressDragClick = true;
    }
    const drag = mouseIntent, api = carousel;
    if (!drag || !api || !drag.held) return;
    if (!(event.buttons & 1)) { cancelMouse(); return; }
    if (drag.handedOff) { drag.moved = true; return; }
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    const x = event.clientX - drag.x, y = event.clientY - drag.y;
    if (Math.abs(x) <= 10 || Math.abs(x) <= Math.abs(y)) {
      if (drag.started) drag.key = '';
      return;
    }
    drag.key = x < 0 ? 'ArrowRight' : 'ArrowLeft';
    suppressDragClick = true;
    event.preventDefault();
    if (!drag.started) {
      drag.started = true;
      void shrinkThenNavigate(api, drag.key, 'drag', drag);
    }
  }
  function mouseReleased(event: MouseEvent): void {
    if (event.isTrusted && event.button === 0) controlPress = undefined;
    if (!mouseIntent) return;
    mouseIntent.held = false;
    if (!mouseIntent.started) mouseIntent = undefined;
  }
  function cancelMouse(): void {
    controlPress = undefined;
    const drag = mouseIntent;
    if (!drag) return;
    mouseIntent = undefined;
    drag.cancelled = true;
    drag.held = false;
    if (drag.handedOff) carousel?.reInit();
  }
  function cancelNavigation(): void {
    navigationAbort?.abort();
    navigationAbort = undefined;
    navigationClosing = false;
    pendingNavigation.length = 0;
    carousel?.rootNode().classList.remove('shrinking-details');
    cancelMouse();
  }
  function draggedClick(event: MouseEvent): void {
    if (!suppressDragClick || !event.detail) return;
    event.preventDefault();
    // Let Embla's same-root capture listener clear its own click guard.
    event.stopPropagation();
    suppressDragClick = false;
  }
  function wheel(event: WheelEvent): void {
    const api = carousel;
    if (!api || event.ctrlKey || Math.abs(event.deltaX) <= Math.abs(event.deltaY)
      || !selectedMessageId && !navigationClosing) return;
    const key = event.deltaX > 0 ? 'ArrowRight' : 'ArrowLeft';
    event.preventDefault();
    event.stopImmediatePropagation();
    void shrinkThenNavigate(api, key, 'wheel');
  }
  function keyboard(event: KeyboardEvent): void {
    const api = carousel;
    if (!api || event.target !== api.rootNode()) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    if (navigationClosing || selectedMessageId) void shrinkThenNavigate(api, event.key);
    else navigate(api, event.key);
  }
</script>

<svelte:document onmousemove={mouseMoved} onmouseup={mouseReleased}
  onpointercancel={cancelMouse} onkeydown={event => { if (event.key === 'Escape') cancelMouse(); }} />
<svelte:window onblur={cancelMouse} />

{#if activeMessages.length}
  <section class="agent-message-callouts" aria-label="Agent messages">
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (the focusable carousel viewport provides arrow-key navigation) -->
    <div class="agent-message-viewport" role="region" aria-roledescription="carousel" aria-label="Agent message carousel" aria-busy={!carousel}
      tabindex="0" onkeydown={keyboard} onwheelcapture={wheel} onpointerdowncapture={pointerPressed} onmousedowncapture={mousePressed} onclickcapture={draggedClick}
      use:emblaCarouselSvelte={{ options, plugins }} onemblaInit={initialized}>
      <div class="agent-message-slider">
        {#each activeMessages as message (message.id)}
          <div class="agent-message-tile" data-message-id={message.id} class:expanded={selectedMessageId === message.id}>
            <AgentMessageCard {message} compact detailsExpanded={selectedMessageId === message.id} {actionsBusy}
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
  .agent-message-tile.expanded { flex-basis: 100%; align-self: stretch; }
  .agent-message-tile > :global(.agent-message) { transform-origin: left top; }
  @media (prefers-reduced-motion: reduce) { .agent-message-tile { transition: none; } }
</style>

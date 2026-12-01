<script lang="ts">
  import { onMount } from 'svelte';
  import type { ActiveContextMenuItem, RowContextMenu } from './activeContextMenu';
  import { planTopicTransfer, type TopicDragSource, type TopicTransferRequest } from './topicTransfer';

  let { menu, light = false, onSelect, onTransfer, onNewWorkstream, onClose }: {
    menu: RowContextMenu;
    light?: boolean;
    onSelect: (item: ActiveContextMenuItem) => void;
    onTransfer?: (request: TopicTransferRequest) => void;
    onNewWorkstream?: (source: TopicDragSource, move: boolean) => void;
    onClose: () => void;
  } = $props();
  let element: HTMLDivElement;
  let x = $state(0);
  let y = $state(0);
  let submenuToLeft = $state(false);

  onMount(() => {
    const rect = element.getBoundingClientRect();
    const submenus = [...element.querySelectorAll<HTMLElement>('.active-context-submenu')];
    const width = Math.max(0, ...submenus.map(item => item.getBoundingClientRect().width));
    const height = Math.max(rect.height, ...submenus.map(item =>
      item.parentElement!.offsetTop + item.getBoundingClientRect().height));
    x = Math.max(4, Math.min(menu.x, window.innerWidth - rect.width - 4));
    y = Math.max(4, Math.min(menu.y, window.innerHeight - height - 4));
    submenuToLeft = x + rect.width + width + 8 > window.innerWidth;
    element.querySelector<HTMLButtonElement>(':scope > div > button:not(:disabled)')?.focus();
  });

  function openSubmenu(button: HTMLElement): void {
    button.focus();
    button.parentElement?.querySelector<HTMLButtonElement>('.active-context-submenu button:not(:disabled)')?.focus();
  }

  function select(item: ActiveContextMenuItem, target?: string): void {
    if (!item.enabled) return;
    if (item.kind === 'move' || item.kind === 'copy') {
      const source = { id: item.topic, sourceWorkstream: menu.workstream };
      if (target) {
        const request = planTopicTransfer(source, target, item.kind === 'move');
        if (!request || !onTransfer) return;
        onClose();
        onTransfer(request);
      } else {
        if (!onNewWorkstream) return;
        onClose();
        onNewWorkstream(source, item.kind === 'move');
      }
    } else {
      onSelect(item);
      onClose();
    }
  }

  function navigate(event: KeyboardEvent): void {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const submenu = target.closest<HTMLElement>('.active-context-submenu');
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    } else if (event.key === 'ArrowRight' && target.getAttribute('aria-haspopup') === 'menu') {
      event.preventDefault();
      openSubmenu(target);
    } else if (event.key === 'ArrowLeft' && submenu) {
      event.preventDefault();
      submenu.parentElement?.querySelector<HTMLButtonElement>(':scope > button')?.focus();
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const buttons = [...(submenu ?? element).querySelectorAll<HTMLButtonElement>(
        submenu ? 'button:not(:disabled)' : ':scope > div > button:not(:disabled)',
      )];
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }
    event.stopPropagation();
  }
</script>

<svelte:window
  onclick={event => { if (event.target instanceof Node && !element.contains(event.target)) onClose(); }}
  onkeydown={event => { if (event.key === 'Escape') onClose(); }}
/>
<div bind:this={element} class="active-context-menu" class:backlog-context-menu={light}
  role="menu" aria-label="Row actions" tabindex="-1" style="left: {x}px; top: {y}px;"
  onclick={event => event.stopPropagation()} onkeydown={navigate}>
  {#each menu.items as item}
    {@const transfer = item.kind === 'move' || item.kind === 'copy'}
    <div class="active-context-menu-entry">
      <button role="menuitem" aria-haspopup={transfer ? 'menu' : undefined} disabled={!item.enabled}
        onclick={event => transfer ? openSubmenu(event.currentTarget) : select(item)}>
        <span aria-hidden="true" class="codicon codicon-{item.icon}"></span>
        <span>{item.title}</span>
        {#if transfer}<span aria-hidden="true" class="codicon codicon-chevron-right active-context-submenu-arrow"></span>{/if}
      </button>
      {#if (item.kind === 'move' || item.kind === 'copy') && item.enabled}
        <div class="active-context-submenu" class:submenu-left={submenuToLeft}
          role="menu" aria-label="{item.kind === 'move' ? 'Move' : 'Copy'} topic tree to workstream" tabindex="-1">
          <button role="menuitem" disabled={!onNewWorkstream} onclick={() => select(item)}>
            <span aria-hidden="true" class="codicon codicon-add"></span><span>New Workstream...</span>
          </button>
          {#each item.targets as target (target.id)}
            <button role="menuitem" disabled={!onTransfer} onclick={() => select(item, target.id)}>
              <span aria-hidden="true" class="codicon codicon-briefcase"></span><span>{target.title}</span>
            </button>
          {/each}
        </div>
      {/if}
    </div>
  {/each}
</div>

<style>
  .backlog-context-menu {
    --desktop-active-fg: #292629;
    --desktop-active-hover: #f1e8ed;
    --desktop-active-raised: #ffffff;
    --tree-menu-border: #d1c9cf;
    --tree-menu-hover-fg: var(--desktop-active-fg);
    color: var(--desktop-active-fg);
    padding: 6px;
    border-radius: 6px;
    box-shadow: 0 8px 24px rgba(41, 38, 41, .15);
  }
</style>

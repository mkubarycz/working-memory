<script lang="ts">
  import type { Snippet } from 'svelte';
  import DisclosureMenu from '../DisclosureMenu.svelte';
  import type { CardTypeConfiguration } from './cardConfiguration';
  let { configuration, onAccept, acceptDisabledReason = '', onClose, menu, actionsBusy = false }: {
    configuration: CardTypeConfiguration;
    onAccept?: () => void; acceptDisabledReason?: string; onClose?: () => void; menu?: Snippet; actionsBusy?: boolean;
  } = $props();
  let controls = $state<HTMLDivElement>();
  const busyReason = 'Actions are unavailable while this card resizes.';
  $effect(() => {
    if (!controls) return;
    for (const details of controls.querySelectorAll('details')) {
      details.inert = actionsBusy;
      if (actionsBusy) details.open = false;
    }
    if (actionsBusy) for (const panel of controls.querySelectorAll<HTMLElement>('[popover]')) {
      if (panel.matches(':popover-open')) panel.hidePopover();
    }
  });
  function blockBusyAction(event: MouseEvent): void {
    if (!actionsBusy) return;
    event.preventDefault();
    event.stopPropagation();
  }
</script>
<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events (the toolbar captures unavailable control activation; its controls provide keyboard interaction) -->
<div class="header-controls" data-toolbar-limit={configuration.toolbarLimit} aria-busy={actionsBusy}
  bind:this={controls} onclickcapture={blockBusyAction}>
  {#if configuration.primary === 'accept'}
    <button class="primary-action" title={actionsBusy ? busyReason : acceptDisabledReason || 'Accept this captured placement'}
      aria-label="Accept" disabled={actionsBusy || !!acceptDisabledReason || !onAccept} onclick={onAccept}>
      <span class="codicon codicon-check" aria-hidden="true"></span>
    </button>
  {/if}
  {#if onClose}
    <button title={actionsBusy ? busyReason : 'Close card'} aria-label="Close card" disabled={actionsBusy} onclick={onClose}>
      <span class="codicon codicon-close" aria-hidden="true"></span>
    </button>
  {/if}
  {#if menu}
    <DisclosureMenu label="More card actions" icon="ellipsis" disabled={actionsBusy}
      title={actionsBusy ? busyReason : 'More card actions'}>{@render menu()}</DisclosureMenu>
  {/if}
</div>
<style>
  .header-controls { position: relative; z-index: 2; display: flex; align-items: flex-start; justify-content: flex-end; justify-self: end; gap: 6px; min-width: 0; }
  button, .header-controls :global(summary) { box-sizing: border-box; display: inline-flex; flex: 0 0 30px; align-items: center; justify-content: center; width: 30px; min-width: 30px; height: 30px; padding: 0; border: 1px solid var(--vscode-widget-border); border-radius: 3px; background: transparent; }
  button:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
  button:disabled { opacity: .48; cursor: default; }
  .primary-action { color: var(--desktop-accent-strong, #bd1f66); border-color: var(--desktop-accent-strong, #bd1f66); }
</style>

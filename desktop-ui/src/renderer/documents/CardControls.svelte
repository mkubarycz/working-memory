<script lang="ts">
  import type { Snippet } from 'svelte';
  import DisclosureMenu from '../DisclosureMenu.svelte';
  import type { CardTypeConfiguration } from './cardConfiguration';
  let { configuration, onAccept, acceptDisabledReason = '', onClose, menu }: {
    configuration: CardTypeConfiguration;
    onAccept?: () => void; acceptDisabledReason?: string; onClose?: () => void; menu?: Snippet;
  } = $props();
</script>
<div class="header-controls" data-toolbar-limit={configuration.toolbarLimit}>
  {#if configuration.primary === 'accept'}
    <button class="primary-action" title={acceptDisabledReason || 'Accept this captured placement'}
      aria-label="Accept" disabled={!!acceptDisabledReason || !onAccept} onclick={onAccept}>
      <span class="codicon codicon-check" aria-hidden="true"></span>
    </button>
  {/if}
  {#if onClose}
    <button title="Close card" aria-label="Close card" onclick={onClose}>
      <span class="codicon codicon-close" aria-hidden="true"></span>
    </button>
  {/if}
  {#if menu}
    <DisclosureMenu label="More card actions" icon="ellipsis">{@render menu()}</DisclosureMenu>
  {/if}
</div>
<style>
  .header-controls { position: relative; z-index: 2; display: flex; align-items: flex-start; justify-content: flex-end; justify-self: end; gap: 6px; min-width: 0; }
  button, .header-controls :global(summary) { box-sizing: border-box; display: inline-flex; flex: 0 0 30px; align-items: center; justify-content: center; width: 30px; min-width: 30px; height: 30px; padding: 0; border: 1px solid var(--vscode-widget-border); border-radius: 3px; background: transparent; }
  button:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
  .primary-action { color: var(--desktop-accent-strong, #bd1f66); border-color: var(--desktop-accent-strong, #bd1f66); }
</style>

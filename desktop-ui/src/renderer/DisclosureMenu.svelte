<script lang="ts">
  import type { Snippet } from 'svelte';
  import { tick } from 'svelte';
  let { label, icon = 'chevron-down', caption, children, disabled = false, title = label }: {
    label: string; icon?: string; caption?: Snippet; children: Snippet; disabled?: boolean; title?: string;
  } = $props();
  let menu = $state<HTMLDetailsElement>();
  let panel = $state<HTMLDivElement>();
  let left = $state(0);
  let top = $state(0);
  async function show(): Promise<void> {
    await tick();
    if (!menu?.open || !panel) return;
    if (!panel.matches(':popover-open')) panel.showPopover();
    const anchor = menu.querySelector('summary')!.getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    left = Math.max(8, Math.min(anchor.right - bounds.width, innerWidth - bounds.width - 8));
    top = Math.max(8, Math.min(anchor.bottom, innerHeight - bounds.height - 8));
  }
  function close(focus = true): void {
    if (!menu?.open) return;
    menu.open = false;
    if (panel?.matches(':popover-open')) panel.hidePopover();
    if (focus) menu.querySelector<HTMLElement>('summary')?.focus();
  }
  async function keyboard(event: KeyboardEvent): Promise<void> {
    if (event.key === 'Escape' && menu?.open) {
      event.preventDefault(); event.stopPropagation(); close();
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      const target = event.target;
      if (target instanceof HTMLElement
        && (target.isContentEditable || target.matches('input, textarea, select'))) return;
      event.preventDefault();
      event.stopPropagation();
      if (!menu || disabled) return;
      menu.open = true;
      await show();
      const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')];
      const index = items.indexOf(document.activeElement as HTMLElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : index < 0 ? event.key === 'ArrowUp' ? items.length - 1 : 0
        : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
      items[next]?.focus();
    }
  }
</script>
<svelte:document onpointerdown={event => {
  if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) close(false);
}} />
<details class="disclosure-menu" bind:this={menu}
  ontoggle={() => { if (menu?.open) void show(); else if (panel?.matches(':popover-open')) panel.hidePopover(); }}
  onfocusout={() => requestAnimationFrame(() => { if (menu && !menu.contains(document.activeElement)) close(false); })}>
  <summary aria-label={label} aria-haspopup="menu" aria-disabled={disabled} {title} onkeydown={keyboard}
    onclick={event => { if (disabled) event.preventDefault(); }}>
    {@render caption?.()}<span class="codicon codicon-{icon}" aria-hidden="true"></span>
  </summary>
  <div class="menu-items" popover="manual" bind:this={panel} style:left="{left}px" style:top="{top}px"
    role="menu" tabindex="-1" aria-label={label} onkeydown={keyboard} onclick={event => {
    if (event.target instanceof Element && event.target.closest('button[role="menuitem"],a[role="menuitem"]')) close();
  }}>
    {@render children()}
  </div>
</details>
<style>
  .disclosure-menu { position: relative; min-width: 0; z-index: 3; }
  summary { display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 30px; cursor: pointer; list-style: none; }
  summary::-webkit-details-marker { display: none; }
  summary[aria-disabled=true] { opacity: .48; cursor: default; }
  summary:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
  .menu-items { position: fixed; inset: auto; margin: 0; display: none; gap: 4px; min-width: 210px; max-width: min(460px, 85vw); padding: 6px; border: 1px solid var(--vscode-widget-border); border-radius: 4px; background: var(--vscode-editor-background); box-shadow: 0 4px 12px #0003; color: var(--vscode-foreground); }
  .menu-items:popover-open { display: grid; }
  .menu-items :global([role=menuitem]) { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 30px; padding: 4px 8px; text-align: left; font: inherit; color: inherit; background: transparent; border: 0; text-decoration: none; white-space: normal; }
  .menu-items :global([role=menuitem]:hover) { background: var(--vscode-list-hoverBackground); }
</style>

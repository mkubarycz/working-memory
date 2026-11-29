<script lang="ts">
  let { concurrency = $bindable(1), minIntervalMs = $bindable(0), disabled = false, showInterval = true, onChange }: {
    concurrency: number; minIntervalMs: number; disabled?: boolean; showInterval?: boolean; onChange?: () => void;
  } = $props();
</script>
<div class="queue-settings">
  <label>Concurrency<input aria-label="Queue concurrency" type="number" min="1" max="16" {disabled}
    bind:value={concurrency} oninput={() => queueMicrotask(() => onChange?.())} /></label>
  {#if showInterval}
    <label>Start interval (ms)<input aria-label="Queue start interval" type="number" min="0" max="3600000" {disabled}
      bind:value={minIntervalMs} oninput={() => queueMicrotask(() => onChange?.())} /></label>
  {/if}
</div>
<style>
  .queue-settings { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  label { display: grid; gap: 3px; font-size: 11px; color: var(--vscode-descriptionForeground); }
  input { min-width: 0; width: 100%; box-sizing: border-box; }
</style>

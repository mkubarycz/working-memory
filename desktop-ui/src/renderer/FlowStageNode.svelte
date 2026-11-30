<script lang="ts">
  import { Handle, Position, type Node, type NodeProps } from '@xyflow/svelte';
  type StageNode = Node<{ label: string; queued: number; running: number; errors: number;
    enabled: boolean; busy: boolean; onToggle: (enabled: boolean) => void; onInspect: () => void }>;
  let { data, sourcePosition = Position.Right, targetPosition = Position.Left }: NodeProps<StageNode> = $props();
  const status = $derived(data.errors > 0 ? 'error' : data.running > 0 ? 'running' : 'idle');
</script>
<Handle type="target" position={targetPosition} />
<div class="flow-stage-node" data-status={status} role="button" tabindex="-1"
  aria-label={`Stage details: ${data.label}`}
  ondblclick={event => { event.stopPropagation(); data.onInspect(); }}
  onkeydown={event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); data.onInspect(); } }}>
  <div class="stage-title" title={data.label}>
    <span class="stage-led" class:error={status === 'error'} class:running={status === 'running'}
      role="img" aria-label={status === 'error' ? 'Stage has errors' : status === 'running' ? 'Stage running' : 'Stage idle'}></span>
    <strong>{data.label}</strong>
    <input class="feature-switch nodrag nopan" type="checkbox" role="switch"
      aria-label={`Automatic stage: ${data.label}`} checked={data.enabled} disabled={data.busy}
      title="Pause automatic starts; manual processing and current jobs/batches remain allowed."
      onclick={event => event.stopPropagation()} ondblclick={event => event.stopPropagation()} onpointerdown={event => event.stopPropagation()}
      onkeydown={event => event.stopPropagation()}
      onchange={event => data.onToggle(event.currentTarget.checked)} />
  </div>
  <div class="stage-counts">
    <span class="stage-count queued" title="Queued" aria-label={`${data.queued} queued`}>{data.queued}</span>
    <span class="stage-count running" title="Running" aria-label={`${data.running} running`}>{data.running}</span>
    <span class="stage-count error" title="Errors" aria-label={`${data.errors} errors`}>{data.errors}</span>
  </div>
</div>
<Handle type="source" position={sourcePosition} />
<style>
  .flow-stage-node { display: flex; flex-direction: column; gap: 8px; height: 100%; padding: 10px; box-sizing: border-box; border: 1px solid var(--vscode-input-border); border-radius: 4px; background: var(--vscode-input-background); color: var(--vscode-foreground); text-align: left; }
  .stage-title { display: flex; flex-shrink: 0; align-items: center; gap: 6px; min-width: 0; }
  strong { flex: 1; font-size: 12px; font-weight: 700; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .feature-switch { flex: 0 0 40px; margin-left: auto; }
  .stage-led { flex: 0 0 8px; width: 8px; height: 8px; border-radius: 50%; background: #8c9095; box-shadow: inset 0 1px 2px #0005,0 0 2px #8c909566; }
  .stage-led.running { background: #35a458; box-shadow: inset 0 1px 1px #ffffff66,0 0 5px #35a45880; }
  .stage-led.error { background: #c94b46; box-shadow: inset 0 1px 1px #ffffff66,0 0 5px #c94b4680; }
  .stage-counts { display: flex; flex-shrink: 0; justify-content: space-between; gap: 8px; align-items: center; }
  .stage-count { display: grid; place-items: center; flex: 0 0 auto; min-width: 30px; height: 30px; padding: 0 6px; box-sizing: border-box; border: 1px solid #0002; border-radius: 999px; font-size: 12px; font-weight: 800; font-variant-numeric: tabular-nums; line-height: 1; }
  .stage-count.queued { background: #f8df80; color: #594600; }
  .stage-count.running { background: #c7e9ce; color: #235b32; }
  .stage-count.error { background: #f1c7c5; color: #8c2925; }
  :global(.svelte-flow__node.selected) .flow-stage-node { outline: 2px solid var(--vscode-focusBorder); outline-offset: -1px; }
</style>

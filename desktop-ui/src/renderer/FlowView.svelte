<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { SvelteFlow, Background, Controls, Panel, MarkerType, Position, type Node, type Edge } from '@xyflow/svelte';
  import '@xyflow/svelte/dist/style.css';
  import type { Flow, FlowSnapshot } from '../../../shared/flows';
  import HostScriptEditor from './HostScriptEditor.svelte';
  import QueueSettings from './QueueSettings.svelte';
  import FlowStageQueue from './FlowStageQueue.svelte';
  import FlowStageNode from './FlowStageNode.svelte';
  import PopupFrame from './PopupFrame.svelte';
  import { layoutFlowStages, FLOW_NODE_WIDTH, FLOW_NODE_HEIGHT } from './flowLayout';
  let { flowId, onOpenRunner, onTitle, onOpenTopic, onOpenDocument, onDeleted }: {
    flowId: string; onOpenRunner: (id: string, name: string) => void;
    onTitle: (title: string) => void; onOpenTopic: (id: string) => void;
    onOpenDocument: (id: string) => void;
    onDeleted: (id: string) => void;
  } = $props();
  let flow = $state<Flow | null>(null), snapshot = $state<FlowSnapshot | null>(null);
  let nodes = $state<Node[]>([]), edges = $state<Edge[]>([]), selectedId = $state('');
  let selectedItemId = $state(''), settings = $state('{}'), dirty = $state(false);
  let error = $state(''), busy = $state(false);
  let inspectorTab = $state('settings'), report = $state(''), notice = $state(''), runtimeError = $state<string | null>(null);
  let menu = $state<{ x: number; y: number; id: string } | null>(null);
  let menuEl = $state<HTMLDivElement>();
  let detailsOpen = $state(false), detailsDialog = $state<HTMLDialogElement>();
  let detailsOpener: HTMLElement | null = null;
  let mounted = true;
  let loading = $state(false);
  let itemOffset = $state(0);
  let queueView = $state<'processing' | 'completed' | 'Duplicates'>('processing');
  let initialLayout = true, autoLayout = false;
  let layoutRevision = $state(0);
  let layoutDirection = $state<'LR' | 'TB'>('LR');
  let canvas = $state<HTMLDivElement>();
  let canvasWidth = 0;
  const nodeTypes = { stage: FlowStageNode };
  const stage = $derived(flow?.definition.stages.find(stage => stage.id === selectedId));
  const items = $derived(snapshot?.items.filter(item => item.flowId === flowId && item.stageId === selectedId) ?? []);
  const menuStage = $derived(flow?.definition.stages.find(stage => stage.id === menu?.id));
  const processLabel = $derived(menuStage?.id === flow?.definition.stages[0].id
    ? `Ingest 1 Batch (${menuStage?.settings.batchSize ?? 10})` : 'Process 1 item');
  $effect(() => {
    if (detailsOpen && !stage) closeDetails();
    else if (detailsOpen && detailsDialog && !detailsDialog.open) {
      detailsDialog.showModal();
      detailsDialog.querySelector<HTMLElement>('.stage-settings input, .stage-settings textarea')?.focus();
    }
  });
  function closeDetails() {
    if (busy) return;
    const id = selectedId;
    detailsDialog?.close();
    detailsOpen = false;
    void tick().then(() => {
      if (!mounted || detailsOpen) return;
      const node = canvas?.querySelector<HTMLElement>(`.svelte-flow__node[data-id="${id}"]`);
      if (node) node.focus();
      else if (detailsOpener?.isConnected) detailsOpener.focus();
    });
  }
  function openDetails(id: string) {
    if (!select(id)) return;
    menu = null;
    detailsOpener = canvas?.querySelector<HTMLElement>(`.svelte-flow__node[data-id="${id}"]`) ?? null;
    detailsOpener?.focus();
    detailsOpen = true;
  }
  function stageKeydown(event: KeyboardEvent) {
    if (!(event.target instanceof HTMLElement) || !canvas?.contains(event.target) || event.target.closest('input, button')) return;
    const node = event.target.closest<HTMLElement>('.svelte-flow__node');
    const id = node?.dataset.id;
    if (!node || !id) return;
    if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); openDetails(id); }
    else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault(); event.stopPropagation();
      const bounds = node.getBoundingClientRect();
      menu = { id, x: bounds.left, y: bounds.top };
      void tick().then(() => menuEl?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus());
    }
  }
  $effect(() => {
    if (!menu) return;
    function dismiss(event: MouseEvent) {
      if (event.target instanceof window.Node && menuEl?.contains(event.target)) return;
      menu = null;
    }
    function escape(event: KeyboardEvent) { if (event.key === 'Escape') menu = null; }
    window.addEventListener('click', dismiss, true);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('click', dismiss, true);
      window.removeEventListener('keydown', escape);
    };
  });
  function graph() {
    const positions = autoLayout && flow ? layoutFlowStages(flow.definition.stages, layoutDirection) : null;
    nodes = (flow?.definition.stages ?? []).map(stage => {
      const items = snapshot?.items.filter(item => item.flowId === flowId && item.stageId === stage.id) ?? [];
      const count = (state: string) => snapshot?.stageCounts
        ? snapshot.stageCounts.filter(count => count.flowId === flowId && count.stageId === stage.id && count.state === state).reduce((sum, count) => sum + count.count, 0)
        : items.filter(item => item.state === state).length;
      return { id: stage.id, type: 'stage', width: FLOW_NODE_WIDTH, height: FLOW_NODE_HEIGHT,
        position: positions?.get(stage.id) ?? { x: stage.x, y: stage.y }, selected: stage.id === selectedId, data: {
        label: stage.name, queued: count('queued'), running: count('running'), errors: count('quarantined'),
        enabled: stage.enabled !== false, busy, onToggle: (enabled: boolean) => toggleStage(stage.id, enabled),
        onInspect: () => openDetails(stage.id),
      }, sourcePosition: layoutDirection === 'LR' ? Position.Right : Position.Bottom,
        targetPosition: layoutDirection === 'LR' ? Position.Left : Position.Top,
        style: `white-space: pre-line; width: ${FLOW_NODE_WIDTH}px; height: ${FLOW_NODE_HEIGHT}px; box-sizing: border-box; font-size: 12px; line-height: 1.5` };
    });
    edges = (flow?.definition.stages ?? []).filter(stage => stage.next).map(stage => ({
      id: `${stage.id}-${stage.next}`, source: stage.id, target: stage.next!,
    }));
  }
  function select(id: string) {
    if (id === selectedId) return true;
    if (stage) {
      try { stage.settings = JSON.parse(settings); } catch { error = 'Correct the current stage settings JSON before switching stages.'; return false; }
    }
    if (id !== selectedId) inspectorTab = 'settings';
    selectedId = id; selectedItemId = ''; itemOffset = 0; queueView = 'processing'; settings = JSON.stringify(flow?.definition.stages.find(stage => stage.id === id)?.settings ?? {}, null, 2);
    nodes = nodes.map(node => ({ ...node, selected: node.id === id }));
    if (!loading) void load();
    return true;
  }
  async function load() {
    if (loading) return;
    loading = true;
    try {
      const loaded = await window.workingMemory.flowOperation({ action: 'snapshot', flowId,
        ...(selectedId ? { stageId: selectedId } : {}),
        ...(queueView === 'Duplicates' ? { deadLetterQueue: 'Duplicates' } : {}),
        ...(queueView === 'completed' ? { completed: true } : {}), offset: itemOffset });
      if (!mounted) return;
      snapshot = loaded;
      if (!dirty) {
        flow = loaded.flows.find(flow => flow.id === flowId) ?? null;
        if (!flow) throw new Error('Flow not found.');
        if (initialLayout) {
          initialLayout = false;
          const stages = flow.definition.stages;
          autoLayout = stages.every((stage, index) => stage.x === index * 230 && stage.y === 80)
            || (['LR', 'TB'] as const).some(direction => {
              const positions = layoutFlowStages(stages, direction);
              return stages.every(stage => Math.abs(stage.x - positions.get(stage.id)!.x) < .01
                && Math.abs(stage.y - positions.get(stage.id)!.y) < .01);
            });
          layoutDirection = Math.max(...stages.map(stage => stage.y)) - Math.min(...stages.map(stage => stage.y))
            > Math.max(...stages.map(stage => stage.x)) - Math.min(...stages.map(stage => stage.x)) ? 'TB' : 'LR';
        }
        onTitle(flow.definition.name); graph();
        if (selectedId) settings = JSON.stringify(flow.definition.stages.find(stage => stage.id === selectedId)?.settings ?? {}, null, 2);
      } else graph();
      runtimeError = (await window.workingMemory.flowRuntime()).error;
    } catch (cause) { if (mounted) error = cause instanceof Error ? cause.message : String(cause); }
    finally { loading = false; }
  }
  async function perform(action: () => Promise<void>) {
    busy = true; error = ''; graph();
    try { await action(); } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    finally { busy = false; graph(); }
  }
  async function save() {
    if (!flow) return;
    if (stage) stage.settings = JSON.parse(settings);
    for (const node of nodes) {
      const stage = flow.definition.stages.find(stage => stage.id === node.id);
      if (stage) { stage.x = node.position.x; stage.y = node.position.y; }
    }
    const result = await window.workingMemory.flowOperation({ action: 'flow-save', id: flowId, revision: flow.revision,
      definition: $state.snapshot(flow.definition) });
    flow = result.flows.find(flow => flow.id === flowId)!; dirty = false; autoLayout = false; onTitle(flow.definition.name); graph();
  }
  async function toggleStage(id: string, enabled: boolean) {
    if (busy) return;
    await perform(async () => {
      const target = flow?.definition.stages.find(stage => stage.id === id);
      if (!target) throw new Error('Stage not found.');
      const previous = target.enabled, wasDirty = dirty;
      target.enabled = enabled; dirty = true; graph();
      try { await save(); }
      catch (cause) { target.enabled = previous; dirty = wasDirty; throw cause; }
    });
  }
  async function toggleFlow(enabled: boolean) {
    if (busy || !flow) return;
    await perform(async () => {
      if (!flow) throw new Error('Flow not found.');
      const target = flow.definition, previous = target.enabled, wasDirty = dirty;
      target.enabled = enabled; dirty = true;
      try { await save(); }
      catch (cause) { target.enabled = previous; dirty = wasDirty; throw cause; }
    });
  }
  function removeStage() {
    if (!flow || !stage) return;
    const id = stage.id, next = stage.next;
    flow.definition.stages = flow.definition.stages.filter(other => other.id !== id);
    for (const other of flow.definition.stages) if (other.next === id) other.next = next;
    closeDetails(); selectedId = ''; settings = '{}'; arrange();
  }
  function arrange() {
    if (!flow) return;
    layoutDirection = canvasWidth && canvasWidth < 760 ? 'TB' : 'LR';
    const positions = layoutFlowStages(flow.definition.stages, layoutDirection);
    for (const stage of flow.definition.stages) Object.assign(stage, positions.get(stage.id));
    autoLayout = false; dirty = true; graph(); layoutRevision++;
  }
  function openRunner(id: string) {
    const stage = flow?.definition.stages.find(stage => stage.id === id);
    const runner = snapshot?.runners.find(runner => runner.id === stage?.runnerId);
    if (runner) onOpenRunner(runner.id, runner.name);
    menu = null;
  }
  async function processStage(id: string) {
    menu = null;
    await perform(async () => {
      if (dirty) throw new Error('Save flow changes before processing a stage.');
      const result = await window.workingMemory.processFlowStage(flowId, id);
      notice = `Started ${flow?.definition.stages.find(stage => stage.id === id)?.name ?? 'stage'} (${result.itemId}).`;
      await load();
    });
  }
  onMount(() => { void load(); const timer = setInterval(() => { if (!busy) void load(); }, 3000);
    return () => { mounted = false; clearInterval(timer); }; });
    $effect(() => {
      if (!canvas) return;
      const observer = new ResizeObserver(([entry]) => {
        canvasWidth = entry.contentRect.width;
        const direction = canvasWidth < 760 ? 'TB' : 'LR';
        if (autoLayout && layoutDirection !== direction) { layoutDirection = direction; graph(); layoutRevision++; }
      });
      observer.observe(canvas);
      return () => observer.disconnect();
    });
</script>
<svelte:window onkeydown={stageKeydown} />
<section class="flow-view" aria-label="Flow editor">
  {#if flow}
    <header class="platform-page-head">
      <span class="codicon codicon-type-hierarchy" aria-hidden="true"></span>
      <input class="platform-page-title" aria-label="Flow name" bind:value={flow.definition.name} oninput={() => dirty = true} />
      <span class="platform-version" title="Saved configuration revision">v{flow.revision}</span>
      <label class="flow-state" title="Enable automatic queue processing. Scheduled ingestion also requires a nonzero ingest timer. When off, only manual actions and their current ingest batch continue.">
        <input class="feature-switch" type="checkbox" role="switch" aria-label="Automatic runs"
          checked={flow.definition.enabled} disabled={busy}
          onchange={event => void toggleFlow(event.currentTarget.checked)} /><span class="sr-only">Automatic runs</span>
      </label>
      <button class="icon-button" title="Save flow" aria-label="Save flow" disabled={busy || !dirty} onclick={() => perform(save)}>
        <span class="codicon codicon-save" aria-hidden="true"></span><span class="sr-only">Save flow</span></button>
      <button class="icon-button" title="Run once" aria-label="Run once" disabled={busy || dirty} onclick={() => flow && void processStage(flow.definition.stages[0].id)}>
        <span class="codicon codicon-play" aria-hidden="true"></span><span class="sr-only">Run once</span></button>
      <button class="icon-button" title="Delete Flow" aria-label="Delete Flow" disabled={busy} onclick={() => perform(async () => {
        if (flow && await window.workingMemory.deleteFlow(flowId, flow.revision)) onDeleted(flowId);
      })}><span class="codicon codicon-trash" aria-hidden="true"></span></button>
      <button class="icon-button" title="Add stage" aria-label="Add stage" onclick={() => {
        const runner = snapshot?.runners[0]; if (!runner || !flow) return;
        const id = crypto.randomUUID();
        const previous = flow.definition.stages.at(-1);
        if (previous && !previous.next) previous.next = id;
        flow.definition.stages.push({ id, name: 'New stage', runnerId: runner.id, concurrency: 1, minIntervalMs: 0, settings: {},
          connectionId: null, next: null, topicTypeId: null, x: flow.definition.stages.length * 230, y: 80 });
        arrange(); select(id);
      }}><span class="codicon codicon-add" aria-hidden="true"></span><span class="sr-only">Add stage</span></button>
    </header>
    <div class="flow-tiles" aria-label="Flow overview">
      <section class="flow-tile activity-tile">
        <span class="tile-label"><span class="codicon codicon-pulse" aria-hidden="true"></span> Currently Executing</span>
        <strong class="tile-value">{snapshot?.flowActivity?.currentlyExecuting ?? '—'}</strong>
        <small>{snapshot?.flowActivity ? 'Active items across all stages' : 'Execution data unavailable'}</small>
      </section>
      {#each snapshot?.connectionActivity ?? [] as connection (connection.id)}
        <section class="flow-tile connection-tile" data-connection={connection.id}>
          <span class="tile-label"><span class="codicon codicon-plug" aria-hidden="true"></span> {connection.name}</span>
          <div class="connection-counts">
            <div><strong class="tile-value">{connection.totalExecuting} / {connection.concurrency}</strong><small>Total / allowed</small></div>
            <div><strong class="tile-value">{connection.flowExecuting} / {connection.concurrency}</strong><small>This flow / allowed</small></div>
          </div>
        </section>
      {/each}
    </div>
    {#if error}<p role="alert" class="error">{error}</p>{/if}
    {#if notice}<p role="status">{notice}</p>{/if}
    {#if runtimeError}<p role="alert" class="error">Dispatcher: {runtimeError}</p>{/if}
    <div class="workbench">
    <div class="canvas" class:vertical-layout={layoutDirection === 'TB'} bind:this={canvas}
      role="region" aria-label="Pipeline diagram" title="Click a stage for its queue. Double-click or press Enter for details. Right-click for stage actions.">
      {#key layoutRevision}
      <SvelteFlow bind:nodes bind:edges {nodeTypes} fitView fitViewOptions={{ padding: '4%', maxZoom: 1.15 }}
        defaultEdgeOptions={{ type: 'smoothstep', markerEnd: { type: MarkerType.ArrowClosed, width: 20, height: 20 } }} deleteKey={null}
        onpaneclick={() => select('')}
        onnodeclick={({ node }) => select(node.id)}
        onnodecontextmenu={({ event, node }) => { event.preventDefault(); menu = { x: event.clientX, y: event.clientY, id: node.id }; }}
        onnodedragstop={({ nodes: moved }) => {
          autoLayout = false;
          for (const node of nodes) {
            const stage = flow?.definition.stages.find(stage => stage.id === node.id);
            if (stage) { stage.x = node.position.x; stage.y = node.position.y; }
          }
          for (const node of moved) { const stage = flow?.definition.stages.find(stage => stage.id === node.id); if (stage) { stage.x = node.position.x; stage.y = node.position.y; } }
          dirty = true;
        }}
        onconnect={({ source, target }) => {
          const stage = flow?.definition.stages.find(stage => stage.id === source); if (stage) { stage.next = target; dirty = true; graph(); }
        }}>
        <Background /><Controls />
        <Panel position="top-right">
          <button class="icon-button flow-layout-button" title="Auto-layout (save to keep)"
            aria-label="Auto-layout" disabled={busy} onclick={arrange}>
            <span class="codicon codicon-sync" aria-hidden="true"></span>
          </button>
        </Panel>
      </SvelteFlow>
      {/key}
    </div>
    {#if detailsOpen && stage}
      <dialog class="popup-dialog stage-dialog" bind:this={detailsDialog} aria-labelledby="stage-details-title"
        oncancel={event => { event.preventDefault(); closeDetails(); }}
        onclick={event => {
          if (event.target !== detailsDialog) return;
          const bounds = detailsDialog.getBoundingClientRect();
          if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) closeDetails();
        }}>
        <PopupFrame title={`Stage details · ${stage.name}`} titleId="stage-details-title"
          onClose={closeDetails} closeLabel="Close stage details" {busy}>
          {#if error}<p role="alert" class="error">{error}</p>{/if}
          {#if notice}<p role="status">{notice}</p>{/if}
      <div class="inspector">
        <div class="stage-heading"><strong>{stage.name}</strong>
          <input class="feature-switch" type="checkbox" role="switch" aria-label={`Automatic stage: ${stage.name}`}
            title="Pause automatic starts; manual processing and current jobs/batches remain allowed."
            checked={stage.enabled !== false} disabled={busy}
            onchange={event => void toggleStage(stage.id, event.currentTarget.checked)} />
          <button class="icon-button" title="Report stage bug" aria-label="Report stage bug" onclick={() => inspectorTab = 'bug'}>
            <span class="codicon codicon-bug" aria-hidden="true"></span></button>
          <button class="icon-button" title="Remove stage" aria-label="Remove stage"
            disabled={busy || flow.definition.stages.length === 1} onclick={removeStage}>
            <span class="codicon codicon-trash" aria-hidden="true"></span></button>
          <button class="icon-button" title="Open task" aria-label="Open task" onclick={() => openRunner(stage.id)}>
            <span class="codicon codicon-code" aria-hidden="true"></span></button>
        </div>
        <nav aria-label="Stage sections">
          <button class:active={inspectorTab === 'settings'} onclick={() => inspectorTab = 'settings'}>Settings</button>
        </nav>
        {#if inspectorTab === 'settings'}
        <section class="stage-settings">
          <label>Stage name<input aria-label="Stage name" bind:value={stage.name} oninput={() => dirty = true} /></label>
          {#if stage.id === flow.definition.stages[0].id}
            <label>Ingest timer (seconds)<input aria-label="Schedule seconds" type="number" min="0" max="86400" step="60"
              value={stage.ingestIntervalSeconds ?? 0} oninput={event => {
                if (stage) { stage.ingestIntervalSeconds = event.currentTarget.valueAsNumber; dirty = true; }
              }} /><small>0 disables scheduled ingestion.</small></label>
            {#if snapshot?.ingestCheckpoint}
              <p class="ingest-checkpoint">Durably accepted: {snapshot.ingestCheckpoint.acceptedCount}<br />
                Last accepted ID: <code>{snapshot.ingestCheckpoint.lastSourceId ?? 'None yet'}</code>
              </p>
            {/if}
          {/if}
          <label>Runner<select bind:value={stage.runnerId} onchange={() => dirty = true}>
            {#each snapshot?.runners ?? [] as runner}<option value={runner.id}>{runner.name}{runner.publishedVersion ? ` · v${runner.publishedVersion}` : ' · Not published'}</option>{/each}
          </select></label>
          <QueueSettings bind:concurrency={stage.concurrency} bind:minIntervalMs={stage.minIntervalMs}
            showInterval={false} onChange={() => dirty = true} />
          {#if stage.id !== flow.definition.stages[0].id}
            <label><input type="checkbox" checked={stage.deduplicateBySourceId === true}
              onchange={event => { if (stage) { stage.deduplicateBySourceId = event.currentTarget.checked; dirty = true; } }} />
              Deduplicate source IDs before this stage
              <small>Repeated IDs go to Duplicates. Place this stage before email body reads.</small></label>
          {/if}
          <label>Next stage<select bind:value={stage.next} onchange={() => dirty = true}><option value={null}>Finish</option>
            {#each flow.definition.stages.filter(other => other.id !== stage.id) as other}<option value={other.id}>{other.name}</option>{/each}</select></label>
          <details open={Object.keys(stage.settings).length > 0}><summary>Runner settings (JSON)</summary>
            <HostScriptEditor value={settings} label="Stage settings JSON" language="json" minHeight={90} onInput={value => { settings = value; dirty = true; }} />
          </details>
        </section>
        {:else}
          <section class="stage-settings">
            <textarea aria-label="Bug description" placeholder="What is broken?" bind:value={report} rows="4"></textarea>
            <button disabled={busy || !report.trim()} onclick={() => perform(async () => {
              await window.workingMemory.flowOperation({ action: 'report', flowId, stageId: stage.id,
                ...(selectedItemId ? { itemId: selectedItemId } : {}), description: report });
              report = ''; notice = 'Bug report created in Inbox with stage context and available logs.'; await load();
            })}>File bug in Inbox with context</button>
          </section>
        {/if}
      </div>
          <footer>
            {#if dirty}<small>Unsaved changes are kept when you close this popup.</small>{/if}
            <button disabled={busy || !dirty} onclick={() => perform(save)}>Save flow</button>
          </footer>
        </PopupFrame>
      </dialog>
    {/if}
    <aside class="stage-queue" aria-label="Stage queue">
      <h3>Queue{stage ? ` · ${stage.name}` : ''}</h3>
      {#if stage}
        <nav aria-label="Stage queues">
          <button class:active={queueView === 'processing'} disabled={busy || loading} onclick={() => {
            queueView = 'processing'; selectedItemId = ''; itemOffset = 0; void load();
          }}>Processing</button>
          <button class:active={queueView === 'completed'} disabled={busy || loading} onclick={() => {
            queueView = 'completed'; selectedItemId = ''; itemOffset = 0; void load();
          }}>Completed</button>
          <button class:active={queueView === 'Duplicates'} disabled={busy || loading} onclick={() => {
            queueView = 'Duplicates'; selectedItemId = ''; itemOffset = 0; void load();
          }}>Duplicates ({snapshot?.stageCounts
            ? snapshot.stageCounts.filter(count => count.flowId === flowId && count.stageId === selectedId
              && count.state === 'duplicate').reduce((sum, count) => sum + count.count, 0)
            : items.filter(item => item.state === 'duplicate').length})</button>
        </nav>
        <FlowStageQueue {items} bind:selectedItemId {itemOffset} {busy} {onOpenTopic} {onOpenDocument}
          onPage={offset => { itemOffset = offset; void load(); }}
          onRetry={id => void perform(async () => {
            await window.workingMemory.flowOperation({ action: 'retry', id }); await load();
          })} />
      {:else}<p>Select a stage to inspect its queue.</p>{/if}
    </aside>
    </div>
  {/if}
  {#if menu}
    <div class="stage-menu" role="menu" tabindex="-1" bind:this={menuEl} style:left={`${menu.x}px`} style:top={`${menu.y}px`}>
      <button role="menuitem" disabled={busy || dirty} onclick={() => menu && void processStage(menu.id)}>
        <span class="codicon codicon-play" aria-hidden="true"></span> {processLabel}</button>
      <button role="menuitem" onclick={() => menu && openRunner(menu.id)}><span class="codicon codicon-code" aria-hidden="true"></span> Open task</button>
      <button role="menuitem" onclick={() => { if (menu) openDetails(menu.id); }}><span class="codicon codicon-list-tree" aria-hidden="true"></span> Inspect stage</button>
    </div>
  {/if}
</section>
<style>
  :global(.document-host.platform-document:has(> .flow-view)) { max-width: none; height: 100%; padding: 8px 12px 12px; display: flex; flex-direction: column; }
  .flow-view { display: flex; flex-direction: column; flex: 1; padding: 0; min-height: 0; box-sizing: border-box; }
  header { flex-wrap: wrap; }
  header .icon-button { margin-left: 0; flex: 0 0 30px; width: 30px; height: 30px; }
  small { color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.6; }
  .flow-tiles { display: grid; grid-template-columns: repeat(auto-fit,minmax(210px,1fr)); gap: 10px; margin: 0 0 14px; }
  .flow-tile { display: flex; flex-direction: column; gap: 5px; min-width: 0; min-height: 96px; padding: 12px 14px; border-left: 3px solid var(--desktop-accent-strong); background: var(--desktop-accent-soft); box-sizing: border-box; }
  .activity-tile { border-left-color: #467e9e; background: #e8f0f5; }
  .connection-tile { border-left-color: #6b8c5c; background: #ecf1e7; }
  .tile-label { display: flex; gap: 6px; align-items: center; font-size: 11px; font-weight: 600; }
  .tile-value { font-size: 24px; line-height: 1.2; } .flow-state { display: flex; align-items: center; }
  .connection-counts { display: flex; gap: 20px; } .connection-counts > div { display: grid; gap: 4px; }
  .workbench { display: grid; flex: 1; min-height: 280px; grid-template-columns: minmax(0,1fr) 320px; grid-template-rows: minmax(0,1fr); grid-template-areas: "canvas queue"; gap: 12px; }
  .canvas { grid-area: canvas; min-width: 0; min-height: 0; border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
  .canvas :global(.svelte-flow) { --xy-background-color: var(--vscode-editor-background); --xy-node-background-color: var(--vscode-input-background);
    --xy-node-color: var(--vscode-foreground); --xy-node-border: 1px solid var(--vscode-input-border);
    --xy-controls-button-background-color: var(--vscode-input-background); --xy-controls-button-color: var(--vscode-foreground); }
  .flow-layout-button { display: grid; place-items: center; margin: 0; color: var(--desktop-accent); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-panel-border); border-radius: 4px; box-shadow: 0 2px 6px #0002; }
  .flow-layout-button:hover:not(:disabled) { background: var(--desktop-accent-soft); }
  .flow-layout-button:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
  .inspector { min-width: 0; padding-top: 10px; }
  .stage-dialog { max-height: 90vh; }
  footer { display: flex; justify-content: flex-end; align-items: center; gap: 12px; margin-top: 12px; }
  .stage-queue { grid-area: queue; min-width: 0; min-height: 0; overflow: auto; border-left: 1px solid var(--vscode-panel-border); padding-left: 12px; }
  .stage-queue h3 { margin: 0 0 8px; font-size: 12px; } .stage-queue > p { font-size: 11px; color: var(--vscode-descriptionForeground); }
  .stage-heading, nav { display: flex; gap: 4px; align-items: center; margin-bottom: 6px; }
  .stage-heading strong { flex: 1; font-size: 12px; } nav button { padding: 4px 8px; background: transparent; color: var(--vscode-foreground); }
  nav button.active { background: var(--desktop-accent-soft); } nav .icon-button { margin-left: auto; }
  .stage-settings { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 10px 16px; align-content: start; }
  .stage-settings details, .stage-settings textarea { grid-column: 1 / -1; }
  .ingest-checkpoint { grid-column: 1 / -1; font-size: 11px; color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
  label { display: grid; gap: 3px; font-size: 11px; }
  .error { color: var(--vscode-errorForeground); }
  .stage-menu { position: fixed; z-index: 10000; display: grid; padding: 5px; background: var(--vscode-menu-background); border: 1px solid var(--vscode-menu-border); box-shadow: 0 3px 12px #0005; }
  @media (max-width: 760px) {
    .workbench { grid-template-columns: minmax(0,1fr) 240px; gap: 8px; }
    .flow-tiles { gap: 6px; } .flow-tile { padding: 8px; }
    .stage-settings { grid-template-columns: 1fr; }
  }
</style>

<script lang="ts">
  import { onMount } from 'svelte';
  import type { FlowSnapshot, OAuthConnection, WorkingMemoryConnection } from '../../../shared/flows';
  let { mode, onSelect, selectedId = '', refreshRevision = 0 }: { mode: 'flows' | 'runners' | 'connections'; onSelect: (id: string, title: string) => void; selectedId?: string; refreshRevision?: number } = $props();
  let snapshot = $state<FlowSnapshot | null>(null), error = $state(''), busy = $state(false);
  let connections = $state<Array<OAuthConnection | WorkingMemoryConnection>>([]);
  const label = $derived(mode === 'flows' ? 'Flow' : mode === 'connections' ? 'Connection' : 'Runner');
  let mounted = true;
  async function load() {
    try {
      if (mode === 'connections') connections = await window.workingMemory.listRunnerConnections();
      const result = await window.workingMemory.flowOperation({ action: 'snapshot' }); if (mounted) { snapshot = result; error = ''; }
    }
    catch (cause) { if (mounted) error = cause instanceof Error ? cause.message : String(cause); }
  }
  async function add() {
    busy = true;
    try {
      if (mode === 'connections') {
        const connection = await window.workingMemory.createFlowConnection();
        await load(); onSelect(connection.id, connection.name); return;
      }
      const before = new Set((mode === 'flows' ? snapshot?.flows : snapshot?.runners)?.map(item => item.id));
      snapshot = await window.workingMemory.flowOperation(mode === 'flows' ? { action: 'flow-create' } : {
        action: 'runner-create', definition: { name: 'Untitled runner', description: '', timeoutMs: 30000,
          source: 'module.exports = async function ({ item }) {\n  return { items: [item] };\n};\n' },
      });
      if (mode === 'flows') {
        const flow = snapshot.flows.find(flow => !before.has(flow.id)); if (flow) onSelect(flow.id, flow.definition.name);
      } else {
        const runner = snapshot.runners.find(runner => !before.has(runner.id)); if (runner) onSelect(runner.id, runner.name);
      }
    } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    finally { busy = false; }
  }
  $effect(() => { refreshRevision; void load(); });
  onMount(() => { const timer = setInterval(() => void load(), 3000); return () => { mounted = false; clearInterval(timer); }; });
</script>

<section aria-label={`${label}s`}>
  <div class="actions"><strong>{label}s</strong>
    {#if mode === 'connections'}
      <button disabled={busy} onclick={async () => {
        busy = true;
        try { const connection = await window.workingMemory.provisionWorkingMemoryConnection(); await load(); onSelect(connection.id, connection.name); }
        catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
        finally { busy = false; }
      }} title="Approve a dedicated Content Create/Read/Update-only client and prepare an unpublished Document Creation draft. Does not activate the flow.">Approve WM connection</button>
    {/if}
    <button class="icon-button" title={`Add ${label}`} aria-label={`Add ${label}`} disabled={busy || (mode !== 'connections' && snapshot === null)} onclick={add}>
      <span class="codicon codicon-add" aria-hidden="true"></span>
    </button>
  </div>
  {#if error}<p role="alert" class="container-panel-error">{error}</p>{/if}
  <div class="container-app-list" role="list">
    {#if mode === 'flows'}
      {#each snapshot?.flows ?? [] as flow (flow.id)}
        <div role="listitem"><button class="container-app-list-item" class:selected={selectedId === flow.id}
          aria-pressed={selectedId === flow.id} onclick={() => onSelect(flow.id, flow.definition.name)}>
          <span class="codicon codicon-type-hierarchy" aria-hidden="true"></span>
          <span class="container-app-list-label">{flow.definition.name}</span><small>{flow.definition.enabled && (flow.definition.stages[0].ingestIntervalSeconds ?? 0) > 0 ? 'Scheduled' : 'Timer off'}</small>
        </button></div>
      {/each}
    {:else if mode === 'connections'}
      {#each connections as connection (connection.id)}
        {@const queue = snapshot?.queues.filter(entry => entry.key === `connection:${connection.id}`) ?? []}
        <div role="listitem"><button class="container-app-list-item" class:selected={selectedId === connection.id}
          aria-pressed={selectedId === connection.id} onclick={() => onSelect(connection.id, connection.name)}>
          <span class="codicon codicon-plug" aria-hidden="true"></span>
          <span class="container-app-list-label">{connection.name}</span><small>{connection.connected ? `${queue.length} active/queued` : 'Not connected'}</small>
        </button></div>
      {:else}<p class="container-app-list-empty">No connections yet.</p>{/each}
    {:else}
      {#each snapshot?.runners ?? [] as runner (runner.id)}
        <div role="listitem"><button class="container-app-list-item" class:selected={selectedId === runner.id}
          aria-pressed={selectedId === runner.id} onclick={() => onSelect(runner.id, runner.name)}>
          <span class="codicon codicon-server-process" aria-hidden="true"></span>
          <span class="container-app-list-label">{runner.name}</span><small>{runner.publishedVersion ? `v${runner.publishedVersion}` : 'Draft'}</small>
        </button></div>
      {/each}
    {/if}
  </div>
</section>
<style>
  .actions { display: flex; align-items: center; justify-content: space-between; padding: 5px 8px; }
  .actions strong { color: var(--desktop-chat-muted); font-size: 11px; }
  small { color: var(--vscode-descriptionForeground); font-size: 10px; }
</style>

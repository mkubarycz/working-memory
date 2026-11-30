<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { InstanceDiagnostics } from '../../../../control-plane/src/diagnosticContract';
  import { startVisiblePolling } from '../visiblePolling';
  import { flowRuntimeLeasesChart } from '../flowRuntimeLeasesChart';
  import DiagnosticsTimeSeries from './DiagnosticsTimeSeries.svelte';

  let { refreshIntervalMs = 15000 }: { refreshIntervalMs?: number } = $props();
  let mounted = $state(false);
  let instance = $state<InstanceDiagnostics | null>(null);
  let error = $state('');
  let busy = false;
  let active = true;
  const leases = $derived(instance?.flowRuntimeLeases);
  const chart = $derived(flowRuntimeLeasesChart(instance));
  async function refresh(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const result = await window.workingMemory.getInstanceDiagnostics();
      if (!active || document.hidden) return;
      instance = result.error ? null : result.instance;
      error = result.error ?? (result.instance ? '' : 'Instance diagnostics are unavailable.');
    } catch (cause) {
      if (active && !document.hidden) {
        instance = null;
        error = cause instanceof Error ? cause.message : String(cause);
      }
    } finally { busy = false; }
  }
  onMount(() => {
    mounted = true;
    return () => { active = false; };
  });
  $effect(() => {
    if (!mounted) return;
    const interval = refreshIntervalMs;
    return untrack(() => startVisiblePolling(refresh, interval));
  });
</script>

<section aria-label="Flow Runtime Leases">
  <h3>Flow Runtime Leases</h3>
  <p>Temporary Working Memory access entries for Flow jobs and Runner tests, not Stage or Connection
    concurrency limits, or all Working Memory/MCP connections.</p>
  <p>The backend cleans up invalid execution leases every 10 seconds. Count sampling runs separately
    every 10 seconds, even with Observability off and Diagnostics closed.
    History covers up to 30 minutes of this backend boot only.</p>
  {#if error}<p role="alert">{error}</p>
  {:else if leases}
    <p role="status">Tracked leases: {leases.count.toLocaleString()} / Maximum limit: {leases.limit.toLocaleString()}</p>
    {#if leases.maintenanceError}<p role="alert">{leases.maintenanceError}</p>{/if}
    <DiagnosticsTimeSeries {chart} label="Flow Runtime Leases count and maximum limit"
      description="Both lines use the same lease-count scale. The dashed line is the backend's hard maximum."
      emptyMessage="No runtime lease samples are available." showExplanation={false} showPercentages={false} />
  {:else if instance}
    <p role="status">Flow Runtime Leases diagnostics are unavailable on this backend. Upgrade it to view them.</p>
  {:else}<p role="status">Loading Flow Runtime Leases.</p>{/if}
</section>

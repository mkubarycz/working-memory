import type { InstanceDiagnostics } from '../../../control-plane/src/diagnosticContract';
import type { DiagnosticsChartData } from './diagnosticsChart';

export function flowRuntimeLeasesChart(instance: InstanceDiagnostics | null): DiagnosticsChartData {
  const leases = instance?.flowRuntimeLeases;
  if (!instance || !leases) return { start: 0, end: 0, hasData: false, series: [] };
  const samples = leases.history.filter(sample => sample.bootId === instance.bootId && sample.at < instance.observedAt)
    .concat({ at: instance.observedAt, bootId: instance.bootId, count: leases.count, limit: leases.limit })
    .sort((a, b) => a.at - b.at);
  return {
    countAxisMax: leases.limit, bucketMs: 10000,
    start: samples[0].at, end: Math.max(instance.observedAt, samples[0].at + 10000), hasData: true,
    series: ([
      { key: 'count', label: 'Tracked leases', unit: 'leases', color: '#d94688', dash: '' },
      { key: 'limit', label: 'Maximum limit', unit: 'leases', color: '#64748b', dash: 'dashed', overlay: true },
    ] as const).map(metric => ({
      ...metric, peak: Math.max(...samples.map(sample => sample[metric.key])),
      points: samples.map((sample, index) => ({
        at: sample.at, value: sample[metric.key], normalized: null,
        breakBefore: metric.key === 'count' && (index === 0 || sample.at - samples[index - 1].at > 25000),
      })),
    })),
  };
}

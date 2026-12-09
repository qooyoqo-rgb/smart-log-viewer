import type { CpuLog, Recording } from '../domain';
import type { PlotData, PlotSeries } from './plot-data';
import { secondsBetween } from './time';

function samplesWithBreaks<T extends { timeNs: bigint }>(records: readonly T[], origin: bigint, gapSeconds: number, changed: (a: T, b: T) => boolean = () => false) {
  const times: number[] = [], samples: (T | null)[] = [];
  for (let index = 0; index < records.length; index++) {
    const sample = records[index], previous = records[index - 1];
    if (previous && (secondsBetween(sample.timeNs, previous.timeNs) > gapSeconds || changed(previous, sample))) {
      times.push(secondsBetween(sample.timeNs, origin)); samples.push(null);
    }
    times.push(secondsBetween(sample.timeNs, origin)); samples.push(sample);
  }
  return { times: Float64Array.from(times), samples };
}

export function buildCpuPlots(cpu: CpuLog, origin: bigint): PlotData[] {
  const { times, samples } = samplesWithBreaks(cpu.samples, origin, 2, (a, b) => a.source !== b.source || a.pid !== b.pid);
  const series = (field: 'processCpu' | 'systemCpu' | 'rssMiB' | 'virtualMiB' | 'memoryPercent', label: string, color: PlotSeries['color']): PlotSeries => ({
    id: field, label, path: label, color, values: Float64Array.from(samples, sample => sample?.[field] ?? NaN),
  });
  return [
    { id: 'cpu-usage', title: 'CPU 使用率', unit: '%', derived: false, times, yRange: [0, cpu.cores * 100], series: [series('processCpu', '进程 CPU', '--plot-x'), series('systemCpu', '系统 CPU（按核累加）', '--plot-y')] },
    { id: 'cpu-rss', title: '物理内存 RSS', unit: 'MiB', derived: false, times, series: [series('rssMiB', '进程常驻内存 RSS', '--plot-z')] },
    { id: 'cpu-memory-percent', title: '内存占用比例', unit: '%', derived: false, times, yRange: [0, 100], series: [series('memoryPercent', '进程占总物理内存', '--plot-x')] },
    { id: 'cpu-virtual', title: '虚拟内存 VSZ', unit: 'MiB', derived: false, times, series: [series('virtualMiB', '进程虚拟地址空间 VSZ', '--plot-y')] },
  ];
}

export function buildConfidencePlot(recording: Recording): PlotData | null {
  if (!recording.localization.some(record => Number.isFinite(record.score))) return null;
  const { times, samples } = samplesWithBreaks(recording.localization, recording.startNs, 1);
  return { id: 'localization-confidence', title: '定位置信度', unit: 'score', derived: false, times,
    series: [{ id: 'confidence', label: 'scan_match_score', path: '/localization.scan_match_score', color: '--plot-z',
      values: Float64Array.from(samples, sample => sample?.score ?? NaN) }] };
}

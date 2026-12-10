import type { CpuLog, Recording, TimelineEvent } from '../domain';
import type { PlotBand, PlotMarker, PlotTone } from './plot-data';
import { secondsBetween } from './time';

export const CPU_PHASES = [
  { id: 'idle', label: '无建图 / 无定位' },
  { id: 'mapping', label: '建图' },
  { id: 'localization', label: '定位' },
  { id: 'navigation', label: '导航' },
  { id: 'unknown', label: '状态未知' },
] as const;
export type CpuPhase = { startNs: bigint; endNs: bigint; mode: PlotTone };
export type CpuStatistic = { mean: number; peak: number; count: number };
export type CpuStageRow = { id: string; label: string; cells: Record<PlotTone, CpuStatistic> };
type Bounds = Pick<Recording, 'startNs' | 'endNs'>;

// CPU stages describe enabled work, so a bad localization score does not turn
// localization off. Navigation includes planning and returns to localization.
export function cpuPhaseSegments(recording: Bounds, events: readonly TimelineEvent[]): CpuPhase[] {
  const phases: CpuPhase[] = [];
  let base: PlotTone = 'unknown', navigating = false, mode: PlotTone = 'unknown';
  let startNs = recording.startNs;
  for (const event of [...events].sort((a, b) => a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0)) {
    if (event.timeNs > recording.endNs) break;
    switch (event.kind) {
      case 'session-start': base = 'idle'; navigating = false; break;
      case 'mapping-start': base = 'mapping'; navigating = false; break;
      case 'mapping-end': if (base === 'mapping') base = 'idle'; break;
      case 'localization-start': base = 'localization'; break;
      case 'relocalization': if (base !== 'mapping') base = 'localization'; break;
      case 'localization-stop': if (base !== 'mapping') { base = 'idle'; navigating = false; } break;
      case 'navigation-start': base = 'localization'; navigating = true; break;
      case 'navigation-end': navigating = false; break;
      default: continue;
    }
    const next = navigating ? 'navigation' : base;
    if (next === mode) continue;
    if (event.timeNs > startNs) phases.push({ startNs, endNs: event.timeNs, mode });
    startNs = event.timeNs < recording.startNs ? recording.startNs : event.timeNs;
    mode = next;
  }
  if (recording.endNs >= startNs) phases.push({ startNs, endNs: recording.endNs, mode });
  return phases;
}

const markerLabels: Partial<Record<TimelineEvent['kind'], [string, PlotTone]>> = {
  'mapping-start': ['开启建图', 'mapping'], 'mapping-end': ['关闭建图', 'mapping'],
  'localization-start': ['开启定位', 'localization'], 'localization-stop': ['关闭定位', 'localization'],
  'navigation-start': ['开始导航', 'navigation'], 'navigation-end': ['结束导航', 'navigation'],
};

export function cpuAnnotations(recording: Bounds, phases: readonly CpuPhase[], events: readonly TimelineEvent[]): { bands: PlotBand[]; markers: PlotMarker[] } {
  return {
    bands: phases.map(phase => ({ start: secondsBetween(phase.startNs, recording.startNs), end: secondsBetween(phase.endNs, recording.startNs),
      label: CPU_PHASES.find(item => item.id === phase.mode)!.label, tone: phase.mode })),
    markers: events.filter(event => markerLabels[event.kind] && event.timeNs >= recording.startNs && event.timeNs <= recording.endNs).map(event => {
      const [label, tone] = markerLabels[event.kind]!;
      return { seconds: secondsBetween(event.timeNs, recording.startNs), label, tone, detail: `${event.source}\n${event.detail ?? event.label}` };
    }).sort((a, b) => a.seconds - b.seconds),
  };
}

export function cpuStageStatistics(cpu: CpuLog, phases: readonly CpuPhase[]) {
  const createCells = () => Object.fromEntries(CPU_PHASES.map(phase => [phase.id, { mean: NaN, peak: NaN, count: 0 }])) as Record<PlotTone, CpuStatistic>;
  const rows: CpuStageRow[] = [
    { id: 'process', label: '应用总计', cells: createCells() },
    { id: 'system', label: '系统总计', cells: createCells() },
    ...cpu.modules.map(name => ({ id: `module:${name}`, label: name === 'other' ? 'other（未归类）' : name, cells: createCells() })),
  ];
  const counts = Object.fromEntries(CPU_PHASES.map(phase => [phase.id, 0])) as Record<PlotTone, number>;
  let index = 0;
  for (const sample of cpu.samples) {
    while (index + 1 < phases.length && sample.timeNs >= phases[index].endNs) index++;
    const phase = phases[index];
    if (!phase || sample.timeNs < phase.startNs || sample.timeNs > phase.endNs) continue;
    counts[phase.mode]++;
    for (const row of rows) {
      const value = row.id === 'process' ? sample.processCpu : row.id === 'system' ? sample.systemCpu : sample.moduleCpu[row.id.slice(7)];
      if (!Number.isFinite(value)) continue;
      const cell = row.cells[phase.mode];
      cell.count++;
      cell.mean = cell.count === 1 ? value : cell.mean + (value - cell.mean) / cell.count;
      cell.peak = cell.count === 1 ? value : Math.max(cell.peak, value);
    }
  }
  const overallMean = (row: CpuStageRow) => {
    const cells = Object.values(row.cells).filter(cell => cell.count);
    const count = cells.reduce((sum, cell) => sum + cell.count, 0);
    return count ? cells.reduce((sum, cell) => sum + cell.mean * cell.count, 0) / count : -Infinity;
  };
  return { rows: [...rows.slice(0, 2), ...rows.slice(2).sort((a, b) => overallMean(b) - overallMean(a))], counts };
}

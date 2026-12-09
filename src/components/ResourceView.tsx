import { useMemo } from 'react';
import type { CpuLog, Recording, Theme } from '../domain';
import { buildCpuPlots } from '../lib/telemetry-plots';
import { atSeconds, sampleAt, secondsBetween } from '../lib/time';
import { PlotChart } from './Plots';

type Props = { cpu: CpuLog | null; recording: Recording; currentSeconds: number; theme: Theme; window: [number, number];
  onWindowChange: (window: [number, number]) => void; onSeek: (seconds: number) => void; follow: boolean; onFollowChange: (follow: boolean) => void };

export function ResourceView({ cpu, recording, ...props }: Props) {
  const plots = useMemo(() => cpu ? buildCpuPlots(cpu, recording.startNs) : [], [cpu, recording]);
  const timeNs = atSeconds(recording.startNs, props.currentSeconds);
  const previous = cpu ? sampleAt(cpu.samples, timeNs) : null;
  const current = previous && secondsBetween(timeNs, previous.timeNs) <= 2 ? previous : null;
  const value = (number: number | undefined, unit: string) => number !== undefined && Number.isFinite(number) ? `${number.toFixed(1)} ${unit}` : '—';
  if (!cpu?.samples.length) return <section className="resource-empty"><h2>没有当前录制的 CPU 数据</h2><p>data/cpu 中的 cpu_*.csv 会随文件夹自动加载，按设备 epoch_s 对齐传感器时间。</p></section>;
  return <section className="resource-view" aria-label="CPU 与内存视图">
    <div className="resource-summary"><span><strong>{cpu.cores} 核 · 满载 {cpu.cores * 100}%</strong><small>单核满载 100% · {cpu.samples.length.toLocaleString()} 个采样</small></span>
      <span>进程 CPU <b>{value(current?.processCpu, '%')}</b></span><span>系统 CPU <b>{value(current?.systemCpu, '%')}</b></span>
      <span>RSS <b>{value(current?.rssMiB, 'MiB')}</b></span><span>内存占用 <b>{value(current?.memoryPercent, '%')}</b></span></div>
    <div className="plot-grid plot-grid-cpu" data-plot-theme={props.theme}>{plots.map(plot => <PlotChart key={plot.id} plot={plot} duration={secondsBetween(recording.endNs, recording.startNs)} {...props} />)}</div>
  </section>;
}

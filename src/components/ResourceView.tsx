import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { CpuLog, Recording, Theme, TimelineEvent } from '../domain';
import { CPU_PHASES, cpuAnnotations, cpuPhaseSegments, cpuStageStatistics } from '../lib/cpu-analysis';
import { buildCpuPlots } from '../lib/telemetry-plots';
import { atSeconds, formatTime, sampleAt, secondsBetween } from '../lib/time';
import { PlotChart } from './Plots';

type Props = { cpu: CpuLog | null; recording: Recording; events: readonly TimelineEvent[]; currentSeconds: number; theme: Theme; onSeek: (seconds: number) => void };

export function ResourceView({ cpu, recording, events, ...props }: Props) {
  const [statistic, setStatistic] = useState<'mean' | 'peak'>('mean');
  const duration = secondsBetween(recording.endNs, recording.startNs);
  const [window, setWindow] = useState<[number, number]>([0, Math.max(0.001, duration)]);
  const [follow, setFollow] = useState(false);
  useEffect(() => {
    if (!follow) return;
    setWindow(previous => {
      const span = Math.min(duration, previous[1] - previous[0]);
      if (props.currentSeconds >= previous[0] && props.currentSeconds <= previous[1] - span * .1) return previous;
      const start = Math.max(0, Math.min(duration - span, props.currentSeconds - span * .55));
      return [start, start + Math.max(0.001, span)];
    });
  }, [follow, props.currentSeconds, duration]);
  const phases = useMemo(() => cpuPhaseSegments(recording, events), [recording, events]);
  const annotations = useMemo(() => cpuAnnotations(recording, phases, events), [recording, phases, events]);
  const plot = useMemo(() => cpu ? { ...buildCpuPlots(cpu, recording.startNs)[0], ...annotations, title: '总体 CPU 占用' } : null, [cpu, recording, annotations]);
  const statistics = useMemo(() => cpu ? cpuStageStatistics(cpu, phases) : null, [cpu, phases]);
  const timeNs = atSeconds(recording.startNs, props.currentSeconds);
  const previous = cpu ? sampleAt(cpu.samples, timeNs) : null;
  const current = previous && secondsBetween(timeNs, previous.timeNs) <= 2 ? previous : null;
  const activePhase = phases.find(phase => timeNs >= phase.startNs && timeNs <= phase.endNs && (timeNs < phase.endNs || phase === phases[phases.length - 1]));
  const value = (number: number | undefined) => number !== undefined && Number.isFinite(number) ? `${number.toFixed(1)}%` : '—';
  if (!cpu?.samples.length || !plot || !statistics) return <section className="resource-empty"><h2>没有当前录制的 CPU 数据</h2><p>data/cpu 中的 CSV 会随文件夹自动加载，按设备 epoch_s 对齐传感器时间。</p></section>;
  const columns = CPU_PHASES.filter(phase => phase.id !== 'unknown' || statistics.counts.unknown > 0);
  return <section className="resource-view" aria-label="CPU 分阶段分析" data-plot-theme={props.theme}>
    <div className="resource-summary"><span><strong>{cpu.cores} 核 · 满载 {cpu.cores * 100}%</strong><small>单核满载 100% · {cpu.samples.length.toLocaleString()} 个采样</small></span>
      <span>应用 CPU <b>{value(current?.processCpu)}</b></span><span>系统 CPU <b>{value(current?.systemCpu)}</b></span>
      <span>当前阶段 <b>{CPU_PHASES.find(phase => phase.id === activePhase?.mode)?.label ?? '状态未知'}</b></span></div>
    <div className="resource-analysis">
      <div className="resource-chart">
        <PlotChart plot={plot} duration={duration} {...props} window={window} onWindowChange={setWindow} follow={follow} onFollowChange={setFollow} />
        <div className="cpu-phase-legend" aria-label="阶段背景颜色">{columns.map(phase => <span key={phase.id} style={{ '--phase-color': `var(--phase-${phase.id})` } as CSSProperties}><i />{phase.label}</span>)}</div>
        <div className="resource-chart-hint">滚轮缩放 · 点击曲线或事件标签跳转 · 密集标签悬停查看全部事件</div>
        <details className="cpu-events"><summary>开关事件 · {annotations.markers.length}</summary><div>{annotations.markers.map((marker, index) => <button key={index} type="button" title={marker.detail} onClick={() => props.onSeek(marker.seconds)}><time>{formatTime(marker.seconds, true)}</time>{marker.label}</button>)}{!annotations.markers.length && <span>app.log 中没有录制范围内的明确开关事件</span>}</div></details>
      </div>
      <section className="cpu-statistics" aria-label="各模块分阶段 CPU 统计">
        <header><div><h2>各模块 CPU 占用</h2><p>完整录制 · 单核 100% · 按全程平均降序</p></div><select aria-label="CPU 统计方式" value={statistic} onChange={event => setStatistic(event.target.value as 'mean' | 'peak')}><option value="mean">平均 CPU</option><option value="peak">峰值 CPU</option></select></header>
        <div className="cpu-table-scroll"><table><thead><tr><th scope="col">模块 / 线程名</th>{columns.map(phase => <th key={phase.id} scope="col" style={{ '--phase-color': `var(--phase-${phase.id})` } as CSSProperties}><span>{phase.id === 'idle' ? <>无建图<br />无定位</> : phase.label}</span><small>{statistics.counts[phase.id].toLocaleString()} 采样</small></th>)}</tr></thead>
          <tbody>{statistics.rows.map((row, index) => <tr key={row.id} className={index < 2 ? 'cpu-total-row' : undefined}><th scope="row" title={row.id.startsWith('module:') ? row.id.slice(7) : row.label}>{row.label}</th>{columns.map(phase => {
            const cell = row.cells[phase.id];
            return <td key={phase.id} title={cell.count ? `平均 ${cell.mean.toFixed(3)}% · 峰值 ${cell.peak.toFixed(3)}% · ${cell.count} 个有效采样` : '此阶段没有该模块的有效采样'}>{value(cell[statistic])}</td>;
          })}</tr>)}</tbody></table></div>
        <details className="cpu-statistics-note"><summary>统计说明 · {statistic === 'mean' ? '有效采样平均' : '有效采样峰值'} · 全部时段</summary><p>“无建图 / 无定位”表示两者均关闭。导航包含规划，结束后恢复定位。定位丢失仍归入定位阶段。</p><p>{statistic === 'mean' ? '平均值为该阶段有效采样的算术平均；' : '峰值为该阶段有效采样的最大值；'}“—”表示无数据。统计覆盖完整录制，不随曲线缩放变化。</p>{!cpu.modules.length && <p className="cpu-missing-modules">这是旧版 CPU 日志，未记录各模块占用。使用新版 record_app_cpu.sh 重新录制后即可显示模块行。</p>}</details>
        {!cpu.modules.length && <p className="cpu-missing-modules cpu-legacy-note">旧版日志没有模块列，模块统计需使用新版脚本录制。</p>}
      </section>
    </div>
  </section>;
}

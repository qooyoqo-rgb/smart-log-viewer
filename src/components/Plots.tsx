import { Activity, Crosshair, Eye, EyeOff, RotateCcw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent } from 'react';
import type { Recording, Theme } from '../domain';
import { buildPlotData, layoutPlotMarkers, minMaxBuckets, nearestPlotIndex, zoomPlotWindow } from '../lib/plot-data';
import type { PlotData, PlotPage } from '../lib/plot-data';
import { formatTime, secondsBetween } from '../lib/time';
import './plots.css';

type PlotGridProps = {
  recording: Recording;
  currentSeconds: number;
  window: [number, number];
  onWindowChange: (window: [number, number]) => void;
  onSeek: (seconds: number) => void;
  theme: Theme;
  page: PlotPage;
  follow: boolean;
  onFollowChange: (value: boolean) => void;
};
type ChartProps = Omit<PlotGridProps, 'recording' | 'page'> & { plot: PlotData; duration: number; compact?: boolean };
type Hover = { seconds: number; x: number; y: number };
const DEFAULT_INSET = { left: 68, right: 20, top: 18, bottom: 35 };

function scalarLabel(value: number): string {
  if (!Number.isFinite(value)) return '不可用';
  const absolute = Math.abs(value);
  return absolute > 0 && (absolute < 0.001 || absolute >= 10000)
    ? value.toExponential(2)
    : String(Number(value.toFixed(4)));
}

function axisLabel(value: number): string {
  const absolute = Math.abs(value);
  return absolute >= 1000 && absolute < 1e6 ? String(Math.round(value)) : absolute >= 10 && absolute < 1000 ? String(Number(value.toFixed(2))) : scalarLabel(value);
}

export function PlotChart({ plot, duration, currentSeconds, window, onWindowChange, onSeek, theme, follow, onFollowChange, compact = false }: ChartProps) {
  const annotated = !!plot.markers?.length || !!plot.bands?.length;
  const INSET = plot.markers?.length ? { ...DEFAULT_INSET, top: 64 } : compact ? { left: 48, right: 12, top: 12, bottom: 28 } : DEFAULT_INSET;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0, dpr: 1 });
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [hover, setHover] = useState<Hover | null>(null);
  const graphWidth = Math.max(1, size.width - INSET.left - INSET.right);
  const graphHeight = Math.max(1, size.height - INSET.top - INSET.bottom);
  const span = Math.max(window[1] - window[0], 0.000001);
  const renderedSeries = useMemo(() => plot.series.filter(series => !hidden.has(series.id)).map(series => ({
    ...series, points: minMaxBuckets(plot.times, series.values, window, graphWidth),
  })), [plot, hidden, window, graphWidth]);
  const overlapsData = plot.times.length > 0 && plot.times[0] <= window[1] && plot.times[plot.times.length - 1] >= window[0];
  const hasValues = overlapsData && renderedSeries.some(series => series.points.some(point => Number.isFinite(point.value)));
  const hoverIndex = hover ? nearestPlotIndex(plot.times, hover.seconds) : -1;
  const markerGroups = useMemo(() => layoutPlotMarkers(plot.markers ?? [], window, graphWidth), [plot.markers, window, graphWidth]);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const update = () => {
      const { width, height } = body.getBoundingClientRect();
      setSize({ width, height, dpr: globalThis.devicePixelRatio || 1 });
    };
    const observer = new ResizeObserver(update);
    observer.observe(body);
    globalThis.addEventListener('resize', update);
    update();
    return () => {
      observer.disconnect();
      globalThis.removeEventListener('resize', update);
    };
  }, []);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const wheel = (event: WheelEvent) => {
      const bounds = body.getBoundingClientRect();
      const x = event.clientX - bounds.left;
      const y = event.clientY - bounds.top;
      if (x < INSET.left || x > bounds.width - INSET.right || y < INSET.top || y > bounds.height - INSET.bottom) return;
      event.preventDefault();
      const seconds = window[0] + (x - INSET.left) / graphWidth * span;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1);
      onFollowChange(false);
      onWindowChange(zoomPlotWindow(window, seconds, Math.exp(Math.max(-1, Math.min(1, delta * 0.002))), duration));
      setHover(null);
    };
    body.addEventListener('wheel', wheel, { passive: false });
    return () => body.removeEventListener('wheel', wheel);
  }, [duration, graphWidth, onFollowChange, onWindowChange, span, window]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const body = bodyRef.current;
    if (!canvas || !body || !size.width || !size.height) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    canvas.width = Math.round(size.width * size.dpr);
    canvas.height = Math.round(size.height * size.dpr);
    context.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
    context.clearRect(0, 0, size.width, size.height);
    const styles = getComputedStyle(body);
    const grid = styles.getPropertyValue('--grid').trim() || styles.getPropertyValue('--border').trim();
    const muted = styles.getPropertyValue('--muted').trim();
    const accent = styles.getPropertyValue('--accent').trim();
    let min = Infinity;
    let max = -Infinity;
    for (const series of renderedSeries) {
      for (const point of series.points) {
        if (Number.isFinite(point.value)) {
          min = Math.min(min, point.value);
          max = Math.max(max, point.value);
        }
      }
    }
    if (!Number.isFinite(min)) { min = -1; max = 1; }
    const padding = max === min ? Math.max(Math.abs(min) * 0.08, 0.1) : (max - min) * 0.12;
    min -= padding;
    max += padding;
    if (plot.yRange) [min, max] = plot.yRange;
    const xFor = (seconds: number) => INSET.left + (seconds - window[0]) / span * graphWidth;
    const yFor = (value: number) => INSET.top + (max - value) / (max - min) * graphHeight;
    context.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
    context.lineWidth = 1;
    for (const band of plot.bands ?? []) {
      if (band.end <= window[0] || band.start >= window[1]) continue;
      context.fillStyle = styles.getPropertyValue(`--phase-${band.tone}`).trim();
      context.globalAlpha = 0.12;
      const left = xFor(Math.max(window[0], band.start));
      context.fillRect(left, INSET.top, xFor(Math.min(window[1], band.end)) - left, graphHeight);
    }
    context.globalAlpha = 1;
    for (let tick = 0; tick <= 4; tick++) {
      const fraction = tick / 4;
      const y = INSET.top + fraction * graphHeight;
      context.strokeStyle = grid;
      context.beginPath();
      context.moveTo(INSET.left, Math.round(y) + 0.5);
      context.lineTo(INSET.left + graphWidth, Math.round(y) + 0.5);
      context.stroke();
      context.fillStyle = muted;
      context.textAlign = 'right';
      context.textBaseline = 'middle';
      context.fillText(axisLabel(max - fraction * (max - min)), INSET.left - 9, y);
    }
    const labelWidth = Math.max(...[window[0], window[1]].map(time => context.measureText(formatTime(time, span < 20)).width));
    const timeIntervals = Math.max(1, Math.min(4, Math.floor(graphWidth / (labelWidth * 1.5 + 16))));
    for (let tick = 0; tick <= timeIntervals; tick++) {
      const fraction = tick / timeIntervals;
      const x = INSET.left + fraction * graphWidth;
      context.strokeStyle = grid;
      context.beginPath();
      context.moveTo(Math.round(x) + 0.5, INSET.top);
      context.lineTo(Math.round(x) + 0.5, INSET.top + graphHeight);
      context.stroke();
      context.fillStyle = muted;
      context.textAlign = tick === 0 ? 'left' : tick === timeIntervals ? 'right' : 'center';
      context.textBaseline = 'top';
      context.fillText(formatTime(window[0] + fraction * span, span < 20), x, INSET.top + graphHeight + 11);
    }
    context.save();
    context.beginPath();
    context.rect(INSET.left, INSET.top, graphWidth, graphHeight);
    context.clip();
    for (const marker of plot.markers ?? []) {
      if (marker.seconds < window[0] || marker.seconds > window[1]) continue;
      context.strokeStyle = styles.getPropertyValue(`--phase-${marker.tone}`).trim();
      context.globalAlpha = 0.55;
      context.setLineDash([3, 4]);
      context.beginPath();
      context.moveTo(xFor(marker.seconds), INSET.top);
      context.lineTo(xFor(marker.seconds), INSET.top + graphHeight);
      context.stroke();
    }
    context.globalAlpha = 1;
    context.setLineDash([]);
    for (const series of renderedSeries) {
      context.strokeStyle = styles.getPropertyValue(series.color).trim();
      context.fillStyle = context.strokeStyle;
      context.lineWidth = 1.4;
      context.lineJoin = 'round';
      context.beginPath();
      let connected = false;
      for (const point of series.points) {
        if (!Number.isFinite(point.value)) { connected = false; continue; }
        const x = xFor(point.time);
        const y = yFor(point.value);
        if (connected) context.lineTo(x, y);
        else context.moveTo(x, y);
        connected = true;
      }
      context.stroke();
      if (series.points.length === 1 && Number.isFinite(series.points[0].value)) {
        context.beginPath();
        context.arc(xFor(series.points[0].time), yFor(series.points[0].value), 2.5, 0, Math.PI * 2);
        context.fill();
      }
    }
    if (currentSeconds >= window[0] && currentSeconds <= window[1]) {
      const selectedX = xFor(currentSeconds);
      context.strokeStyle = accent;
      context.lineWidth = 1.2;
      context.beginPath();
      context.moveTo(selectedX, INSET.top);
      context.lineTo(selectedX, INSET.top + graphHeight);
      context.stroke();
      context.fillStyle = accent;
      context.beginPath();
      context.moveTo(selectedX - 4, INSET.top);
      context.lineTo(selectedX + 4, INSET.top);
      context.lineTo(selectedX, INSET.top + 5);
      context.fill();
    }
    if (hover) {
      context.setLineDash([3, 4]);
      context.strokeStyle = muted;
      context.lineWidth = 1;
      context.beginPath();
      context.moveTo(xFor(hover.seconds), INSET.top);
      context.lineTo(xFor(hover.seconds), INSET.top + graphHeight);
      context.stroke();
      context.setLineDash([]);
      for (const series of renderedSeries) {
        const value = series.values[hoverIndex];
        if (!Number.isFinite(value)) continue;
        context.fillStyle = styles.getPropertyValue(series.color).trim();
        context.beginPath();
        context.arc(xFor(plot.times[hoverIndex]), yFor(value), 3, 0, Math.PI * 2);
        context.fill();
      }
    }
    context.restore();
  }, [currentSeconds, graphHeight, graphWidth, hover, hoverIndex, plot, renderedSeries, size, span, theme, window]);

  const pointerPosition = (event: PointerEvent<HTMLCanvasElement>): Hover | null => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    if (x < INSET.left || x > size.width - INSET.right || y < INSET.top || y > size.height - INSET.bottom) return null;
    return { x, y, seconds: window[0] + (x - INSET.left) / graphWidth * span };
  };

  const legend = (<div className="plot-legend" aria-label="数据序列">
        {plot.series.map(series => <button key={series.id} type="button" className={`plot-legend-item${hidden.has(series.id) ? ' is-hidden' : ''}`} style={{ '--series-color': `var(${series.color})` } as CSSProperties} aria-pressed={!hidden.has(series.id)} aria-label={`${hidden.has(series.id) ? '显示' : '隐藏'} ${series.path}`} title={`${hidden.has(series.id) ? '显示' : '隐藏'} ${series.path}`} onClick={() => setHidden(previous => {
          const next = new Set(previous);
          if (next.has(series.id)) next.delete(series.id); else next.add(series.id);
          return next;
        })}><span className="plot-legend-line" /><span>{series.path}</span>{hidden.has(series.id) ? <EyeOff size={16} /> : <Eye size={16} />}</button>)}
      </div>);

  return <section className={`plot-card${compact ? ' plot-compact' : ''}${annotated ? ' plot-annotated' : ''}`} aria-label={`${plot.title}图表`}>
    <header className="plot-toolbar">
      <span className="plot-heading"><Activity size={16} aria-hidden="true" /><strong title={plot.title}>{plot.title}</strong><span className="plot-unit">{plot.unit}</span>{plot.derived && <span className="plot-derived" title="由记录的姿态四元数计算">四元数派生</span>}</span>
      <span className="plot-tools">
        <button type="button" className={follow ? 'is-active' : ''} aria-label={follow ? '关闭跟随播放' : '跟随播放'} title={follow ? '关闭跟随播放' : '跟随播放'} aria-pressed={follow} onClick={() => onFollowChange(!follow)}><Crosshair size={16} /></button>
        <button type="button" aria-label="重置为完整时间范围" title="重置为完整时间范围" onClick={() => { onFollowChange(false); onWindowChange([0, duration > 0 ? duration : 0.001]); setHover(null); }}><RotateCcw size={16} /></button>
      </span>
    </header>
    <div className="plot-body" ref={bodyRef}>
      <canvas ref={canvasRef} className="plot-canvas" aria-label={`${plot.title}，滚轮缩放，点击定位时间`} onPointerMove={event => setHover(pointerPosition(event))} onPointerLeave={() => setHover(null)} onClick={event => {
        const bounds = event.currentTarget.getBoundingClientRect();
        const x = event.clientX - bounds.left;
        const y = event.clientY - bounds.top;
        if (x >= INSET.left && x <= size.width - INSET.right && y >= INSET.top && y <= size.height - INSET.bottom) onSeek(Math.max(0, Math.min(duration, window[0] + (x - INSET.left) / graphWidth * span)));
      }} />
      {markerGroups.map((group, index) => <button key={index} type="button" className="plot-event-tag"
        style={{ left: INSET.left + group.left, top: 5 + group.lane * 25, width: group.width, '--event-color': `var(--phase-${group.markers[0].tone})` } as CSSProperties}
        title={group.markers.map(marker => `${formatTime(marker.seconds, true)} ${marker.label}\n${marker.detail ?? ''}`).join('\n\n')}
        aria-label={group.markers.map(marker => `${marker.label} ${formatTime(marker.seconds, true)}`).join('，')}
        onClick={() => onSeek(group.markers[0].seconds)}>{group.markers[0].label}{group.markers.length > 1 ? ` +${group.markers.length - 1}` : ''}</button>)}
      {!annotated && legend}
      {!hasValues && <div className="plot-empty">{hidden.size === plot.series.length ? '所有序列已隐藏' : plot.times.length ? '此时间范围无可用数据' : '记录中没有该传感器数据'}</div>}
      {hover && hoverIndex >= 0 && <div className="plot-tooltip" style={{ left: Math.max(INSET.left, Math.min(hover.x + 14, size.width - Math.min(350, size.width - 80) - 12)), top: hover.y > size.height / 2 ? 14 : undefined, bottom: hover.y > size.height / 2 ? undefined : 42 }}>
        <div className="plot-tooltip-time">{formatTime(plot.times[hoverIndex], true)}<span>t = {plot.times[hoverIndex].toFixed(6)} s</span></div>
        {plot.bands?.filter(band => hover.seconds >= band.start && hover.seconds < band.end).map((band, index) => <div key={index} className="plot-tooltip-phase">阶段：{band.label}</div>)}
        {plot.series.filter(series => !hidden.has(series.id)).map(series => <div className="plot-tooltip-row" key={series.id} style={{ color: `var(${series.color})` }}><span title={series.path}>{series.path}</span><strong>{scalarLabel(series.values[hoverIndex])}<small>{Number.isFinite(series.values[hoverIndex]) ? plot.unit : ''}</small></strong></div>)}
      </div>}
    </div>
    {annotated && <div className="plot-annotated-legend">{legend}</div>}
  </section>;
}

export function PlotGrid(props: PlotGridProps) {
  const plots = useMemo(() => buildPlotData(props.recording, props.page), [props.recording, props.page]);
  const duration = Math.max(0, secondsBetween(props.recording.endNs, props.recording.startNs));
  return <div className={`plot-grid plot-grid-${props.page}`} data-plot-theme={props.theme}>
    {plots.map(plot => <PlotChart key={plot.id} plot={plot} duration={duration} currentSeconds={props.currentSeconds} window={props.window} onWindowChange={props.onWindowChange} onSeek={props.onSeek} theme={props.theme} follow={props.follow} onFollowChange={props.onFollowChange} />)}
  </div>;
}

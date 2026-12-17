import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Crosshair, Eye, EyeOff, Maximize, Minus, Plus, RectangleHorizontal, RotateCcw, Info, Map as MapIcon } from 'lucide-react';
import type { CurrentScans, ScanChannel, MapChoice, MapPackage, MappingTrajectory, Pose, Recording, RobotConfig, ScanFrame, Theme, TimelineEvent, TimelinePhase } from '../domain';
import { findTransform, transformPoint, transformsAt, yawOf } from '../lib/geometry';
import { formatTimestamp, secondsBetween } from '../lib/time';

import { cpuPhaseSegments } from '../lib/cpu-analysis';
import { trajectoryStroke, currentLocalization, sessionTrajectories, trajectoryPose, scanMapPose } from '../lib/session-trajectory';
import { canShowMap } from '../lib/session-map';
import { ConfidencePlot } from './ConfidencePlot';
import { phaseAt } from '../io/events';

type Props = { page: 'lidar' | 'map'; recording: Recording; timeNs: bigint; scans: CurrentScans; robot: RobotConfig; maps: MapPackage | null; mapChoice: MapChoice; onMapChoice: (choice: MapChoice) => void; theme: Theme; phases: TimelinePhase[]; events: TimelineEvent[]; mapping: MappingTrajectory[]; logOffsetNs?: bigint; onSeek: (seconds: number) => void };
type Camera = { x: number; y: number; scale: number };
const scanColors = { left: '#ff615e', right: '#39d78c', undistorted: '#3388ff' };
const scanLabels = { left: '/scan_left', right: '/scan_right', undistorted: '去畸变合并点云' };
const scanNames = { left: '左雷达', right: '右雷达', undistorted: '去畸变合并点云' };
const scanChannels = ['left', 'right', 'undistorted'] as const;
const statusLabels: Record<number, string> = { [-1]: '未定位', 0: '定位正常', 1: '定位欠佳', 2: '定位丢失', 3: '定位良好' };

function ToolButton({ children, active, onClick, title }: { children: React.ReactNode; active?: boolean; onClick: () => void; title: string }) {
  return <button className={`tool-button ${active ? 'is-active' : ''}`} onClick={onClick} title={title} aria-label={title} aria-pressed={active}>{children}</button>;
}

export function SpatialView({ page, recording, timeNs, scans, robot, maps, mapChoice, onMapChoice, theme, phases, events, mapping, logOffsetNs, onSeek }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const holderRef = useRef<HTMLDivElement>(null);
  const drawRef = useRef<() => void>(() => {});
  const sizeRef = useRef({ width: 1000, height: 600 });
  const [camera, setCamera] = useState<Camera>({ x: 0.5, y: 0, scale: 50 });
  const [follow, setFollow] = useState(true);
  const [showBody, setShowBody] = useState(true);
  const [showTrajectory, setShowTrajectory] = useState({ mapping: true, localization: true });
  const [visible, setVisible] = useState({ left: true, right: true, undistorted: true });
  const dragging = useRef<{ x: number; y: number } | null>(null);
  const phase = phaseAt(phases, timeNs);
  const paths = useMemo(() => sessionTrajectories(recording, phases, mapping), [recording, phases, mapping]);
  const strokes = useMemo(() => {
    const navigation = cpuPhaseSegments(recording, events).filter(span => span.mode === 'navigation');
    return new Map(paths.map(path => [path, trajectoryStroke(path, navigation)]));
  }, [paths, recording, events]);
  const activePath = paths.find(path => path.session === phase?.session && path.kind === (phase?.mode === 'mapping' ? 'mapping' : 'localization'));
  const current = currentLocalization(recording, phase, timeNs);
  const mappingPose = phase?.mode === 'mapping' ? trajectoryPose(activePath, timeNs) : null;
  const activePose = mappingPose?.pose ?? current?.pose ?? null;
  const reference = phase?.mode === 'mapping' && !!activePath?.reference;
  const mapMatches = !!phase?.mapId && phase.mapId === maps?.name;
  const viewMapId = phase?.mapId;
  const shownPaths = paths.filter(path => (viewMapId ? path.mapId === viewMapId : path.session === phase?.session) && (!path.reference || path.session === phase?.session));
  const mapAllowed = canShowMap(phase, current, !reference && !!activePath?.points.length);
  const showMap = mapAllowed && mapMatches;
  const raster = showMap && mapChoice !== 'none' ? maps?.[mapChoice] ?? null : null;
  const hasConfidence = useMemo(() => recording.localization.some(sample => Number.isFinite(sample.score)), [recording]);
  const aligned = useMemo(() => {
    const result: { side: ScanChannel; frame: ScanFrame; pose: Pose | null; worldPose: Pose | null }[] = [];
    for (const side of scanChannels) {
      const frame = scans[side];
      if (frame && secondsBetween(timeNs, frame.timeNs) <= 1 && frame.timeNs <= timeNs) result.push({ side, frame, pose: findTransform('BASE_LINK', frame.frameId, transformsAt(recording, robot, frame.timeNs)), worldPose: page === 'map' ? scanMapPose(phases, paths, frame.timeNs, timeNs) : null });
    }
    return result;
  }, [scans, timeNs, recording, robot, page, phases, paths]);

  const image = useMemo(() => {
    if (!raster) return null;
    const result = document.createElement('canvas');
    result.width = raster.width;
    result.height = raster.height;
    const context = result.getContext('2d')!;
    const pixels = context.createImageData(raster.width, raster.height);
    const dark = theme === 'dark';
    for (let i = 0; i < raster.pixels.length; i++) {
      const raw = raster.pixels[i];
      const value = raster.negate ? 255 - raw : raw;
      const occupancy = 1 - value / 255;
      const unknown = occupancy >= raster.freeThreshold && occupancy <= raster.occupiedThreshold;
      const gray = unknown ? (dark ? 35 : 220) : dark ? Math.round(205 - value * .66) : Math.round(25 + value * .88);
      pixels.data[i * 4] = gray;
      pixels.data[i * 4 + 1] = gray + (dark && unknown ? 4 : 0);
      pixels.data[i * 4 + 2] = gray + (dark && unknown ? 9 : 0);
      pixels.data[i * 4 + 3] = 255;
    }
    context.putImageData(pixels, 0, 0);
    return result;
  }, [raster, theme]);

  function fit() {
    const { width, height } = sizeRef.current;
    setFollow(false);
    if (page === 'map' && raster && mapMatches && !reference) {
      const [x, y, angle] = raster.origin;
      const w = raster.width * raster.resolution, h = raster.height * raster.resolution;
      const corners = [[0, 0], [w, 0], [0, h], [w, h]].map(([cx, cy]) => [x + Math.cos(angle) * cx - Math.sin(angle) * cy, y + Math.sin(angle) * cx + Math.cos(angle) * cy]);
      const xs = corners.map(p => p[0]), ys = corners.map(p => p[1]);
      setCamera({ x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2, scale: Math.max(2, Math.min((width - 180) / (Math.max(...xs) - Math.min(...xs)), (height - 100) / (Math.max(...ys) - Math.min(...ys)))) });
    } else if (page === 'map') {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const path of shownPaths) for (const point of path.points) {
        if (point.timeNs > timeNs) break;
        const [x, y] = point.pose.position;
        minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      }
      if (Number.isFinite(minX)) setCamera({ x: (minX + maxX) / 2, y: (minY + maxY) / 2, scale: Math.max(.3, Math.min((width - 180) / Math.max(4, maxX - minX), (height - 100) / Math.max(4, maxY - minY))) });
    } else setCamera({ x: .5, y: 0, scale: Math.max(12, Math.min(width / 22, height / 17)) });
  }

  useEffect(() => { fit(); }, [page, raster]);

  drawRef.current = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext('2d')!;
    const { width, height } = sizeRef.current;
    const styles = getComputedStyle(document.documentElement);
    const color = (name: string) => styles.getPropertyValue(name).trim();
    const centerX = follow ? (page === 'map' ? activePose?.position[0] ?? camera.x : .5) : camera.x;
    const centerY = follow ? (page === 'map' ? activePose?.position[1] ?? camera.y : 0) : camera.y;
    const sx = (x: number) => width / 2 + (x - centerX) * camera.scale;
    const sy = (y: number) => height / 2 - (y - centerY) * camera.scale;
    context.clearRect(0, 0, width, height);
    context.fillStyle = color('--canvas');
    context.fillRect(0, 0, width, height);
    const gridStep = 10 ** Math.floor(Math.log10(70 / camera.scale));
    context.lineWidth = 1;
    context.strokeStyle = color('--grid');
    context.beginPath();
    for (let x = Math.floor((centerX - width / camera.scale / 2) / gridStep) * gridStep; x < centerX + width / camera.scale / 2; x += gridStep) { context.moveTo(sx(x), 0); context.lineTo(sx(x), height); }
    for (let y = Math.floor((centerY - height / camera.scale / 2) / gridStep) * gridStep; y < centerY + height / camera.scale / 2; y += gridStep) { context.moveTo(0, sy(y)); context.lineTo(width, sy(y)); }
    context.stroke();
    if (page === 'map' && image && raster && mapMatches && !reference) {
      context.save();
      context.translate(sx(raster.origin[0]), sy(raster.origin[1]));
      context.rotate(-raster.origin[2]);
      context.scale(camera.scale * raster.resolution, camera.scale * raster.resolution);
      context.imageSmoothingEnabled = false;
      context.drawImage(image, 0, -raster.height);
      context.restore();
    }
    if (page === 'map') for (const path of shownPaths) {
      if (!showTrajectory[path.kind]) continue;
      const baseColor = path.kind === 'mapping' ? '#e4ad58' : color('--trajectory');
      context.strokeStyle = baseColor;
      context.lineWidth = 2;
      context.setLineDash(path.reference ? [5, 4] : []);
      context.beginPath();
      let navigating = false;
      const points = strokes.get(path)!;
      for (let i = 0; i < points.length; i++) {
        const point = points[i];
        if (point.timeNs > timeNs) break;
        if (point.navigating !== navigating) {
          context.stroke();
          context.beginPath();
          navigating = point.navigating;
          context.strokeStyle = navigating ? color('--navigation-trajectory') : baseColor;
          if (!point.move) context.moveTo(sx(points[i - 1].x), sy(points[i - 1].y));
        }
        if (point.move) context.moveTo(sx(point.x), sy(point.y));
        else context.lineTo(sx(point.x), sy(point.y));
      }
      if (path === activePath && mappingPose) context.lineTo(sx(mappingPose.pose.position[0]), sy(mappingPose.pose.position[1]));
      context.stroke(); context.setLineDash([]);
    }
    if (page === 'lidar' || page === 'map') {
      for (const { side, frame, pose, worldPose } of aligned) {
        if (!visible[side] || !pose || (page === 'map' && !worldPose)) continue;
        context.fillStyle = scanColors[side];
        for (let i = 0; i < frame.points.length; i += 3) {
          const bodyPoint = transformPoint(pose, [frame.points[i], frame.points[i + 1], frame.points[i + 2]]);
          const point = worldPose ? transformPoint(worldPose, bodyPoint) : bodyPoint;
          if (point.every(Number.isFinite)) context.fillRect(sx(point[0]) - 1.3, sy(point[1]) - 1.3, 2.6, 2.6);
        }
      }
    }
    const bodyPose: Pose | null = page === 'lidar' ? { position: [0, 0, 0], orientation: [0, 0, 0, 1] } : activePose;
    if (bodyPose) {
      context.save();
      context.translate(sx(bodyPose.position[0]), sy(bodyPose.position[1]));
      context.rotate(-yawOf(bodyPose.orientation));
      const { front, rear, halfWidth } = robot.footprint;
      if (showBody) {
        context.fillStyle = theme === 'dark' ? 'rgba(210,225,238,.12)' : 'rgba(30,50,70,.09)';
        context.strokeStyle = color('--text');
        context.lineWidth = 1.4;
        context.fillRect(-rear * camera.scale, -halfWidth * camera.scale, (front + rear) * camera.scale, halfWidth * 2 * camera.scale);
        context.strokeRect(-rear * camera.scale, -halfWidth * camera.scale, (front + rear) * camera.scale, halfWidth * 2 * camera.scale);
      }
      context.fillStyle = phase?.mode === 'mapping' ? '#e4ad58' : color('--trajectory');
      context.beginPath();
      const arrow = Math.max(5, Math.min(12, camera.scale * .18));
      context.moveTo(arrow, 0); context.lineTo(-arrow * .7, -arrow * .6); context.lineTo(-arrow * .25, 0); context.lineTo(-arrow * .7, arrow * .6); context.closePath(); context.fill();
      context.restore();
    }
    context.strokeStyle = color('--text'); context.fillStyle = color('--text'); context.lineWidth = 1.3; context.font = '12px ui-monospace, monospace';
    context.beginPath(); context.moveTo(28, height - 30); context.lineTo(64, height - 30); context.moveTo(28, height - 30); context.lineTo(28, height - 66); context.stroke();
    context.fillText('x', 69, height - 27); context.fillText('y', 24, height - 73);
    const scaleM = 10 ** Math.floor(Math.log10(100 / camera.scale));
    const scalePx = scaleM * camera.scale;
    context.beginPath(); context.moveTo(width - 32 - scalePx, height - 29); context.lineTo(width - 32, height - 29); context.moveTo(width - 32 - scalePx, height - 33); context.lineTo(width - 32 - scalePx, height - 25); context.moveTo(width - 32, height - 33); context.lineTo(width - 32, height - 25); context.stroke();
    context.fillText(`${scaleM} m`, width - 32 - scalePx / 2 - 10, height - 41);
  };

  useLayoutEffect(() => {
    const holder = holderRef.current!, canvas = canvasRef.current!;
    const observer = new ResizeObserver(() => {
      const rect = holder.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
      sizeRef.current = { width: rect.width, height: rect.height };
      canvas.width = Math.round(rect.width * dpr); canvas.height = Math.round(rect.height * dpr);
      canvas.getContext('2d')!.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawRef.current();
    });
    observer.observe(holder);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => { drawRef.current(); });
  useEffect(() => {
    const canvas = canvasRef.current!;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const factor = Math.exp(-event.deltaY * .0015);
      setCamera(old => {
        const scale = Math.max(.3, Math.min(1000, old.scale * factor));
        const x = follow ? (page === 'map' ? activePose?.position[0] ?? old.x : .5) : old.x;
        const y = follow ? (page === 'map' ? activePose?.position[1] ?? old.y : 0) : old.y;
        const dx = event.clientX - rect.left - rect.width / 2, dy = event.clientY - rect.top - rect.height / 2;
        return { x: x + dx / old.scale - dx / scale, y: y - dy / old.scale + dy / scale, scale };
      });
      setFollow(false);
    };
    canvas.addEventListener('wheel', wheel, { passive: false });
    return () => canvas.removeEventListener('wheel', wheel);
  }, [follow, page, activePose]);

  return <section className="spatial-view" aria-label={page === 'lidar' ? '雷达点云视图' : '地图与定位视图'}>
    <div className="spatial-toolbar">
      <div className="panel-title">{page === 'lidar' ? '2D 雷达点云' : '地图与定位'}<span className="panel-subtitle">{page === 'lidar' ? '原始 / 去畸变点云 · BASE_LINK' : phase?.mapId ? `地图 ${phase.mapId}${maps ? ' · 已匹配' : ' · 未导入'}` : '地图未记录'}</span></div>
      <div className="toolbar-actions">
        <ToolButton title={`车身轮廓 · ${robot.footprint.source}`} active={showBody} onClick={() => setShowBody(!showBody)}><RectangleHorizontal size={17} /><span>车身轮廓</span></ToolButton>
        <ToolButton title="跟随车身" active={follow} onClick={() => setFollow(!follow)}><Crosshair size={17} /><span>跟随车身</span></ToolButton>
        <ToolButton title={page === 'map' ? '适应地图' : '复位视角'} onClick={fit}>{page === 'map' ? <Maximize size={16} /> : <RotateCcw size={16} />}<span>{page === 'map' ? '适应地图' : '复位视角'}</span></ToolButton>
        <ToolButton title="放大" onClick={() => setCamera(c => ({ ...c, scale: Math.min(1000, c.scale * 1.3) }))}><Plus size={17} /></ToolButton>
        <ToolButton title="缩小" onClick={() => setCamera(c => ({ ...c, scale: Math.max(.3, c.scale / 1.3) }))}><Minus size={17} /></ToolButton>
        {page === 'map' && <label className="map-select"><MapIcon size={15} /><select aria-label="地图类型" value={mapChoice} onChange={e => onMapChoice(e.target.value as MapChoice)}><option value="localization">定位地图</option><option value="obstacle">障碍物地图</option><option value="none">无</option></select></label>}
      </div>
    </div>
    <div className="spatial-canvas" ref={holderRef}>
      <canvas ref={canvasRef} aria-label={page === 'lidar' ? '红色左雷达、绿色右雷达、蓝色去畸变合并点云画布，可拖动和滚轮缩放' : '地图、绿色定位轨迹、红色导航段与蓝色去畸变合并点云画布，可拖动和滚轮缩放'} onPointerDown={e => { dragging.current = { x: e.clientX, y: e.clientY }; e.currentTarget.setPointerCapture(e.pointerId); setFollow(false); }} onPointerMove={e => { if (dragging.current) { const dx = e.clientX - dragging.current.x, dy = e.clientY - dragging.current.y; dragging.current = { x: e.clientX, y: e.clientY }; setCamera(c => ({ ...c, x: c.x - dx / c.scale, y: c.y + dy / c.scale })); } }} onPointerUp={() => { dragging.current = null; }} onPointerCancel={() => { dragging.current = null; }} />
      <div className="floating-layer">
        {scanChannels.map(side => <button key={side} onClick={() => setVisible(v => ({ ...v, [side]: !v[side] }))} aria-label={`${visible[side] ? '隐藏' : '显示'}${scanNames[side]}`} aria-pressed={visible[side]} className={!visible[side] ? 'is-muted' : ''}><i style={{ background: scanColors[side] }} /><span>{scanLabels[side]}</span>{visible[side] ? <Eye size={16} /> : <EyeOff size={16} />}<small>{scans[side] && secondsBetween(timeNs, scans[side]!.timeNs) <= 1 ? `${scans[side]!.points.length / 3} 点` : '无当前帧'}</small></button>)}{page === 'map' && (['mapping', 'localization'] as const).map(kind => <button key={kind} onClick={() => setShowTrajectory(value => ({ ...value, [kind]: !value[kind] }))} aria-label={`${kind === 'mapping' ? '建图' : '定位'}轨迹可见性`} aria-pressed={showTrajectory[kind]}><i style={{ background: kind === 'mapping' ? '#e4ad58' : 'var(--trajectory)' }} /><span>{kind === 'mapping' ? '建图轨迹' : <>定位轨迹<span className="navigation-key">导航</span></>}</span>{showTrajectory[kind] ? <Eye size={16} /> : <EyeOff size={16} />}</button>)}
      </div>
      {page === 'map' && <div className={`map-inspection${hasConfidence ? ' has-confidence' : ''}`}>
      {activePose && <aside className="pose-inspector"><h3>当前位姿 <span className={`status-badge status-${current?.status ?? 0}`}>{phase?.mode === 'mapping' ? '建图中' : statusLabels[current?.status ?? -1]}</span></h3><div className="pose-fields">{[['X', `${activePose.position[0].toFixed(3)} m`], ['Y', `${activePose.position[1].toFixed(3)} m`], ['Yaw', `${(yawOf(activePose.orientation) * 180 / Math.PI).toFixed(1)}°`], ['来源', phase?.mode === 'mapping' ? reference ? '里程计参考' : 'pbstream 优化节点' : '/localization'], ['地图', phase?.mapId ?? '未记录'], ['Score', current && Number.isFinite(current.score) ? current.score.toFixed(3) : '—']].map(([key, value]) => <div key={key}><span>{key}</span><code>{value}</code></div>)}</div></aside>}
      {hasConfidence && <ConfidencePlot recording={recording} timeNs={timeNs} theme={theme} onSeek={onSeek} />}
      </div>}
      {page === 'map' && !activePose && !raster && <div className="canvas-notice"><MapIcon size={24} /><strong>{phase?.mode === 'mapping' ? '当前时刻尚无建图轨迹采样' : phase?.mode === 'idle' ? '当前时段未建图 / 未定位' : '当前时刻尚无定位数据'}</strong><span>地图可选。按事件阶段选择轨迹；没有新位姿时不沿用上一阶段的小车位置。</span></div>}
      {page === 'map' && <div className={reference || (mapAllowed && !mapMatches) ? 'spatial-warning' : 'spatial-state'}>{phase?.mode === 'mapping' ? reference ? '建图段里程计参考 · 缺少同名 pbstream，无法与最终地图对齐。' : !mapMatches ? `建图中 · 未找到地图 ${phase.mapId ?? '名称未记录'}，仅显示建图轨迹。` : mapChoice === 'none' ? '建图回放 · 无地图背景，轨迹随时间更新。' : '建图回放 · 最终地图底图，轨迹随时间更新。' : !mapAllowed ? '未定位 · 隐藏底图，等待有效定位。' : !mapMatches ? `当前使用地图 ${phase?.mapId ?? '名称未记录'}，未找到匹配地图；仅显示定位轨迹。` : `已自动匹配地图 ${maps?.name}`}</div>}
      {page === 'lidar' && !aligned.length && <div className="canvas-notice"><Crosshair size={24} /><strong>当前时刻没有雷达帧</strong><span>可以拖动时间轴，或继续播放到雷达数据所在时刻。</span></div>}
      {aligned.some(item => !item.pose) && page === 'lidar' && <div className="spatial-warning">有雷达帧缺少到 BASE_LINK 的变换，请导入对应 URDF。</div>}
      <div className="canvas-footer"><span><Info size={14} />{page === 'lidar' ? '红 / 绿：原始左右雷达 · 蓝：去畸变合并点云' : !activePose ? raster ? `最终地图 · ${raster.yamlName} · 等待轨迹采样` : '无当前位姿 · 底图已隐藏' : reference ? '建图段里程计参考 · 相对起点' : phase?.mode === 'mapping' ? `建图轨迹 · ${activePath?.source ?? '无'} · 优化后节点` : mapChoice === 'none' ? '无地图背景' : raster ? `地图来源 · ${raster.yamlName}` : '地图未导入'}</span><span>{formatTimestamp(timeNs, logOffsetNs)}</span></div>
    </div>
  </section>;
}

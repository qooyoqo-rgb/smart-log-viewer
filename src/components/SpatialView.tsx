import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Crosshair, Eye, EyeOff, Maximize, Minus, Plus, RectangleHorizontal, RotateCcw, Info, Map as MapIcon } from 'lucide-react';
import type { MapChoice, MapPackage, Pose, Recording, RobotConfig, ScanFrame, Theme, Vec3 } from '../domain';
import { findTransform, transformPoint, transformsAt, yawOf } from '../lib/geometry';
import { formatTimestamp, sampleAt, secondsBetween } from '../lib/time';

type Props = { page: 'lidar' | 'map'; recording: Recording; timeNs: bigint; scans: { left: ScanFrame | null; right: ScanFrame | null }; robot: RobotConfig; maps: MapPackage | null; mapChoice: MapChoice; onMapChoice: (choice: MapChoice) => void; theme: Theme };
type Camera = { x: number; y: number; scale: number };
const scanColors = { left: '#ff615e', right: '#39d78c' };
const statusLabels: Record<number, string> = { [-1]: '未定位', 0: '定位正常', 1: '定位欠佳', 2: '定位丢失', 3: '定位良好' };

function ToolButton({ children, active, onClick, title }: { children: React.ReactNode; active?: boolean; onClick: () => void; title: string }) {
  return <button className={`tool-button ${active ? 'is-active' : ''}`} onClick={onClick} title={title} aria-label={title} aria-pressed={active}>{children}</button>;
}

export function SpatialView({ page, recording, timeNs, scans, robot, maps, mapChoice, onMapChoice, theme }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const holderRef = useRef<HTMLDivElement>(null);
  const drawRef = useRef<() => void>(() => {});
  const sizeRef = useRef({ width: 1000, height: 600 });
  const [camera, setCamera] = useState<Camera>({ x: 0.5, y: 0, scale: 50 });
  const [follow, setFollow] = useState(true);
  const [showBody, setShowBody] = useState(true);
  const [showTrajectory, setShowTrajectory] = useState(true);
  const [visible, setVisible] = useState({ left: true, right: true });
  const dragging = useRef<{ x: number; y: number } | null>(null);
  const current = sampleAt(recording.localization, timeNs);
  const activePose = current?.pose && current.status !== -1 ? current.pose : null;
  const raster = mapChoice === 'none' ? null : maps?.[mapChoice] ?? null;
  const transforms = useMemo(() => transformsAt(recording, robot, timeNs), [recording, robot, timeNs]);
  const aligned = useMemo(() => {
    const result: { side: 'left' | 'right'; frame: ScanFrame; pose: Pose | null }[] = [];
    for (const side of ['left', 'right'] as const) {
      const frame = scans[side];
      if (frame && secondsBetween(timeNs, frame.timeNs) <= 1 && frame.timeNs <= timeNs) result.push({ side, frame, pose: findTransform('BASE_LINK', frame.frameId, transforms) });
    }
    return result;
  }, [scans, timeNs, transforms]);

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
    if (page === 'map' && raster) {
      const [x, y, angle] = raster.origin;
      const w = raster.width * raster.resolution, h = raster.height * raster.resolution;
      const corners = [[0, 0], [w, 0], [0, h], [w, h]].map(([cx, cy]) => [x + Math.cos(angle) * cx - Math.sin(angle) * cy, y + Math.sin(angle) * cx + Math.cos(angle) * cy]);
      const xs = corners.map(p => p[0]), ys = corners.map(p => p[1]);
      setCamera({ x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2, scale: Math.max(2, Math.min((width - 180) / (Math.max(...xs) - Math.min(...xs)), (height - 100) / (Math.max(...ys) - Math.min(...ys)))) });
    } else if (page === 'map') {
      const poses = recording.localization.filter(r => r.timeNs <= timeNs && r.pose).map(r => r.pose!);
      if (poses.length) {
        const xs = poses.map(p => p.position[0]), ys = poses.map(p => p.position[1]);
        const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
        setCamera({ x: (minX + maxX) / 2, y: (minY + maxY) / 2, scale: Math.min((width - 180) / Math.max(4, maxX - minX), (height - 100) / Math.max(4, maxY - minY)) });
      }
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
    if (page === 'map' && image && raster && activePose) {
      context.save();
      context.translate(sx(raster.origin[0]), sy(raster.origin[1]));
      context.rotate(-raster.origin[2]);
      context.scale(camera.scale * raster.resolution, camera.scale * raster.resolution);
      context.imageSmoothingEnabled = false;
      context.drawImage(image, 0, -raster.height);
      context.restore();
    }
    if (page === 'map' && showTrajectory) {
      context.strokeStyle = color('--trajectory');
      context.lineWidth = 2;
      context.beginPath();
      let previous: { time: bigint; x: number; y: number } | null = null;
      for (const sample of recording.localization) {
        if (sample.timeNs > timeNs) break;
        if (!sample.pose || sample.status === -1) { previous = null; continue; }
        const [x, y] = sample.pose.position;
        if (!Number.isFinite(x + y)) { previous = null; continue; }
        if (!previous || secondsBetween(sample.timeNs, previous.time) > 1 || Math.hypot(x - previous.x, y - previous.y) > 3) context.moveTo(sx(x), sy(y));
        else context.lineTo(sx(x), sy(y));
        previous = { time: sample.timeNs, x, y };
      }
      context.stroke();
    }
    if (page === 'lidar') {
      for (const { side, frame, pose } of aligned) {
        if (!visible[side] || !pose) continue;
        context.fillStyle = scanColors[side];
        for (let i = 0; i < frame.points.length; i += 3) {
          const point = transformPoint(pose, [frame.points[i], frame.points[i + 1], frame.points[i + 2]]);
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
      context.fillStyle = color('--trajectory');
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
      <div className="panel-title">{page === 'lidar' ? '2D 雷达点云' : '地图与定位'}<span className="panel-subtitle">{page === 'lidar' ? '原始点云 · BASE_LINK' : maps?.name ?? '未导入地图文件夹'}</span></div>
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
      <canvas ref={canvasRef} aria-label={page === 'lidar' ? '红色左雷达、绿色右雷达点云画布，可拖动和滚轮缩放' : '地图与定位轨迹画布，可拖动和滚轮缩放'} onPointerDown={e => { dragging.current = { x: e.clientX, y: e.clientY }; e.currentTarget.setPointerCapture(e.pointerId); setFollow(false); }} onPointerMove={e => { if (dragging.current) { const dx = e.clientX - dragging.current.x, dy = e.clientY - dragging.current.y; dragging.current = { x: e.clientX, y: e.clientY }; setCamera(c => ({ ...c, x: c.x - dx / c.scale, y: c.y + dy / c.scale })); } }} onPointerUp={() => { dragging.current = null; }} onPointerCancel={() => { dragging.current = null; }} />
      <div className="floating-layer">
        {page === 'lidar' ? (['left', 'right'] as const).map(side => <button key={side} onClick={() => setVisible(v => ({ ...v, [side]: !v[side] }))} aria-label={`${visible[side] ? '隐藏' : '显示'}${side === 'left' ? '左' : '右'}雷达`} aria-pressed={visible[side]} className={!visible[side] ? 'is-muted' : ''}><i style={{ background: scanColors[side] }} /><span>/scan_{side}</span>{visible[side] ? <Eye size={16} /> : <EyeOff size={16} />}<small>{scans[side] && secondsBetween(timeNs, scans[side]!.timeNs) <= 1 ? `${scans[side]!.points.length / 3} 点` : '无当前帧'}</small></button>) : <button onClick={() => setShowTrajectory(!showTrajectory)} aria-label="定位轨迹可见性" aria-pressed={showTrajectory}><i style={{ background: 'var(--trajectory)' }} /><span>定位轨迹</span>{showTrajectory ? <Eye size={16} /> : <EyeOff size={16} />}</button>}
      </div>
      {page === 'map' && current?.pose && <aside className="pose-inspector"><h3>当前位姿 <span className={`status-badge status-${current.status}`}>{statusLabels[current.status] ?? current.status}</span></h3>{[['X', `${current.pose.position[0].toFixed(3)} m`], ['Y', `${current.pose.position[1].toFixed(3)} m`], ['Yaw', `${(yawOf(current.pose.orientation) * 180 / Math.PI).toFixed(1)}°`], ['Score', Number.isFinite(current.score) ? current.score.toFixed(3) : '未记录'], ['帧龄', `${Math.max(0, secondsBetween(timeNs, current.timeNs) * 1000).toFixed(0)} ms`]].map(([key, value]) => <div key={key}><span>{key}</span><code>{value}</code></div>)}</aside>}
      {page === 'map' && (!activePose || (!raster && mapChoice !== 'none')) && <div className="canvas-notice"><MapIcon size={24} /><strong>{!activePose ? '当前时刻尚无定位数据' : '请单独导入地图文件夹'}</strong><span>{!activePose ? '定位数据出现后显示地图。时间轴仍可回放其他传感器。' : '读取 YAML 与 PGM / PNG，地图不从 record.log 提取。'}</span></div>}
      {page === 'lidar' && !aligned.length && <div className="canvas-notice"><Crosshair size={24} /><strong>当前时刻没有雷达帧</strong><span>可以拖动时间轴，或继续播放到雷达数据所在时刻。</span></div>}
      {aligned.some(item => !item.pose) && page === 'lidar' && <div className="spatial-warning">有雷达帧缺少到 BASE_LINK 的变换，请导入对应 URDF。</div>}
      <div className="canvas-footer"><span><Info size={14} />{page === 'lidar' ? '左右雷达独立显示 · 原始点云未去畸变' : !activePose ? '无当前定位 · 地图暂不显示' : mapChoice === 'none' ? '无地图背景' : raster ? `地图来源 · ${raster.yamlName}` : '地图未导入'}</span><span>{formatTimestamp(timeNs)}</span></div>
    </div>
  </section>;
}

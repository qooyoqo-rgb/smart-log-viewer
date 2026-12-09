import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Activity, ArrowDownToLine, CarFront, Check, ChevronDown, CircleHelp, FileText, Folder, FolderOpen, Layers2, LoaderCircle, Map as MapIcon, Moon, Settings2, Sun, Upload, X, Radar, ShieldCheck } from 'lucide-react';
import type { AppLog, BagExportSettings, MapChoice, MapPackage, MappingTrajectory, Page, Progress, Recording, RobotConfig, ScanFrame, Theme } from './domain';
import { RecordingClient } from './lib/worker-client';
import { atSeconds, formatBytes, formatTime, formatTimestamp, sampleAt, secondsBetween } from './lib/time';
import { DEFAULT_ROBOT_CONFIG, parseRobotConfig, readMapFolder, readMapCollection } from './io/maps';
import { phaseAt, phaseSegments, readAppLog } from './io/events';
import { classifyDataFiles } from './io/data-folder';
import { mapForPhase } from './lib/session-map';
import { SpatialView } from './components/SpatialView';
import { Timeline } from './components/Timeline';
import { PlotGrid } from './components/Plots';

const tabs: { key: Page; label: string; icon: typeof Radar }[] = [{ key: 'lidar', label: '雷达点云', icon: Radar }, { key: 'map', label: '地图与定位', icon: MapIcon }, { key: 'imu', label: 'IMU', icon: Activity }, { key: 'odom', label: 'Odom', icon: CarFront }];

function initialTheme(): Theme {
  try { return localStorage.getItem('smart-log-theme') === 'light' ? 'light' : 'dark'; } catch { return 'dark'; }
}

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [page, setPage] = useState<Page>('lidar');
  const [recording, setRecording] = useState<Recording | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [loop, setLoop] = useState(false);
  const [chartWindow, setChartWindow] = useState<[number, number]>([0, 20]);
  const [chartFollow, setChartFollow] = useState(true);
  const [maps, setMaps] = useState<MapPackage[]>([]);
  const [mapChoice, setMapChoice] = useState<MapChoice>('localization');
  const [robot, setRobot] = useState<RobotConfig>(DEFAULT_ROBOT_CONFIG);
  const [scans, setScans] = useState<{ left: ScanFrame | null; right: ScanFrame | null }>({ left: null, right: null });
  const [appLog, setAppLog] = useState<AppLog | null>(null);
  const [appName, setAppName] = useState('');
  const appFile = useRef<File | null>(null);
  const appGeneration = useRef(0);
  const [mapping, setMapping] = useState<MappingTrajectory[]>([]);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [busy, setBusy] = useState<'import' | 'export' | 'map' | 'demo' | null>(null);
  const [notice, setNotice] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const [isDemo, setIsDemo] = useState(false);
  const [exportSettings, setExportSettings] = useState<BagExportSettings>({ includeRawPointClouds: false, includeSourceArchive: false });
  const [details, setDetails] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const client = useRef<RecordingClient | null>(null);
  const pendingClient = useRef<RecordingClient | null>(null);
  const importGeneration = useRef(0);
  const playhead = useRef(0);
  const dataInput = useRef<HTMLInputElement>(null);
  const directoryInput = useRef<HTMLInputElement>(null);
  const mapInput = useRef<HTMLInputElement>(null);
  const mapFilesInput = useRef<HTMLInputElement>(null);
  const eventInput = useRef<HTMLInputElement>(null);
  const robotInput = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const robotTexts = useRef<{ urdf: string | null; yaml: string | null }>({ urdf: null, yaml: null });
  const duration = recording ? secondsBetween(recording.endNs, recording.startNs) : 0;
  const timeNs = recording ? atSeconds(recording.startNs, seconds) : 0n;
  const readyRecording = appLog ? recording : null;
  const logOffsetNs = appLog?.offsetsNs.length === 1 ? appLog.offsetsNs[0] : undefined;
  const allEvents = useMemo(() => [...(recording?.events ?? []), ...(appLog?.events ?? [])].map(event => event.kind === 'localization-status' ? { ...event, label: ({ [-1]: '未定位', 0: '定位正常', 1: '定位欠佳', 2: '定位丢失', 3: '定位良好' } as Record<number, string>)[event.status ?? -1] ?? event.label } : event.kind === 'segment' ? { ...event, label: '录制分段' } : event).sort((a, b) => a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0), [recording, appLog]);
  const phases = useMemo(() => readyRecording ? phaseSegments(readyRecording, allEvents) : [], [readyRecording, allEvents]);
  const activeMap = mapForPhase(maps, phaseAt(phases, timeNs));

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#10151d' : '#f5f7fa');
    try { localStorage.setItem('smart-log-theme', theme); } catch {}
  }, [theme]);
  useEffect(() => () => { client.current?.close(); pendingClient.current?.close(); }, []);
  useEffect(() => { if (details) dialog.current?.showModal(); else dialog.current?.close(); }, [details]);

  const seek = useCallback((value: number) => {
    const clamped = Math.max(0, Math.min(duration, value));
    playhead.current = clamped;
    setSeconds(clamped);
  }, [duration]);

  useEffect(() => {
    if (!playing || !readyRecording || !duration) return;
    let animation = 0, last = performance.now(), lastPaint = last;
    const tick = (now: number) => {
      let next = playhead.current + (now - last) / 1000 * speed;
      last = now;
      if (next >= duration) {
        if (loop) next %= duration;
        else { playhead.current = duration; setSeconds(duration); setPlaying(false); return; }
      }
      playhead.current = next;
      if (now - lastPaint > 30) { setSeconds(next); lastPaint = now; }
      animation = requestAnimationFrame(tick);
    };
    animation = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(animation);
  }, [playing, speed, loop, readyRecording, duration]);

  useEffect(() => {
    if (!chartFollow || !recording) return;
    setChartWindow(old => {
      const span = Math.min(duration, old[1] - old[0]);
      if (seconds >= old[0] && seconds <= old[1] - span * .1) return old;
      const start = Math.max(0, Math.min(duration - span, seconds - span * .55));
      return [start, start + span];
    });
  }, [seconds, chartFollow, recording, duration]);

  const leftIndex = recording ? sampleAt(recording.scans.left, timeNs) : null;
  const rightIndex = recording ? sampleAt(recording.scans.right, timeNs) : null;
  useEffect(() => {
    if (!client.current || !recording || page !== 'lidar') return;
    let cancelled = false;
    const active = client.current;
    Promise.all([leftIndex ? active.scan(leftIndex.ref) : null, rightIndex ? active.scan(rightIndex.ref) : null]).then(([left, right]) => { if (!cancelled) setScans({ left, right }); }).catch(error => { if (!cancelled) setNotice({ kind: 'error', text: String(error.message ?? error) }); });
    return () => { cancelled = true; };
  }, [leftIndex?.ref.offset, leftIndex?.ref.fileIndex, rightIndex?.ref.offset, rightIndex?.ref.fileIndex, recording, page]);

  const frameTimes = useMemo(() => recording ? [...recording.scans.left, ...recording.scans.right, ...(!recording.scans.left.length && !recording.scans.right.length ? recording.odom.length ? recording.odom : recording.imu : [])].map(item => item.timeNs).sort((a, b) => a < b ? -1 : a > b ? 1 : 0) : [], [recording]);
  function step(direction: number) {
    if (!readyRecording) return;
    setPlaying(false);
    const currentNs = atSeconds(readyRecording.startNs, playhead.current);
    let lo = 0, hi = frameTimes.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (frameTimes[mid] <= currentNs) lo = mid + 1; else hi = mid; }
    let index = direction > 0 ? lo : lo - 1;
    while (direction < 0 && index >= 0 && frameTimes[index] >= currentNs) index--;
    if (index >= 0 && index < frameTimes.length) seek(secondsBetween(frameTimes[index], readyRecording.startNs));
    else seek(playhead.current + direction * .05);
  }
  function togglePlay() { if (!readyRecording) return; if (playhead.current >= duration) seek(0); setPlaying(value => !value); }
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement).closest('input,select,textarea,button,dialog') || details || busy || !readyRecording) return;
      if (event.code === 'Space') { event.preventDefault(); if (readyRecording) togglePlay(); }
      else if (event.code === 'ArrowLeft') { event.preventDefault(); step(-1); }
      else if (event.code === 'ArrowRight') { event.preventDefault(); step(1); }
      else if (event.code === 'Home') seek(0);
      else if (event.code === 'End') seek(duration);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  async function openRecording(files: File[], demo = false): Promise<Recording | null> {
    const generation = ++importGeneration.current;
    pendingClient.current?.close();
    let candidate: RecordingClient | null = null;
    setPlaying(false); setBusy('import'); setNotice(null); setProgress({ phase: '读取日志', done: 0, total: files.reduce((sum, file) => sum + file.size, 0) });
    try {
      candidate = new RecordingClient();
      pendingClient.current = candidate;
      const result = await candidate.open(files, value => { if (generation === importGeneration.current) setProgress(value); });
      if (generation !== importGeneration.current) { candidate.close(); return null; }
      client.current?.close(); client.current = candidate; pendingClient.current = null;
      setRecording(result); playhead.current = 0; setSeconds(0); setScans({ left: null, right: null }); setAppLog(null); setIsDemo(demo);
      setChartWindow([0, Math.max(.001, Math.min(20, secondsBetween(result.endNs, result.startNs)))]); setChartFollow(true);
      if (result.warnings.length) setNotice({ kind: 'success', text: `已导入 ${result.recordCount.toLocaleString()} 条记录，另有 ${result.warnings.length} 条数据提示。点击数据详情查看。` });
      return result;
    } catch (error) {
      candidate?.close();
      if (pendingClient.current === candidate) pendingClient.current = null;
      if (generation === importGeneration.current) setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
      return null;
    } finally { if (generation === importGeneration.current) { setBusy(null); setProgress(null); } }
  }

  async function attachApp(file: File, target: Recording, generation: number) {
    const appToken = ++appGeneration.current;
    setPlaying(false); setAppLog(null);
    try {
      const result = await readAppLog(file, target);
      if (generation !== importGeneration.current || appToken !== appGeneration.current) return;
      setAppLog(result);
      return result;
    } catch (error) {
      if (generation === importGeneration.current && appToken === appGeneration.current) setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  async function importData(files: File[], folder = false) {
    let selected: ReturnType<typeof classifyDataFiles>;
    try { selected = classifyDataFiles(files); }
    catch (error) { setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) }); return; }
    const { sensors, app, maps: mapFiles } = selected;
    if (!sensors.length) {
      if (app && !folder) await importEvents(app);
      else setNotice({ kind: 'error', text: '没有找到传感器日志。请选择含 record.log / .sensorlog、app.log 和可选 maps 的 data 文件夹。' });
      return;
    }
    if (folder) { appFile.current = app; setAppName(app?.name ?? ''); }
    else if (app) { appFile.current = app; setAppName(app.name); }
    const result = await openRecording(sensors);
    if (!result) return;
    const generation = importGeneration.current;
    if (folder) { setMaps([]); setMapping([]); setMapChoice('localization'); }
    setBusy('map'); setProgress({ phase: '关联事件与地图', done: 0, total: 0 });
    try {
      const events = appFile.current ? await attachApp(appFile.current, result, generation) : null;
      if (generation !== importGeneration.current) return;
      let loaded: MapPackage[] = [], warnings: string[] = [];
      if (mapFiles.length) {
        const collection = await readMapCollection(mapFiles);
        if (generation !== importGeneration.current) return;
        loaded = collection.maps; warnings = collection.warnings;
        setMaps(previous => [...previous.filter(item => !loaded.some(map => map.name === item.name)), ...loaded]);
        setMapping(previous => [...previous.filter(item => !loaded.some(map => map.name === item.mapId)), ...loaded.flatMap(map => map.trajectory ? [map.trajectory] : [])]);
      }
      if (!events) {
        if (!appFile.current) setNotice({ kind: 'success', text: `已载入传感器数据和 ${loaded.length} 套地图，请补充同次录制的 app.log 建立时间轴。` });
        return;
      }
      const used = [...new Set(events.events.flatMap(event => event.mapId ? [event.mapId] : []))];
      const catalog = folder ? loaded : [...maps.filter(item => !loaded.some(map => map.name === item.name)), ...loaded];
      const missing = used.filter(name => !catalog.some(map => map.name === name));
      setNotice({ kind: 'success', text: `已建立事件时间轴，载入 ${result.files.length} 段日志、${catalog.length} 套地图。${used.length ? `日志关联地图：${used.join('、')}。` : ''}${missing.length ? `缺少地图 ${missing.join('、')}，对应时段仅显示轨迹。` : '定位时自动匹配地图，建图和未定位时隐藏底图。'}${warnings.length ? warnings.join(' ') : ''}` });
    } catch (error) { if (generation === importGeneration.current) setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) }); }
    finally { if (generation === importGeneration.current) { setBusy(null); setProgress(null); } }
  }

  async function importMaps(files: File[]) {
    setBusy('map'); setNotice(null);
    try {
      const result = await readMapCollection(files);
      const loaded = result.maps;
      setMaps(previous => [...previous.filter(item => !loaded.some(map => map.name === item.name)), ...loaded]);
      setMapping(previous => [...previous.filter(item => !loaded.some(map => map.name === item.mapId)), ...loaded.flatMap(map => map.trajectory ? [map.trajectory] : [])]);
      setNotice({ kind: 'success', text: `已导入 ${loaded.length} 套地图：${loaded.map(map => map.name).join('、')}。按 app.log 自动匹配。${result.warnings.join(' ')}` });
    } catch (error) { setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) }); }
    finally { setBusy(null); }
  }

  async function importEvents(file: File) {
    appFile.current = file; setAppName(file.name); setIsDemo(false);
    if (recording) {
      const result = await attachApp(file, recording, importGeneration.current);
      if (result) setNotice({ kind: 'success', text: 'app.log 已对齐，已建立事件时间轴。地图按日志名称自动匹配。' });
    }
    else setNotice({ kind: 'success', text: 'app.log 已选择。请导入传感器数据，二者齐全后建立时间轴。' });
  }

  async function importRobot(files: File[]) {
    try {
      const next = { ...robotTexts.current };
      for (const file of files) { if (/\.(urdf|xml)$/i.test(file.name)) next.urdf = await file.text(); else if (/\.ya?ml$/i.test(file.name)) next.yaml = await file.text(); }
      const result = parseRobotConfig(next.urdf, next.yaml, robot);
      robotTexts.current = next; setRobot(result);
      setNotice({ kind: 'success', text: `已更新车辆配置。车身 ${(result.footprint.front + result.footprint.rear).toFixed(3)} × ${(result.footprint.halfWidth * 2).toFixed(3)} m。录制的外参优先。` });
    } catch (error) { setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) }); }
  }

  async function loadDemo() {
    setBusy('demo'); setNotice(null);
    try {
      const names = ['record.log', 'warehouse.yaml', 'warehouse.pgm', 'warehouse_freedom.yaml', 'warehouse_freedom.pgm', 'app.log'];
      const files = await Promise.all(names.map(async name => { const response = await fetch(`${import.meta.env.BASE_URL}demo/${name}`); if (!response.ok) throw new Error(`无法读取示例 ${name}`); return new File([await response.blob()], name); }));
      const result = await openRecording([files[0]], true);
      if (!result) return;
      const generation = importGeneration.current;
      const [demoMaps, demoEvents] = await Promise.all([readMapFolder(files.slice(1, 5)), readAppLog(files[5], result)]);
      if (generation !== importGeneration.current) return;
      setMaps([demoMaps]); setMapChoice('localization'); setAppLog(demoEvents); setAppName('app.log'); appFile.current = files[5]; setMapping([]);
      seek(0); setPage('lidar');
      setNotice({ kind: 'success', text: '已载入合成示例。它使用真实日志格式；地图与事件也是独立导入的数据。' });
    } catch (error) { setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) }); }
    finally { setBusy(null); setProgress(null); }
  }

  async function exportBag() {
    if (!client.current || !readyRecording || !appLog || busy) return;
    setBusy('export'); setNotice(null); setProgress({ phase: '导出全部 ROS 2 bag', done: 0, total: readyRecording.recordCount });
    try {
      const result = await client.current.export(setProgress, exportSettings, { appLog, mapping });
      download(result.blob, result.filename);
      setNotice({ kind: 'success', text: `已生成全部数据的 ROS 2 bag，共 ${result.messageCount.toLocaleString()} 条消息，${formatBytes(result.blob.size)}。解压 ZIP 后可直接使用 ros2 bag。${result.warnings.length ? `另有 ${result.warnings.length} 条转换提示，详见包内 manifest.json。` : ''}` });
    } catch (error) { setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) }); }
    finally { setBusy(null); setProgress(null); }
  }

  const filesFrom = (input: HTMLInputElement) => { const files = Array.from(input.files ?? []); input.value = ''; return files; };
  return <div className={`app ${dragOver ? 'drag-over' : ''}`} onDragOver={e => { e.preventDefault(); setDragOver(true); }} onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false); }} onDrop={e => { e.preventDefault(); setDragOver(false); if (!busy) void importData(Array.from(e.dataTransfer.files)); }}>
    <header className="app-header">
      <a className="brand" href="#" onClick={e => { e.preventDefault(); setPage('lidar'); }} aria-label="SMART Log Viewer 首页"><Layers2 size={29} strokeWidth={1.7} /><span>SMART <b>Log Viewer</b></span></a>
      <div className="file-pill" title={recording?.files.map(file => file.relativePath).join('\n') ?? '尚未导入传感器日志'}><FileText size={14} /><span>{recording ? recording.files.length === 1 ? recording.files[0].name : `${recording.files[0].name} + ${recording.files.length - 1} 段` : '尚未载入日志'}</span>{isDemo && <small>示例</small>}</div>
      <div className="header-actions">
        <div className="theme-switch" aria-label="界面主题"><button aria-label="浅色模式" aria-pressed={theme === 'light'} onClick={() => setTheme('light')} className={theme === 'light' ? 'selected' : ''} title="浅色模式"><Sun size={16} /><span>浅色</span></button><button aria-label="深色模式" aria-pressed={theme === 'dark'} onClick={() => setTheme('dark')} className={theme === 'dark' ? 'selected' : ''} title="深色模式"><Moon size={16} /><span>深色</span></button></div>
        <div className="split-button"><button disabled={!!busy} onClick={() => directoryInput.current?.click()}><FolderOpen size={16} /><span>导入 data 文件夹</span></button><details className="dropdown"><summary aria-label="更多导入选项"><ChevronDown size={14} /></summary><div className="dropdown-panel"><button disabled={!!busy} onClick={e => { e.currentTarget.closest('details')?.removeAttribute('open'); dataInput.current?.click(); }}><Folder size={15} />单独选择日志文件</button><button disabled={!!busy} onClick={e => { e.currentTarget.closest('details')?.removeAttribute('open'); eventInput.current?.click(); }}><FileText size={15} />导入 app.log（必需）</button><button disabled={!!busy} onClick={e => { e.currentTarget.closest('details')?.removeAttribute('open'); robotInput.current?.click(); }}><Settings2 size={15} />导入车辆 URDF / 配置</button></div></details></div>
        <button disabled={!!busy} onClick={() => eventInput.current?.click()}><FileText size={16} /><span>导入 app.log</span></button>
        <div className="split-button"><button disabled={!!busy} onClick={() => mapInput.current?.click()}><MapIcon size={16} /><span>导入地图</span></button><details className="dropdown"><summary aria-label="地图导入选项"><ChevronDown size={14} /></summary><div className="dropdown-panel"><button disabled={!!busy} onClick={e => { e.currentTarget.closest('details')?.removeAttribute('open'); mapFilesInput.current?.click(); }}><FileText size={15} />选择 YAML 与图像文件</button></div></details></div>
        <div className="split-button"><button className="primary-button export-button" disabled={!readyRecording || !!busy} onClick={() => void exportBag()}>{busy === 'export' ? <LoaderCircle size={16} className="spin" /> : <ArrowDownToLine size={16} />}<span>导出全部 ROS 2 bag</span></button><details className="dropdown"><summary aria-label="导出选项"><ChevronDown size={14} /></summary><div className="dropdown-panel export-options"><strong>与脚本兼容 · 全部时段</strong><label><input type="checkbox" disabled={!!busy} checked={exportSettings.includeRawPointClouds} onChange={e => setExportSettings(value => ({ ...value, includeRawPointClouds: e.target.checked }))} />包含原始逐点雷达</label><label><input type="checkbox" disabled={!!busy} checked={exportSettings.includeSourceArchive} onChange={e => setExportSettings(value => ({ ...value, includeSourceArchive: e.target.checked }))} />包含原始日志归档</label><small>默认导出常用 ROS 话题。附加数据会增大文件。</small></div></details></div>
        <button className="icon-button help-button" aria-label="数据详情与使用说明" onClick={() => setDetails(true)} title="数据详情与使用说明"><CircleHelp size={18} /></button>
      </div>
    </header>
    <nav className="tab-bar" aria-label="数据视图">{tabs.map(tab => <button key={tab.key} role="tab" aria-selected={page === tab.key} className={page === tab.key ? 'active' : ''} onClick={() => setPage(tab.key)}><tab.icon size={18} strokeWidth={1.7} />{tab.label}</button>)}<div className="local-indicator"><ShieldCheck size={13} />本地处理</div></nav>
    {notice && <div className={`notice notice-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.kind === 'success' ? <Check size={16} /> : <InfoIcon />}<span>{notice.text}</span><button aria-label="关闭提示" onClick={() => setNotice(null)}><X size={15} /></button></div>}
    {busy && <div className="progress-banner" role="status"><LoaderCircle className="spin" size={15} /><span>{progress?.phase || (busy === 'map' ? '读取地图文件夹' : '读取示例数据')}</span><small>{progress?.detail ?? ''}</small><span className="progress-percent">{progress && progress.total > 0 ? `${Math.min(100, Math.round(progress.done / progress.total * 100))}%` : ''}</span>{busy === 'import' && <button className="text-button" onClick={() => { ++importGeneration.current; pendingClient.current?.close(); pendingClient.current = null; setBusy(null); setProgress(null); }}>取消</button>}<i style={{ width: `${progress && progress.total ? Math.min(100, progress.done / progress.total * 100) : 8}%` }} /></div>}
    <main className="view-content">
      {!readyRecording ? <div className="empty-workspace"><div className="welcome-mark"><Radar size={42} strokeWidth={1.2} /></div><span className="eyebrow">SMART SENSOR WORKSPACE</span><h1>导入一次 Smart 录制</h1><p>选择 data 文件夹，自动读取传感器日志、app.log 与地图，建立事件时间轴。</p><div className="import-checklist"><span>{recording ? "✓" : "1"} 传感器数据 {recording ? `${recording.files.length} 个文件已载入` : "必需"}</span><span>{appLog ? "✓" : "2"} app.log {appName || "必需"}</span><span>{maps.length ? "✓" : "3"} maps 地图（可选，自动匹配同名 pbstream）</span></div><div className="welcome-actions"><button className="primary-button" disabled={!!busy} onClick={() => directoryInput.current?.click()}><Upload size={17} />选择 data 文件夹</button><button className="secondary-button" disabled={!!busy} onClick={() => eventInput.current?.click()}>导入 app.log</button><button className="secondary-button" disabled={!!busy} onClick={() => void loadDemo()}>体验示例数据</button></div><div className="drop-hint">也可以将日志文件拖到这里<span>ProtoStream · 单文件或分段录制 · 数据不上传</span></div><div className="welcome-formats"><span><Radar size={15} />左右雷达</span><span><MapIcon size={15} />独立地图</span><span><Activity size={15} />IMU</span><span><CarFront size={15} />里程计</span></div></div> : page === 'lidar' || page === 'map' ? <SpatialView key={recording!.files.map(file => file.name).join('|')} page={page} recording={readyRecording} timeNs={timeNs} scans={scans} robot={robot} maps={activeMap} mapChoice={mapChoice} onMapChoice={setMapChoice} theme={theme} phases={phases} mapping={mapping} logOffsetNs={logOffsetNs} /> : <PlotGrid recording={readyRecording} currentSeconds={seconds} window={chartWindow} onWindowChange={setChartWindow} onSeek={seek} theme={theme} page={page} follow={chartFollow} onFollowChange={setChartFollow} />}
    </main>
    <Timeline recording={readyRecording} seconds={seconds} playing={playing} speed={speed} loop={loop} events={allEvents} isDemo={isDemo} onSeek={seek} onToggle={togglePlay} onStep={step} onSpeed={setSpeed} onLoop={() => setLoop(value => !value)} onInfo={() => setDetails(true)} />
    <input hidden ref={dataInput} type="file" accept=".log,.sensorlog" multiple onChange={e => void importData(filesFrom(e.currentTarget))} aria-label="日志文件" />
    <input hidden ref={node => { directoryInput.current = node; node?.setAttribute('webkitdirectory', ''); }} type="file" multiple onChange={e => void importData(filesFrom(e.currentTarget), true)} aria-label="data 文件夹" />
    <input hidden ref={node => { mapInput.current = node; node?.setAttribute('webkitdirectory', ''); }} type="file" multiple onChange={e => void importMaps(filesFrom(e.currentTarget))} aria-label="地图文件夹" />
    <input hidden ref={mapFilesInput} type="file" accept=".yaml,.yml,.pgm,.png,.pbstream" multiple onChange={e => void importMaps(filesFrom(e.currentTarget))} aria-label="地图文件" />
    <input hidden ref={eventInput} type="file" accept=".log" onChange={e => { const file = filesFrom(e.currentTarget)[0]; if (file) void importEvents(file); }} aria-label="app.log 文件" />
    <input hidden ref={robotInput} type="file" accept=".urdf,.xml,.yaml,.yml" multiple onChange={e => void importRobot(filesFrom(e.currentTarget))} aria-label="车辆配置文件" />
    <dialog ref={dialog} className="details-dialog" onClose={() => setDetails(false)} onClick={e => { if (e.target === e.currentTarget) setDetails(false); }}><div className="dialog-heading"><h2>数据与配置</h2><button className="icon-button" onClick={() => setDetails(false)} aria-label="关闭详情"><X size={20} /></button></div><div className="dialog-body"><h3>当前录制</h3>{recording ? <><dl><dt>来源</dt><dd>{recording.files.map(file => `${file.name} · ${formatBytes(file.size)}`).join('，')}</dd><dt>时间覆盖</dt><dd>{formatTimestamp(recording.startNs, logOffsetNs)}<br />{formatTimestamp(recording.endNs, logOffsetNs)}</dd><dt>记录</dt><dd>{recording.recordCount.toLocaleString()} 条 · {formatTime(duration, true)}</dd><dt>IMU / Odom</dt><dd>{recording.imu.length.toLocaleString()} / {recording.odom.length.toLocaleString()}</dd><dt>左右雷达</dt><dd>{recording.scans.left.length.toLocaleString()} / {recording.scans.right.length.toLocaleString()} 帧</dd><dt>定位轨迹</dt><dd>{recording.localization.length.toLocaleString()} 个采样</dd><dt>补充事件</dt><dd>{appLog?.events.length ?? 0} 个<button className="text-button" onClick={() => eventInput.current?.click()}>导入 app.log（必需）</button></dd></dl>{!appLog && <p className="dialog-hint">必须导入同次录制的 app.log 后才能建立事件时间轴。按明确的重定位时间或设备 now 时间校准，不依赖浏览器时区。</p>}{recording.warnings.length > 0 && <div className="diagnostics"><h4>数据提示</h4>{recording.warnings.map((warning, index) => <p key={index}>{warning}</p>)}</div>}</> : <p>先选择传感器日志，或体验合成示例。</p>}<h3>地图目录</h3><p>{maps.length ? `已载入 ${maps.length} 套地图：${maps.map(map => map.name).join("、")}。播放时按 app.log 的地图名称自动切换。` : "地图可随 data 文件夹一起导入。需要 YAML 及对应的 PGM 或 PNG，同名 pbstream 提供建图轨迹。"}</p><h3>车辆配置</h3><dl><dt>车身轮廓</dt><dd>{(robot.footprint.front + robot.footprint.rear).toFixed(3)} × {(robot.footprint.halfWidth * 2).toFixed(3)} m</dd><dt>参考原点</dt><dd>后轴中心，前 {robot.footprint.front} m，后 {robot.footprint.rear} m</dd><dt>来源</dt><dd>{robot.footprint.source}</dd><dt>传感器外参</dt><dd>优先使用日志内录制的 TF，缺少时使用车辆配置。</dd></dl><button className="secondary-button" onClick={() => robotInput.current?.click()}><Settings2 size={15} />导入 URDF 与 footprint 配置</button><h3>导出与本地使用</h3><p>默认导出全部时段的常用 ROS 话题，与本机转换脚本兼容。ZIP 内是标准 SQLite3 ROS 2 bag，解压后使用 <code>ros2 bag info smart_ros2_bag</code>。可在导出按钮旁的选项中附加原始逐点雷达和原始日志归档。开启归档后，可按包内 manifest.json 说明还原源文件。</p><p className="dialog-hint">无需 ROS 环境即可查看。当前浏览器导出上限为 2 GiB，实际可用容量受浏览器内存限制。超限会明确停止，不生成部分数据包。</p></div></dialog>
    {dragOver && <div className="drop-overlay"><Upload size={38} /><strong>松开以导入传感器数据或 app.log</strong></div>}
  </div>;
}

function InfoIcon() { return <CircleHelp size={17} />; }

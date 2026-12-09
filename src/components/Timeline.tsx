import { Pause, Play, Repeat2, SkipBack, SkipForward, Info } from 'lucide-react';
import type { Recording, TimelineEvent } from '../domain';
import { formatTime, secondsBetween } from '../lib/time';
import { phaseSegments } from '../io/events';
import { useMemo } from 'react';

type Props = { recording: Recording | null; seconds: number; playing: boolean; speed: number; loop: boolean; events: TimelineEvent[]; isDemo: boolean; onSeek: (seconds: number) => void; onToggle: () => void; onStep: (direction: number) => void; onSpeed: (speed: number) => void; onLoop: () => void; onInfo: () => void };

export function Timeline({ recording, seconds, playing, speed, loop, events, isDemo, onSeek, onToggle, onStep, onSpeed, onLoop, onInfo }: Props) {
  const duration = recording ? secondsBetween(recording.endNs, recording.startNs) : 0;
  const states = useMemo(() => recording ? phaseSegments(recording, events) : [], [recording, events]);
  const percent = (timeNs: bigint) => recording && duration > 0 ? Math.max(0, Math.min(100, secondsBetween(timeNs, recording.startNs) / duration * 100)) : 0;
  const markers = events.filter(event => event.kind !== 'gap' && recording && event.timeNs >= recording.startNs && event.timeNs <= recording.endNs).slice(0, 400);
  let lastLabel = -20;
  return <footer className="timeline" aria-label="统一播放时间轴">
    <div className="timeline-head"><span className="eyebrow">统一时间轴</span><span>{recording ? `${recording.recordCount.toLocaleString()} 条记录 · ${markers.length} 个事件` : '导入日志后开始回放'}</span><button className="text-button" onClick={onInfo} title="查看数据来源和诊断"><Info size={14} />{recording?.warnings.length ? `${recording.warnings.length} 条提示` : '数据详情'}</button></div>
    <div className="time-axis">
      <div className="time-ruler">{Array.from({ length: 7 }, (_, index) => <span key={index} style={{ left: `${index / 6 * 100}%` }}>{formatTime(duration * index / 6)}</span>)}</div>
      <div className="phase-track" aria-label="事件阶段">{states.map((segment, index) => <div key={index} className={`phase phase-${segment.tone}`} style={{ left: `${percent(segment.startNs)}%`, width: `${percent(segment.endNs) - percent(segment.startNs)}%` }} title={`${segment.label}${segment.mapId ? ` · 地图 ${segment.mapId}` : ''}`}>{percent(segment.endNs) - percent(segment.startNs) > 9 ? segment.label : ''}</div>)}</div>
      {markers.map((event, index) => {
        const left = percent(event.timeNs);
        const important = ['mapping-start', 'mapping-end', 'relocalization', 'localization-start'].includes(event.kind);
        const showLabel = important && left - lastLabel > 8 && left < 93;
        if (showLabel) lastLabel = left;
        const label = `${event.label}${event.mapId ? ` · 地图 ${event.mapId}` : ''}`;
        return <button key={`${event.timeNs}-${index}`} className={`event-marker ${event.kind === 'relocalization' ? 'event-relocation' : ''}`} style={{ left: `${left}%` }} aria-label={`${label} ${formatTime(recording ? secondsBetween(event.timeNs, recording.startNs) : 0)}`} title={`${label}\n${event.source}\n${event.detail ?? ''}`} onClick={() => recording && onSeek(secondsBetween(event.timeNs, recording.startNs))}>{showLabel && <span>{label}</span>}<i /></button>;
      })}
      <div className="seek-playhead" style={{ left: `${duration ? seconds / duration * 100 : 0}%` }} aria-hidden="true" />
      <input type="range" aria-label="播放时间" min={0} max={duration || 1} step={0.001} value={seconds} disabled={!recording || !duration} onChange={e => onSeek(Number(e.target.value))} />
    </div>
    <div className="playback-row"><span className="source-badge"><i className={isDemo ? 'demo-dot' : ''} />{isDemo ? '示例数据' : recording ? '本地文件 · 不上传' : '全部在浏览器本地处理'}</span><div className="playback-center"><div className="transport"><button aria-label="上一帧" title="上一帧 · 左方向键" onClick={() => onStep(-1)} disabled={!recording}><SkipBack size={17} /></button><button className="play-button" aria-label={playing ? '暂停' : '播放'} title="播放 / 暂停 · 空格" onClick={onToggle} disabled={!recording || !duration}>{playing ? <Pause size={20} fill="currentColor" /> : <Play size={20} fill="currentColor" />}</button><button aria-label="下一帧" title="下一帧 · 右方向键" onClick={() => onStep(1)} disabled={!recording}><SkipForward size={17} /></button></div><code className="play-time" aria-live="off">{formatTime(seconds, true)} <span>/ {formatTime(duration, true)}</span></code><select aria-label="播放速度" value={speed} onChange={e => onSpeed(Number(e.target.value))}>{[.25, .5, 1, 2, 4, 8].map(value => <option key={value} value={value}>{value}×</option>)}</select><button className={`icon-button ${loop ? 'is-active' : ''}`} aria-label="循环播放" aria-pressed={loop} onClick={onLoop} title="循环播放"><Repeat2 size={19} /></button></div><span className="timeline-shortcut">空格播放 · 方向键逐帧</span></div>
  </footer>;
}

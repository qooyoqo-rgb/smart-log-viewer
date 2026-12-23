import { clockOffset, wallToBoot } from './clock';
import type { AppLog, Recording, TimelineEvent, TimelineEventKind, TimelinePhase } from '../domain';
import { atSeconds } from '../lib/time';

const eventLabels: Partial<Record<TimelineEventKind, string>> = { 'mapping-start': '开始建图', 'mapping-end': '结束建图', relocalization: '重定位', 'localization-start': '定位中', 'localization-stop': '未定位', 'navigation-start': '开始导航', 'navigation-end': '结束导航' };
const aliases: Record<string, TimelineEventKind> = { mapping_start: 'mapping-start', mapping_end: 'mapping-end', relocalization_request: 'relocalization', localization_start: 'localization-start', localization_stop: 'localization-stop', navigation_start: 'navigation-start', navigation_end: 'navigation-end' };

function secondsToNs(value: string): bigint {
  if (!/^\d+(?:\.\d+)?$/.test(value)) throw new Error('事件时间必须是非负的十进制秒数。');
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 1_000_000_000n + BigInt((fraction + '000000000').slice(0, 9));
}

function fromJson(value: unknown, recording: Recording, source: string): TimelineEvent[] {
  const container = value as { events?: unknown; basis?: string } | null;
  const entries = Array.isArray(value) ? value : container && Array.isArray(container.events) ? container.events : [value];
  const result: TimelineEvent[] = [];
  const convert = recording.clockSegments ? wallToBoot(recording.clockSegments) : null;
  for (const item of entries) {
    if (!item || typeof item !== 'object') throw new Error('事件必须是 JSON 对象。');
    const data = item as Record<string, unknown>;
    const kindText = String(data.kind ?? '');
    const kind = aliases[kindText] ?? kindText as TimelineEventKind;
    if (!(kind in eventLabels)) continue;
    let timeNs: bigint;
    if (data.time_ns !== undefined) {
      if (typeof data.time_ns !== 'string' || !/^\d+$/.test(data.time_ns)) throw new Error('time_ns 请使用十进制字符串，避免时间精度丢失。');
      timeNs = BigInt(data.time_ns);
    } else if (data.time_seconds !== undefined) {
      const seconds = Number(data.time_seconds);
      if (!Number.isFinite(seconds) || seconds < 0) throw new Error('time_seconds 必须是非负相对秒数。');
      timeNs = atSeconds(recording.startNs, seconds);
    } else if (data.time_unix_s !== undefined) {
      if (String(data.timestamp_basis ?? '').startsWith('inferred_')) continue;
      const epoch = secondsToNs(String(data.time_unix_s));
      const mapped = convert ? convert(epoch) : epoch;
      if (mapped === null) continue;
      timeNs = mapped;
    } else continue;
    if (timeNs < recording.startNs || timeNs > recording.endNs) continue;
    result.push({ timeNs, kind, label: typeof data.label === 'string' ? data.label : eventLabels[kind]!, source, detail: typeof data.text === 'string' ? data.text : undefined });
  }
  return result;
}

export async function readTimelineEvents(file: File, recording: Recording): Promise<TimelineEvent[]> {
  if (/\.jsonl?$/i.test(file.name)) {
    const text = await file.text();
    const values = /\.jsonl$/i.test(file.name) ? text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as unknown) : JSON.parse(text) as unknown;
    const events = fromJson(values, recording, file.name);
    if (!events.length) throw new Error('没有位于当前录制时间范围内的明确事件。请检查时间基准与事件类型。');
    return events.sort((a, b) => a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0);
  }
  return (await readAppLog(file, recording)).events;
}

function textTimestamp(line: string): bigint | null {
  const match = /^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)(?:\.(\d+))?\]/.exec(line);
  if (!match) return null;
  const milliseconds = Date.parse(match[1].replace(' ', 'T') + 'Z');
  return Number.isFinite(milliseconds) ? BigInt(milliseconds) * 1_000_000n + BigInt(((match[2] ?? '') + '000000000').slice(0, 9)) : null;
}

export async function readAppLog(file: File, recording: Pick<Recording, 'startNs' | 'endNs' | 'clockSegments'>): Promise<AppLog> {
  const segments = recording.clockSegments;
  type Line = { wallNs: bigint; event?: TimelineEvent };
  type Block = { lines: Line[]; start: bigint; end: bigint; offsets: bigint[]; events: TimelineEvent[] };
  const blocks: Block[] = [];
  let block: Block | null = null, lineNumber = 0, tail = '';
  const process = (line: string) => {
    lineNumber++;
    const time = textTimestamp(line);
    if (time === null) return;
    if (!block || /Application Start config_dir=/.test(line)) {
      block = { lines: [], start: time, end: time, offsets: [], events: [] }; blocks.push(block);
    }
    block.end = time;
    const row: Line = { wallNs: time };
    if (segments) block.lines.push(row);
    const stamp = /Relocalization initial pose:.*relocalization_timestamp=(\d+(?:\.\d+)?)/.exec(line);
    const clock = stamp ?? /HandleTimeStamp.*now:\s*(\d+(?:\.\d+)?)/.exec(line);
    if (clock) {
      const anchor = secondsToNs(clock[1]);
      // In v2 remove the recorded clock offset first. Only the text timezone remains.
      const difference = anchor - time - (segments ? clockOffset(segments, anchor) : 0n);
      const hours = BigInt(Math.round(Number(difference) / 3_600_000_000_000));
      const offset = hours * 3_600_000_000_000n;
      if (hours >= -14n && hours <= 14n && difference - offset > -5_000_000_000n && difference - offset < 5_000_000_000n) block.offsets.push(offset);
    }
    const mapping = /SetSlamCommandData mapping_task:(START|END|CANCEL),\s*map_id:(\S+?)(?:-{6,}|\s|$)/.exec(line);
    const load = /auto location: load map ([^,\s]+), attempt=/.exec(line);
    let kind: TimelineEventKind | null = null;
    if (/Application Start config_dir=/.test(line)) kind = 'session-start';
    else if (mapping) kind = mapping[1] === 'START' ? 'mapping-start' : 'mapping-end';
    else if (stamp) kind = 'relocalization';
    else if (load) kind = 'localization-start';
    else if (/auto location: relocation failed/.test(line)) kind = 'localization-stop';
    else if (/auto location: stopped, localization switch set false|localizationState \S+ -> OFF/.test(line)) kind = 'localization-stop';
    else if (/COneClickRecallLogic start: goal=/.test(line)) kind = 'navigation-start';
    else if (/COneClickRecallLogic (?:report result:|onHalted|exit:|get nav failed|add nav path failed|navigation failed)/.test(line)) kind = 'navigation-end';
    else if (/Starting.*mapping|开始建图/i.test(line)) kind = 'mapping-start';
    else if (/结束建图/.test(line)) kind = 'mapping-end';
    if (kind) row.event = { timeNs: stamp ? secondsToNs(stamp[1]) : time, kind,
      label: kind === 'session-start' ? '程序启动' : /auto location: relocation failed/.test(line) ? '重定位失败' : eventLabels[kind]!, source: `${file.name}:${lineNumber}`,
      detail: line.slice(0, 800), mapId: mapping?.[2] ?? load?.[1] };
    if (row.event && !segments) block.events.push(row.event);
  };
  const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      const lines = (tail + part.value).split('\n'); tail = lines.pop()!;
      for (const line of lines) process(line);
    }
    if (tail) process(tail);
  } finally { reader.releaseLock(); }
  const selected: { block: Block; offset: bigint }[] = [];
  for (const item of blocks) {
    if (segments) {
      const zone = item.offsets[0] ?? 0n;
      const convert = wallToBoot(segments);
      let first: bigint | undefined, last = 0n;
      // Keep only the active older map selection within this application startup.
      let inheritedMap: TimelineEvent | undefined;
      for (const { wallNs, event } of item.lines) {
        const mapped = convert(wallNs + zone);
        if (mapped === null) {
          if (first !== undefined || !event) continue;
          if (['localization-start', 'localization-stop', 'mapping-start', 'mapping-end'].includes(event.kind)) {
            inheritedMap = undefined;
          }
          const early = wallNs + zone + segments[0].offsetNs;
          if (early < 0n || early >= segments[0].timeNs) continue;
          if (early < segments[0].timeNs - 30_000_000_000n) {
            if (event.kind === 'localization-start') inheritedMap = { ...event, timeNs: early };
          } else {
            item.events.push({ ...event, timeNs: event.kind === 'relocalization' ? event.timeNs : early });
          }
          continue;
        }
        first ??= mapped;
        last = mapped;
        if (event) item.events.push({ ...event, timeNs: event.kind === 'relocalization' ? event.timeNs : mapped });
      }
      if (first === undefined || last < recording.startNs || first > recording.endNs) continue;
      if (item.offsets.some(value => value !== zone)) throw new Error('app.log 的时区校准不一致。');
      if (inheritedMap) item.events.unshift(inheritedMap);
      item.start = first;
      item.end = last;
      selected.push({ block: item, offset: 0n });
      continue;
    }
    if (!item.offsets.length) continue;
    const offset = item.offsets[0];
    if (item.offsets.some(value => value !== offset)) throw new Error('app.log 同一次启动内的时钟校准不一致，不能可靠建立时间轴。');
    if (item.start + offset <= recording.endNs && item.end + offset >= recording.startNs) selected.push({ block: item, offset });
  }
  if (!selected.length && segments) throw new Error('app.log 与录制的系统时钟分段没有重叠，请检查录制来源及日志时区。');
  if (!selected.length) throw new Error('app.log 没有与传感器录制重叠且可校准的时间范围。需要同一次录制的 app.log，含 relocalization_timestamp 或 HandleTimeStamp 的 now 时间。');
  const events: TimelineEvent[] = [];
  for (const { block: item, offset } of selected) for (const event of item.events) {
    const timeNs = event.kind === 'relocalization' ? event.timeNs : event.timeNs + offset;
    if (timeNs <= recording.endNs) events.push({ ...event, timeNs });
  }
  events.sort((a, b) => a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0);
  const deduplicated = events.filter((event, index) => !index || event.kind !== events[index - 1].kind || event.mapId !== events[index - 1].mapId || event.timeNs - events[index - 1].timeNs > 200_000_000n);
  const zoneNs = selected[0].block.offsets[0] ?? 0n;
  const last = selected[selected.length - 1];
  return {
    name: file.name, events: deduplicated,
    startNs: selected[0].block.start + selected[0].offset,
    endNs: last.block.end + last.offset,
    ...(segments ? { zoneNs, offsetsNs: segments.map(s => s.offsetNs + zoneNs) }
      : { offsetsNs: [...new Set(selected.map(item => item.offset))] }),
  };
}

export function phaseSegments(recording: Pick<Recording, 'startNs' | 'endNs'>, events: readonly TimelineEvent[]): TimelinePhase[] {
  const states: TimelinePhase[] = [];
  let startNs = recording.startNs;
  let state: Omit<TimelinePhase, 'startNs' | 'endNs'> = { mode: 'unknown', label: '状态未记录', tone: 'unknown', session: 'unknown' };
  const lifecycle = events.some(event => ['mapping-start', 'localization-start', 'localization-stop', 'session-start'].includes(event.kind));
  for (const event of [...events].sort((a, b) => a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0)) {
    if (event.timeNs > recording.endNs) break;
    let next = { ...state };
    if (event.kind === 'mapping-start') next = { mode: 'mapping', label: '建图中', tone: 'mapping', mapId: event.mapId, session: event.source };
    else if (event.kind === 'mapping-end' || event.kind === 'localization-stop' || event.kind === 'session-start') next = { mode: 'idle', label: event.label === '未建图 / 未定位' ? event.label : '未定位', tone: 'idle', mapId: event.kind === 'session-start' ? undefined : event.mapId ?? state.mapId, session: event.source };
    else if (event.kind === 'relocalization') next = { ...state, mode: 'relocating', label: '重定位', tone: 'relocating', session: state.mode === 'mapping' || state.mode === 'idle' ? event.source : state.session };
    else if (event.kind === 'localization-start') next = { mode: 'localization', label: '定位中', tone: 'localization', mapId: event.mapId, session: event.source };
    else if (event.kind === 'localization-status' && (!lifecycle || state.mode === 'localization' || state.mode === 'relocating')) {
      if (event.status === -1) {
        next = { ...state, mode: 'relocating', label: '未定位', tone: 'idle' };
      } else {
        next = { ...state, mode: state.mode === 'relocating' && event.status === 2 ? 'relocating' : 'localization',
          label: event.status === 2 ? '定位丢失' : event.status === 1 ? '定位欠佳' : '定位中', tone: event.status === 2 ? 'lost' : event.status === 1 ? 'relocating' : 'localization' };
      }
    } else continue;
    if (next.label === state.label && next.mapId === state.mapId && next.session === state.session) continue;
    if (event.timeNs > startNs) states.push({ ...state, startNs, endNs: event.timeNs });
    startNs = event.timeNs < recording.startNs ? recording.startNs : event.timeNs; state = next;
  }
  if (recording.endNs >= startNs) states.push({ ...state, startNs, endNs: recording.endNs });
  return states;
}

export function phaseAt(phases: readonly TimelinePhase[], timeNs: bigint): TimelinePhase | null {
  let lo = 0, hi = phases.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (phases[mid].startNs <= timeNs) lo = mid + 1; else hi = mid; }
  const phase = phases[lo - 1];
  return phase && timeNs <= phase.endNs ? phase : null;
}

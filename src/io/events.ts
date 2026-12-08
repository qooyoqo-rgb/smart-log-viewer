import type { Recording, TimelineEvent, TimelineEventKind } from '../domain';
import { atSeconds } from '../lib/time';

const eventLabels: Partial<Record<TimelineEventKind, string>> = { 'mapping-start': '开始建图', 'mapping-end': '结束建图', relocalization: '重定位', 'localization-start': '定位中', 'localization-stop': '未定位' };
const aliases: Record<string, TimelineEventKind> = { mapping_start: 'mapping-start', mapping_end: 'mapping-end', relocalization_request: 'relocalization', localization_start: 'localization-start', localization_stop: 'localization-stop' };

function secondsToNs(value: string): bigint {
  if (!/^\d+(?:\.\d+)?$/.test(value)) throw new Error('事件时间必须是非负的十进制秒数。');
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 1_000_000_000n + BigInt((fraction + '000000000').slice(0, 9));
}

function fromJson(value: unknown, recording: Recording, source: string): TimelineEvent[] {
  const container = value as { events?: unknown; basis?: string } | null;
  const entries = Array.isArray(value) ? value : container && Array.isArray(container.events) ? container.events : [value];
  const result: TimelineEvent[] = [];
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
      timeNs = secondsToNs(String(data.time_unix_s));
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
  const events: TimelineEvent[] = [];
  const candidates: { utcNs: bigint; kind: TimelineEventKind; line: number }[] = [];
  let calibratedOffset: bigint | null = null;
  let lineNumber = 0;
  let tail = '';
  const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
  const process = (line: string) => {
    lineNumber++;
    const explicit = /Relocalization initial pose:.*relocalization_timestamp=(\d+(?:\.\d+)?)/.exec(line);
    const textTime = /^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?)\]/.exec(line);
    const dateMs = textTime ? Date.parse(textTime[1].replace(' ', 'T') + 'Z') : NaN;
    const utcNs = Number.isFinite(dateMs) ? BigInt(dateMs) * 1_000_000n : null;
    if (explicit) {
      const timeNs = secondsToNs(explicit[1]);
      if (timeNs >= recording.startNs && timeNs <= recording.endNs) events.push({ timeNs, kind: 'relocalization', label: '重定位', source: `${file.name}:${lineNumber}`, detail: '使用 relocalization_timestamp 的传感器时间。' });
      if (utcNs !== null) {
        const difference = timeNs - utcNs;
        const hours = Math.round(Number(difference) / 3_600_000_000_000);
        const offset = BigInt(hours) * 3_600_000_000_000n;
        if (Math.abs(hours) <= 14 && (difference - offset < 5_000_000_000n) && (difference - offset > -5_000_000_000n)) calibratedOffset = offset;
      }
    }
    const kind = /Starting.*mapping|开始建图/i.test(line) ? 'mapping-start' : /Finishing trajectory|结束建图/i.test(line) ? 'mapping-end' : null;
    if (kind && utcNs !== null) candidates.push({ utcNs, kind, line: lineNumber });
  };
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      const lines = (tail + part.value).split('\n');
      tail = lines.pop()!;
      for (const line of lines) process(line);
    }
    if (tail) process(tail);
  } finally { reader.releaseLock(); }
  if (calibratedOffset !== null) for (const candidate of candidates) {
    const timeNs = candidate.utcNs + calibratedOffset;
    if (timeNs >= recording.startNs && timeNs <= recording.endNs) events.push({ timeNs, kind: candidate.kind, label: eventLabels[candidate.kind]!, source: `${file.name}:${candidate.line}`, detail: '文本时间已由同文件明确的重定位时间校准。' });
  }
  if (!events.length) throw new Error('没有找到可校准的事件。app.log 支持明确的 relocalization_timestamp；也可导入带 time_ns 或 time_seconds 的事件 JSON。');
  return events.sort((a, b) => a.timeNs < b.timeNs ? -1 : 1);
}

export function phaseSegments(recording: Recording, events: readonly TimelineEvent[]) {
  const states: { startNs: bigint; endNs: bigint; label: string; tone: string }[] = [];
  let startNs = recording.startNs, label = '状态未记录', tone = 'unknown';
  for (const event of events) {
    if (event.timeNs < recording.startNs || event.timeNs > recording.endNs) continue;
    let next: { label: string; tone: string } | null = null;
    if (event.kind === 'mapping-start') next = { label: '建图中', tone: 'mapping' };
    else if (event.kind === 'mapping-end' || event.kind === 'localization-stop') next = { label: event.label === '未建图 / 未定位' ? event.label : '未定位', tone: 'idle' };
    else if (event.kind === 'relocalization') next = { label: '重定位', tone: 'relocating' };
    else if (event.kind === 'localization-start') next = { label: '定位中', tone: 'localization' };
    else if (event.kind === 'localization-status') {
      next = event.status === -1 ? { label: '未定位', tone: 'idle' } : event.status === 2 ? { label: '定位丢失', tone: 'lost' } : event.status === 1 ? { label: '定位欠佳', tone: 'relocating' } : { label: '定位中', tone: 'localization' };
    }
    if (!next || next.label === label) continue;
    if (event.timeNs > startNs) states.push({ startNs, endNs: event.timeNs, label, tone });
    startNs = event.timeNs; label = next.label; tone = next.tone;
  }
  if (recording.endNs >= startNs) states.push({ startNs, endNs: recording.endNs, label, tone });
  return states;
}

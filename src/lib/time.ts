export const secondsBetween = (time: bigint, origin: bigint) => Number(time - origin) / 1e9;
export const atSeconds = (origin: bigint, seconds: number) => origin + BigInt(Math.round(seconds * 1e9));

export function formatTime(seconds: number, milliseconds = false): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const minutes = Math.floor(safe / 60);
  const wholeSeconds = Math.floor(safe % 60);
  return `${String(minutes).padStart(2, '0')}:${String(wholeSeconds).padStart(2, '0')}${milliseconds ? `.${String(Math.floor((safe % 1) * 1000)).padStart(3, '0')}` : ''}`;
}

export function formatTimestamp(timeNs: bigint, logOffsetNs?: bigint): string {
  if (timeNs <= 0n) return '未记录时间';
  if (logOffsetNs !== undefined) return `${new Date(Number((timeNs - logOffsetNs) / 1_000_000n)).toISOString().replace('T', ' ').replace('Z', '')} 日志时钟`;
  const date = new Date(Number(timeNs / 1_000_000n));
  return `${new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date)}.${String(timeNs % 1_000_000_000n / 1_000_000n).padStart(3, '0')} UTC+8`;
}

export function sampleAt<T extends { timeNs: bigint }>(samples: readonly T[], timeNs: bigint): T | null {
  let lo = 0, hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].timeNs <= timeNs) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? samples[lo - 1] : null;
}

export function lowerBound(values: Float64Array, value: number): number {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function formatBytes(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

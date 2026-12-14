import type { ClockSegment } from '../domain';
import { sampleAt } from '../lib/time';

// offsetNs = BOOTTIME - REALTIME. Consecutive clock reads have some scheduling jitter.
const stepNs = 50_000_000n;
export function addClockSample(segments: ClockSegment[], bootNs: bigint, realNs: bigint) {
  const last = segments.at(-1);
  const offsetNs = bootNs - realNs;
  if (last && bootNs < last.endNs) throw new Error('开机时间回退，请检查录制分段顺序。');
  if (!last || offsetNs - last.offsetNs > stepNs || last.offsetNs - offsetNs > stepNs) {
    segments.push({ timeNs: bootNs, endNs: bootNs, offsetNs });
  } else {
    last.endNs = bootNs;
  }
}

export function clockOffset(segments: ClockSegment[], bootNs: bigint) {
  return (sampleAt(segments, bootNs) ?? segments[0]).offsetNs;
}

// Each source has its own cursor. After a rollback the same wall time can occur twice.
// Advance in file order and never sort by wall time or interpolate across a clock step.
export function wallToBoot(segments: ClockSegment[]) {
  let cursor = 0;
  let previous: bigint | undefined;
  const tolerance = 20_000_000n;
  return (wallNs: bigint): bigint | null => {
    for (let i = cursor; i < segments.length; i++) {
      const segment = segments[i];
      const bootNs = wallNs + segment.offsetNs;
      if (bootNs < segment.timeNs - tolerance || bootNs > segment.endNs + tolerance) continue;
      if (previous !== undefined && bootNs < previous - tolerance) continue;
      cursor = i;
      previous = bootNs;
      return bootNs;
    }
    return null;
  };
}

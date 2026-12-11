import { describe, expect, it } from 'vitest';
import type { Recording } from '../src/domain';
import { readTimelineEvents, phaseSegments } from '../src/io/events';
import { DEFAULT_ROBOT_CONFIG } from '../src/io/maps';
import { findTransform, transformPoint, yawOf } from '../src/lib/geometry';
import { formatTimestamp, sampleAt, secondsBetween } from '../src/lib/time';

const startNs = 1_796_693_400_000_000_000n;
const recording: Recording = { files: [], startNs, endNs: startNs + 90_000_000_000n, recordCount: 0, counts: {}, warnings: [], imu: [], odom: [], localization: [], wheel: [], staticTransforms: [], scans: { left: [], right: [], undistorted: [] }, events: [] };

describe('shared exact time and sensor geometry', () => {
  it('shows the calibrated app.log clock without changing the sensor timestamp', () => {
    expect(formatTimestamp(1609505414518000000n, 0n)).toBe('2021-01-01 12:50:14.518 日志时钟');
    expect(formatTimestamp(1609505414518000000n, -8n * 3600_000000000n)).toBe('2021-01-01 20:50:14.518 日志时钟');
  });
  it('keeps hundred-nanosecond changes and never selects a future frame', () => {
    const samples = [{ timeNs: startNs }, { timeNs: startNs + 100n }];
    expect(secondsBetween(samples[1].timeNs, startNs)).toBe(1e-7);
    expect(sampleAt(samples, startNs - 1n)).toBeNull();
    expect(sampleAt(samples, startNs + 99n)).toBe(samples[0]);
    expect(sampleAt(samples, startNs + 100n)).toBe(samples[1]);
  });
  it('applies both roll and yaw of actual Smart lidar transforms', () => {
    const left = findTransform('BASE_LINK', 'LEFT_LIDAR', DEFAULT_ROBOT_CONFIG.transforms)!;
    const right = findTransform('BASE_LINK', 'RIGHT_LIDAR', DEFAULT_ROBOT_CONFIG.transforms)!;
    const a = transformPoint(left, [1, 0, 0]), b = transformPoint(right, [1, 0, 0]);
    expect(a[0]).toBeCloseTo(1.5428); expect(a[1]).toBeCloseTo(.268);
    expect(b[0]).toBeCloseTo(-.4572); expect(b[1]).toBeCloseTo(-.268);
    expect(transformPoint(left, [0, 1, 0])[1]).toBeCloseTo(-.732);
  });
  it('derives the same yaw from scaled quaternions', () => {
    expect(yawOf([0, 0, Math.SQRT2, Math.SQRT2])).toBeCloseTo(Math.PI / 2);
    expect(yawOf([0, 0, 0, 0])).toBeNaN();
  });
});

describe('evidence-backed application events', () => {
  it('reads relative events and exact string nanoseconds without rounding', async () => {
    const file = new File([JSON.stringify({ events: [{ time_seconds: 8, kind: 'mapping-start' }, { time_ns: (startNs + 32_000_000_001n).toString(), kind: 'relocalization' }] })], 'events.json');
    const result = await readTimelineEvents(file, recording);
    expect(result[0].timeNs).toBe(startNs + 8_000_000_000n);
    expect(result[1].timeNs).toBe(startNs + 32_000_000_001n);
    expect(phaseSegments(recording, result).map(segment => segment.label)).toEqual(['状态未记录', '建图中', '重定位']);
  });
  it('rejects numeric absolute nanoseconds and events outside this recording', async () => {
    await expect(readTimelineEvents(new File(['[{"kind":"relocalization","time_ns":1796693432000000000}]'], 'events.json'), recording)).rejects.toThrow(/字符串/);
    await expect(readTimelineEvents(new File(['[{"kind":"relocalization","time_seconds":100}]'], 'events.json'), recording)).rejects.toThrow(/时间范围/);
  });
  it('does not infer mapping events from uncalibrated text time', async () => {
    await expect(readTimelineEvents(new File(['[2026-12-08 09:30:08.000] Starting mapping'], 'app.log'), recording)).rejects.toThrow(/校准/);
  });
  it('uses explicit relocalization sensor time and calibrates matching text timestamps', async () => {
    const file = new File(['[2026-12-08 09:30:08.000] Starting mapping\n[2026-12-08 09:30:32.000] Relocalization initial pose: relocalization_timestamp=1796693432.000000001\n'], 'app.log');
    const result = await readTimelineEvents(file, recording);
    expect(result.find(event => event.kind === 'relocalization')?.timeNs).toBe(startNs + 32_000_000_001n);
    expect(result.find(event => event.kind === 'mapping-start')?.timeNs).toBe(startNs + 8_000_000_000n);
  });
});

import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import type { ImuRecord, OdomRecord, Recording } from '../src/domain';
import { buildPlotData, minMaxBuckets, nearestPlotIndex, zoomPlotWindow } from '../src/lib/plot-data';
import { indexRecording } from '../src/io/sensor-log';

const origin = 1_700_000_000_123_456_789n;
const meta = { timeNs: origin, sensorId: 'test', frameId: 'base', generation: 0n, generationGap: 0n };

function recording(imu: ImuRecord[] = [], odom: OdomRecord[] = []): Recording {
  return {
    files: [], startNs: origin, endNs: origin + 10_000_000_000n, recordCount: imu.length + odom.length,
    counts: {}, warnings: [], imu, odom, localization: [], wheel: [], staticTransforms: [],
    scans: { left: [], right: [], undistorted: [] }, events: [],
  };
}

describe('recording chart series', () => {
  it('exposes both IMU vectors with field paths, units and exact relative times', () => {
    const plots = buildPlotData(recording([
      { ...meta, kind: 'imu', angularVelocity: [1, 2, 3], linearAcceleration: [4, 5, 6] },
      { ...meta, timeNs: origin + 1n, kind: 'imu', angularVelocity: [-1, -2, -3], linearAcceleration: [-4, -5, -6] },
    ]), 'imu');
    expect(plots.map(plot => plot.unit)).toEqual(['rad/s', 'm/s²']);
    expect(Array.from(plots[0].times)).toEqual([0, 1e-9]);
    expect(plots[0].series.map(series => [series.path, Array.from(series.values)])).toEqual([
      ['/imu.angular_velocity.x', [1, -1]],
      ['/imu.angular_velocity.y', [2, -2]],
      ['/imu.angular_velocity.z', [3, -3]],
    ]);
    expect(plots[1].series.map(series => Array.from(series.values))).toEqual([[4, -4], [5, -5], [6, -6]]);
  });

  it('derives yaw from a quaternion and keeps absent legacy twist unavailable', () => {
    const plots = buildPlotData(recording([], [
      { ...meta, kind: 'odometry', pose: { position: [7, 8, 9], orientation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] }, linearVelocity: null, angularVelocity: null },
      { ...meta, timeNs: origin + 1_000_000_000n, kind: 'odometry', pose: null, linearVelocity: [0.1, 0.2, 0.3], angularVelocity: [0.4, 0.5, 0.6] },
    ]), 'odom');
    expect(plots).toHaveLength(4);
    expect(plots[0].series.map(series => series.values[0])).toEqual([7, 8, 9]);
    expect(plots[0].series.every(series => Number.isNaN(series.values[1]))).toBe(true);
    expect(plots[1].derived).toBe(true);
    expect(plots[1].series[0].values[0]).toBeCloseTo(Math.PI / 2, 12);
    expect(plots[1].series[0].values[1]).toBeNaN();
    expect(plots[2].series[0].path).toBe('/odom.twist.twist.linear.x');
    expect(plots[2].series.map(series => series.values[1])).toEqual([0.1, 0.2, 0.3]);
    expect(plots[3].series.map(series => series.values[1])).toEqual([0.4, 0.5, 0.6]);
    expect([...plots[2].series, ...plots[3].series].every(series => Number.isNaN(series.values[0]))).toBe(true);
  });

  it('returns empty charts for missing sensors and chooses the nearest sample', () => {
    expect(buildPlotData(recording(), 'imu').every(plot => plot.times.length === 0)).toBe(true);
    const times = Float64Array.from([0, 0.1, 0.5]);
    expect(nearestPlotIndex(times, -1)).toBe(0);
    expect(nearestPlotIndex(times, 0.08)).toBe(1);
    expect(nearestPlotIndex(times, 2)).toBe(2);
    expect(nearestPlotIndex(new Float64Array(), 0)).toBe(-1);
  });

  it('renders scalar values decoded from the genuine demo sensor log', async () => {
    const bytes = await readFile(new URL('../public/demo/record.log', import.meta.url));
    const source = new File([bytes], 'record.log');
    const decoded = await indexRecording([source]);
    const imu = buildPlotData(decoded, 'imu');
    const odom = buildPlotData(decoded, 'odom');
    expect(imu[0].times[0]).toBe(0);
    expect(imu[0].times[imu[0].times.length - 1]).toBe(90);
    expect(imu[0].series[1].values[0]).toBeCloseTo(0.012, 10);
    expect(imu[1].series[2].values[0]).toBeCloseTo(9.81, 10);
    expect(odom[1].series[0].values[0]).toBeCloseTo(Math.atan2(0.06, 0.052 + 0.3 / 9), 10);
    expect(odom[2].series[0].values[0]).toBeCloseTo(0.08, 10);
  });
});

describe('dense chart rendering', () => {
  it('retains positive and negative single-sample spikes in chronological order', () => {
    const times = Float64Array.from({ length: 10000 }, (_, index) => index / 1000);
    const values = new Float64Array(10000);
    values[4321] = 125;
    values[4322] = -90;
    const points = minMaxBuckets(times, values, [0, 10], 100);
    expect(points.some(point => point.index === 4321 && point.value === 125)).toBe(true);
    expect(points.some(point => point.index === 4322 && point.value === -90)).toBe(true);
    expect(points.every((point, index) => index === 0 || point.index > points[index - 1].index)).toBe(true);
    expect(points.length).toBeLessThan(500);
  });

  it('preserves missing-value breaks instead of drawing a zero or a continuous line', () => {
    const times = Float64Array.from({ length: 1000 }, (_, index) => index / 100);
    const values = Float64Array.from({ length: 1000 }, () => 2);
    values[451] = NaN;
    const points = minMaxBuckets(times, values, [0, 10], 20);
    expect(points.some(point => Number.isNaN(point.value))).toBe(true);
    expect(points.every(point => point.value === 2 || Number.isNaN(point.value))).toBe(true);
  });
});

describe('chart window zoom', () => {
  it('keeps the pointer anchor fixed and clamps to the recording', () => {
    expect(zoomPlotWindow([0, 10], 2.5, 0.5, 10)).toEqual([1.25, 6.25]);
    expect(zoomPlotWindow([1.25, 6.25], 2.5, 2, 10)).toEqual([0, 10]);
    expect(zoomPlotWindow([0, 10], 0, 0.5, 10)).toEqual([0, 5]);
    expect(zoomPlotWindow([0, 10], 10, 0.5, 10)).toEqual([5, 10]);
    expect(zoomPlotWindow([0, 0.0005], 0.00025, 2, 0.0005)).toEqual([0, 0.0005]);
  });
});

import type { ImuRecord, OdomRecord, Recording } from '../domain';
import { yawOf } from './geometry';
import { lowerBound, secondsBetween } from './time';

export type PlotPage = 'imu' | 'odom';
export type PlotColor = '--plot-x' | '--plot-y' | '--plot-z';
export type ScalarArray = Readonly<Float64Array>;
export type PlotTone = 'idle' | 'mapping' | 'localization' | 'navigation' | 'unknown';
export type PlotBand = { start: number; end: number; label: string; tone: PlotTone };
export type PlotMarker = { seconds: number; label: string; tone: PlotTone; detail?: string };

export function layoutPlotMarkers(markers: readonly PlotMarker[], window: readonly [number, number], width: number) {
  const groups: { left: number; lane: number; width: number; markers: PlotMarker[] }[] = [];
  const ends = [-Infinity, -Infinity];
  const tagWidth = Math.min(104, Math.max(1, width));
  for (const marker of markers) {
    if (marker.seconds < window[0] || marker.seconds > window[1]) continue;
    const x = (marker.seconds - window[0]) / Math.max(0.000001, window[1] - window[0]) * width;
    const left = Math.max(0, Math.min(width - tagWidth, x - tagWidth / 2));
    const lane = ends.findIndex(end => end + 4 <= left);
    if (lane < 0) {
      // Keep dense transitions readable; all members remain in the tooltip and event list.
      groups[groups.length - 1].markers.push(marker);
    } else {
      groups.push({ left, lane, width: tagWidth, markers: [marker] });
      ends[lane] = left + tagWidth;
    }
  }
  return groups;
}
export type PlotSeries = {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly color: PlotColor;
  readonly values: ScalarArray;
};
export type PlotData = {
  readonly id: string;
  readonly title: string;
  readonly unit: string;
  readonly derived: boolean;
  readonly times: ScalarArray;
  readonly series: readonly PlotSeries[];
  readonly yRange?: readonly [number, number];
  readonly bands?: readonly PlotBand[];
  readonly markers?: readonly PlotMarker[];
};
type SeriesDefinition<T> = Omit<PlotSeries, 'values'> & { readonly read: (record: T) => number };
type PlotDefinition<T> = {
  readonly id: string;
  readonly title: string;
  readonly unit: string;
  readonly derived?: boolean;
  readonly series: readonly SeriesDefinition<T>[];
};
type RegistryEntry =
  | (PlotDefinition<ImuRecord> & { readonly page: 'imu'; readonly source: 'imu' })
  | (PlotDefinition<OdomRecord> & { readonly page: 'odom'; readonly source: 'odom' });

export const PLOT_REGISTRY: readonly RegistryEntry[] = [
  {
    id: 'imu-angular', page: 'imu', source: 'imu', title: '角速度', unit: 'rad/s',
    series: [
      { id: 'imu-angular-x', label: 'x', path: '/imu.angular_velocity.x', color: '--plot-x', read: r => r.angularVelocity[0] },
      { id: 'imu-angular-y', label: 'y', path: '/imu.angular_velocity.y', color: '--plot-y', read: r => r.angularVelocity[1] },
      { id: 'imu-angular-z', label: 'z', path: '/imu.angular_velocity.z', color: '--plot-z', read: r => r.angularVelocity[2] },
    ],
  },
  {
    id: 'imu-acceleration', page: 'imu', source: 'imu', title: '线加速度', unit: 'm/s²',
    series: [
      { id: 'imu-acceleration-x', label: 'x', path: '/imu.linear_acceleration.x', color: '--plot-x', read: r => r.linearAcceleration[0] },
      { id: 'imu-acceleration-y', label: 'y', path: '/imu.linear_acceleration.y', color: '--plot-y', read: r => r.linearAcceleration[1] },
      { id: 'imu-acceleration-z', label: 'z', path: '/imu.linear_acceleration.z', color: '--plot-z', read: r => r.linearAcceleration[2] },
    ],
  },
  {
    id: 'odom-position', page: 'odom', source: 'odom', title: '位置', unit: 'm',
    series: [
      { id: 'odom-position-x', label: 'x', path: '/odom.pose.pose.position.x', color: '--plot-x', read: r => r.pose?.position[0] ?? NaN },
      { id: 'odom-position-y', label: 'y', path: '/odom.pose.pose.position.y', color: '--plot-y', read: r => r.pose?.position[1] ?? NaN },
      { id: 'odom-position-z', label: 'z', path: '/odom.pose.pose.position.z', color: '--plot-z', read: r => r.pose?.position[2] ?? NaN },
    ],
  },
  {
    id: 'odom-yaw', page: 'odom', source: 'odom', title: '航向角 yaw', unit: 'rad', derived: true,
    series: [
      { id: 'odom-yaw', label: 'yaw', path: '/odom.pose.pose.orientation → yaw', color: '--plot-z', read: r => r.pose ? yawOf(r.pose.orientation) : NaN },
    ],
  },
  {
    id: 'odom-linear', page: 'odom', source: 'odom', title: '线速度', unit: 'm/s',
    series: [
      { id: 'odom-linear-x', label: 'x', path: '/odom.twist.twist.linear.x', color: '--plot-x', read: r => r.linearVelocity?.[0] ?? NaN },
      { id: 'odom-linear-y', label: 'y', path: '/odom.twist.twist.linear.y', color: '--plot-y', read: r => r.linearVelocity?.[1] ?? NaN },
      { id: 'odom-linear-z', label: 'z', path: '/odom.twist.twist.linear.z', color: '--plot-z', read: r => r.linearVelocity?.[2] ?? NaN },
    ],
  },
  {
    id: 'odom-angular', page: 'odom', source: 'odom', title: '角速度', unit: 'rad/s',
    series: [
      { id: 'odom-angular-x', label: 'x', path: '/odom.twist.twist.angular.x', color: '--plot-x', read: r => r.angularVelocity?.[0] ?? NaN },
      { id: 'odom-angular-y', label: 'y', path: '/odom.twist.twist.angular.y', color: '--plot-y', read: r => r.angularVelocity?.[1] ?? NaN },
      { id: 'odom-angular-z', label: 'z', path: '/odom.twist.twist.angular.z', color: '--plot-z', read: r => r.angularVelocity?.[2] ?? NaN },
    ],
  },
];

function materialize<T>(definition: PlotDefinition<T>, records: readonly T[], times: ScalarArray): PlotData {
  return {
    id: definition.id,
    title: definition.title,
    unit: definition.unit,
    derived: definition.derived ?? false,
    times,
    series: definition.series.map(({ read, ...series }) => ({ ...series, values: Float64Array.from(records, read) })),
  };
}

export function buildPlotData(recording: Recording, page: PlotPage): readonly PlotData[] {
  const records: readonly (ImuRecord | OdomRecord)[] = page === 'imu' ? recording.imu : recording.odom;
  const times = Float64Array.from(records, record => secondsBetween(record.timeNs, recording.startNs));
  return PLOT_REGISTRY.filter(definition => definition.page === page).map(definition =>
    definition.source === 'imu'
      ? materialize(definition, recording.imu, times)
      : materialize(definition, recording.odom, times),
  );
}

export type PlotPoint = { readonly index: number; readonly time: number; readonly value: number };

export function minMaxBuckets(
  times: ScalarArray,
  values: ScalarArray,
  window: readonly [number, number],
  pixelWidth: number,
): readonly PlotPoint[] {
  if (!times.length) return [];
  const [start, end] = window;
  const first = Math.max(0, lowerBound(times, start) - 1);
  const last = Math.min(times.length, lowerBound(times, end) + 1);
  const point = (index: number): PlotPoint => ({ index, time: times[index], value: values[index] });
  const width = Math.max(1, Math.floor(pixelWidth));
  if (last - first <= width * 2) return Array.from({ length: last - first }, (_, i) => point(first + i));
  const span = Math.max(end - start, Number.EPSILON);
  const output: PlotPoint[] = [];
  let bucket = -Infinity;
  let firstIndex = first;
  let lastIndex = first;
  let minIndex = -1;
  let maxIndex = -1;
  let gapIndex = -1;
  const flush = () => {
    const indices = [firstIndex, lastIndex, minIndex, maxIndex, gapIndex].filter(index => index >= 0);
    for (const index of [...new Set(indices)].sort((a, b) => a - b)) output.push(point(index));
  };
  for (let index = first; index < last; index++) {
    const nextBucket = Math.floor((times[index] - start) / span * width);
    if (nextBucket !== bucket) {
      if (index > first) flush();
      bucket = nextBucket;
      firstIndex = index;
      minIndex = -1;
      maxIndex = -1;
      gapIndex = -1;
    }
    lastIndex = index;
    if (Number.isFinite(values[index])) {
      if (minIndex < 0 || values[index] < values[minIndex]) minIndex = index;
      if (maxIndex < 0 || values[index] > values[maxIndex]) maxIndex = index;
    } else {
      gapIndex = index;
    }
  }
  if (last > first) flush();
  return output;
}

export function nearestPlotIndex(times: ScalarArray, seconds: number): number {
  if (!times.length) return -1;
  const next = lowerBound(times, seconds);
  if (next === 0) return 0;
  if (next === times.length) return times.length - 1;
  return seconds - times[next - 1] <= times[next] - seconds ? next - 1 : next;
}

export function zoomPlotWindow(
  window: readonly [number, number], anchor: number, factor: number, duration: number,
): [number, number] {
  const fullSpan = duration > 0 ? duration : 0.001;
  const minimumSpan = Math.min(0.001, fullSpan);
  const span = Math.max(window[1] - window[0], minimumSpan);
  const fraction = Math.max(0, Math.min(1, (anchor - window[0]) / span));
  const nextSpan = Math.max(minimumSpan, Math.min(fullSpan, span * factor));
  const start = Math.max(0, Math.min(fullSpan - nextSpan, anchor - nextSpan * fraction));
  return [start, start + nextSpan];
}

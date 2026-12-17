import type { LocalizationRecord, MappingTrajectory, Pose, Recording, TimelinePhase, TrajectoryPoint } from '../domain';
import { sampleAt, secondsBetween } from './time';
import { yawOf } from './geometry';
import { phaseAt } from '../io/events';

export type TrajectoryPath = { kind: 'mapping' | 'localization'; mapId?: string; session: string; source: string; reference: boolean; points: TrajectoryPoint[] };

type StrokePoint = { timeNs: bigint; x: number; y: number; move: boolean; navigating: boolean };

// The color belongs to the incoming edge. Split it at the event time without
// adding interpolated samples to the poses used for localization or scan alignment.
export function trajectoryStroke(path: TrajectoryPath, navigation: readonly { startNs: bigint; endNs: bigint }[]): StrokePoint[] {
  const boundaries = path.kind === 'localization' ? navigation.flatMap(span => [span.startNs, span.endNs]) : [];
  const points: StrokePoint[] = [];
  let index = 0;
  let previous: TrajectoryPoint | undefined;
  for (const sample of path.points) {
    const { timeNs } = sample;
    const [x, y] = sample.pose.position;
    const move = !previous || sample.trajectoryId !== previous.trajectoryId
      || secondsBetween(timeNs, previous.timeNs) > (path.kind === 'mapping' ? 5 : 1)
      || Math.hypot(x - previous.pose.position[0], y - previous.pose.position[1]) > 3;
    while (index < boundaries.length && boundaries[index] < timeNs) {
      const boundary = boundaries[index];
      if (previous && !move && boundary > previous.timeNs) {
        const f = Number(boundary - previous.timeNs) / Number(timeNs - previous.timeNs);
        const [px, py] = previous.pose.position;
        points.push({ timeNs: boundary, x: px + f * (x - px), y: py + f * (y - py), move: false, navigating: index % 2 === 1 });
      }
      index++;
    }
    points.push({ timeNs, x, y, move, navigating: index % 2 === 1 });
    previous = sample;
  }
  return points;
}

function range<T extends { timeNs: bigint }>(values: readonly T[], start: bigint, end: bigint): T[] {
  const bound = (time: bigint) => {
    let lo = 0, hi = values.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (values[mid].timeNs < time) lo = mid + 1; else hi = mid; }
    return lo;
  };
  return values.slice(bound(start), bound(end));
}

export function sessionTrajectories(recording: Recording, phases: readonly TimelinePhase[], mapping: readonly MappingTrajectory[]): TrajectoryPath[] {
  const paths = new Map<string, TrajectoryPath>();
  for (const phase of phases) {
    if (phase.mode !== 'mapping' && phase.mode !== 'localization' && phase.mode !== 'relocating') continue;
    const kind = phase.mode === 'mapping' ? 'mapping' : 'localization';
    const key = `${kind}:${phase.session}`;
    let path = paths.get(key);
    if (!path) {
      const saved = kind === 'mapping' ? mapping.find(item => item.mapId === phase.mapId && item.points.some(point => point.timeNs >= phase.startNs && point.timeNs < phase.endNs)) : null;
      path = { kind, mapId: phase.mapId, session: phase.session, source: saved?.source ?? (kind === 'mapping' ? '建图段里程计参考（相对起点）' : 'record.log /localization'), reference: kind === 'mapping' && !saved, points: [] };
      paths.set(key, path);
    }
    if (kind === 'localization') {
      for (const item of range(recording.localization, phase.startNs, phase.endNs)) if (item.pose && item.status !== -1) path.points.push({ timeNs: item.timeNs, pose: item.pose, trajectoryId: 0 });
    } else if (!path.reference) {
      const saved = mapping.find(item => item.mapId === phase.mapId && item.source === path!.source)!;
      path.points.push(...range(saved.points, phase.startNs, phase.endNs));
    } else {
      const samples = range(recording.odom, phase.startNs, phase.endNs).filter(item => item.pose);
      const origin = samples[0]?.pose;
      if (!origin) continue;
      const angle = yawOf(origin.orientation), c = Math.cos(angle), s = Math.sin(angle);
      for (const item of samples) {
        const dx = item.pose!.position[0] - origin.position[0], dy = item.pose!.position[1] - origin.position[1];
        const yaw = yawOf(item.pose!.orientation) - angle;
        path.points.push({ timeNs: item.timeNs, pose: { position: [c * dx + s * dy, -s * dx + c * dy, 0], orientation: [0, 0, Math.sin(yaw / 2), Math.cos(yaw / 2)] }, trajectoryId: 0 });
      }
    }
  }
  return [...paths.values()];
}

export function trajectoryPose(path: TrajectoryPath | undefined, timeNs: bigint): { pose: Pose; timeNs: bigint } | null {
  if (!path) return null;
  const previous = sampleAt(path.points, timeNs);
  if (!previous || secondsBetween(timeNs, previous.timeNs) > (path.kind === 'mapping' && !path.reference ? 5 : 1)) return null;
  const index = path.points.indexOf(previous), next = path.points[index + 1];
  if (!next || next.trajectoryId !== previous.trajectoryId || secondsBetween(next.timeNs, previous.timeNs) > 5) return previous;
  const f = Number(timeNs - previous.timeNs) / Number(next.timeNs - previous.timeNs);
  const a = yawOf(previous.pose.orientation), b = yawOf(next.pose.orientation);
  const yaw = a + Math.atan2(Math.sin(b - a), Math.cos(b - a)) * f;
  return { timeNs, pose: { position: previous.pose.position.map((value, axis) => value + (next.pose.position[axis] - value) * f) as Pose['position'], orientation: [0, 0, Math.sin(yaw / 2), Math.cos(yaw / 2)] } };
}

export function currentLocalization(recording: Recording, phase: TimelinePhase | null, timeNs: bigint): LocalizationRecord | null {
  if (!phase || (phase.mode !== 'localization' && phase.mode !== 'relocating')) return null;
  const current = sampleAt(recording.localization, timeNs);
  return current && current.timeNs >= phase.startNs && current.status !== -1 && secondsBetween(timeNs, current.timeNs) <= 1 ? current : null;
}

export function scanMapPose(phases: readonly TimelinePhase[], paths: readonly TrajectoryPath[], frameTimeNs: bigint, cursorNs: bigint): Pose | null {
  if (frameTimeNs > cursorNs || secondsBetween(cursorNs, frameTimeNs) > 1) return null;
  const currentPhase = phaseAt(phases, cursorNs), framePhase = phaseAt(phases, frameTimeNs);
  if (!currentPhase || !framePhase || currentPhase.session !== framePhase.session || currentPhase.mapId !== framePhase.mapId) return null;
  if (!['mapping', 'localization', 'relocating'].includes(framePhase.mode)) return null;
  const kind = framePhase.mode === 'mapping' ? 'mapping' : 'localization';
  return trajectoryPose(paths.find(path => path.session === framePhase.session && path.kind === kind), frameTimeNs)?.pose ?? null;
}

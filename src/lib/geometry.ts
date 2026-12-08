import type { Pose, Quaternion, Recording, RobotConfig, Transform, Vec3 } from '../domain';

export function yawOf(q: Quaternion): number {
  const normSquared = q.reduce((sum, value) => sum + value * value, 0);
  return normSquared > 1e-24 ? Math.atan2(2 * (q[3] * q[2] + q[0] * q[1]), normSquared - 2 * (q[1] ** 2 + q[2] ** 2)) : NaN;
}

export function rotate(q: Quaternion, p: Vec3): Vec3 {
  const norm = Math.hypot(...q);
  const [x, y, z, w] = q.map(v => v / norm);
  const tx = 2 * (y * p[2] - z * p[1]);
  const ty = 2 * (z * p[0] - x * p[2]);
  const tz = 2 * (x * p[1] - y * p[0]);
  return [p[0] + w * tx + y * tz - z * ty, p[1] + w * ty + z * tx - x * tz, p[2] + w * tz + x * ty - y * tx];
}

export function transformPoint(pose: Pose, point: Vec3): Vec3 {
  const rotated = rotate(pose.orientation, point);
  return [rotated[0] + pose.position[0], rotated[1] + pose.position[1], rotated[2] + pose.position[2]];
}

function multiply(a: Quaternion, b: Quaternion): Quaternion {
  return [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
}

function inverse(p: Pose): Pose {
  const norm2 = p.orientation.reduce((sum, v) => sum + v * v, 0);
  const q: Quaternion = [-p.orientation[0] / norm2, -p.orientation[1] / norm2, -p.orientation[2] / norm2, p.orientation[3] / norm2];
  return { position: rotate(q, [-p.position[0], -p.position[1], -p.position[2]]), orientation: q };
}

export function findTransform(parent: string, child: string, transforms: readonly Transform[]): Pose | null {
  const identity: Pose = { position: [0, 0, 0], orientation: [0, 0, 0, 1] };
  const queue = [{ frame: child, pose: identity }];
  const visited = new Set<string>();
  for (let index = 0; index < queue.length; index++) {
    const current = queue[index];
    if (current.frame.toUpperCase() === parent.toUpperCase()) return current.pose;
    if (visited.has(current.frame)) continue;
    visited.add(current.frame);
    for (const transform of transforms) {
      const edge = transform.child === current.frame ? { frame: transform.parent, pose: transform } : transform.parent === current.frame ? { frame: transform.child, pose: inverse(transform) } : null;
      if (edge && !visited.has(edge.frame)) queue.push({ frame: edge.frame, pose: { position: transformPoint(edge.pose, current.pose.position), orientation: multiply(edge.pose.orientation, current.pose.orientation) } });
    }
  }
  return null;
}

export function transformsAt(recording: Recording | null, robot: RobotConfig, timeNs: bigint): Transform[] {
  const byChild = new Map(robot.transforms.map(t => [t.child, t]));
  for (const batch of recording?.staticTransforms ?? []) {
    if (batch.timeNs <= timeNs || batch.timeNs === 0n) for (const transform of batch.transforms) byChild.set(transform.child, transform);
  }
  return [...byChild.values()];
}

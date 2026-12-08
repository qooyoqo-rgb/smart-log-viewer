import protobuf from 'protobufjs';
import Long from 'long';
import { gunzipSync } from 'fflate';
import type { MappingTrajectory, Pose } from '../domain';

protobuf.util.Long = Long;
protobuf.configure();
// Wire-compatible view of Cartographer serialization.proto, pose_graph.proto,
// trajectory.proto and transform.proto. Grid and constraint fields are skipped.
const root = protobuf.parse(`syntax = "proto3";
  message Vector { double x = 1; double y = 2; double z = 3; }
  message Quaternion { double x = 1; double y = 2; double z = 3; double w = 4; }
  message Rigid { Vector translation = 1; Quaternion rotation = 2; }
  message Node { int64 timestamp = 1; Rigid pose = 5; int32 nodeIndex = 7; }
  message Trajectory { repeated Node node = 1; int32 trajectoryId = 3; }
  message Graph { repeated Trajectory trajectory = 4; }
  message SerializedData { Graph poseGraph = 1; }
  message Header { uint32 formatVersion = 1; }
`).root;
const headerType = root.lookupType('Header'), dataType = root.lookupType('SerializedData');
type WirePose = { translation?: { x?: number; y?: number; z?: number }; rotation?: { x?: number; y?: number; z?: number; w?: number } };
type WireGraph = { poseGraph?: { trajectory?: { trajectoryId?: number; node?: { timestamp?: Long; pose?: WirePose }[] }[] } };

export async function readMappingTrajectory(file: File): Promise<MappingTrajectory> {
  if (file.size < 16 || new DataView(await file.slice(0, 8).arrayBuffer()).getBigUint64(0, true) !== 0x7b1d1f7b5bf501dbn) throw new Error(`${file.name} 不是 Cartographer pbstream。`);
  let offset = 8;
  const record = async () => {
    if (offset + 8 > file.size) throw new Error(`${file.name} 的 pbstream 长度记录不完整。`);
    const length = Number(new DataView(await file.slice(offset, offset + 8).arrayBuffer()).getBigUint64(0, true));
    offset += 8;
    if (!Number.isSafeInteger(length) || length > 128 * 1024 * 1024 || length > file.size - offset) throw new Error(`${file.name} 的 pbstream 记录长度无效。`);
    const bytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()); offset += length;
    if (bytes.length < 18 || new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 4, 4).getUint32(0, true) > 256 * 1024 * 1024) throw new Error(`${file.name} 的 pbstream 解压记录超出上限。`);
    return gunzipSync(bytes);
  };
  const header = headerType.decode(await record()) as unknown as { formatVersion?: number };
  if (header.formatVersion !== 1 && header.formatVersion !== 2) throw new Error(`不支持 pbstream 版本 ${header.formatVersion}。`);
  while (offset < file.size) {
    const graph = (dataType.decode(await record()) as unknown as WireGraph).poseGraph;
    if (!graph) continue;
    const points: MappingTrajectory['points'] = [];
    for (const trajectory of graph.trajectory ?? []) for (const node of trajectory.node ?? []) {
      if (!node.pose?.translation || !node.pose.rotation || !node.timestamp) continue;
      const { translation: p, rotation: q } = node.pose;
      const pose: Pose = { position: [p.x ?? 0, p.y ?? 0, p.z ?? 0], orientation: [q.x ?? 0, q.y ?? 0, q.z ?? 0, q.w ?? 0] };
      const timeNs = (BigInt(node.timestamp.toString()) - 621355968000000000n) * 100n;
      if (timeNs <= 0n || ![...pose.position, ...pose.orientation].every(Number.isFinite) || Math.hypot(...pose.orientation) < 1e-12) continue;
      points.push({ timeNs, pose, trajectoryId: trajectory.trajectoryId ?? 0 });
    }
    if (!points.length) throw new Error(`${file.name} 的位姿图没有带时间的有效建图节点。`);
    points.sort((a, b) => a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0);
    return { mapId: file.name.replace(/\.pbstream$/i, ''), source: file.name, points };
  }
  throw new Error(`${file.name} 没有 Cartographer 位姿图。`);
}

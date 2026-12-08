import { describe, expect, it } from 'vitest';
import protobuf from 'protobufjs';
import { gzipSync } from 'fflate';
import { readMappingTrajectory } from '../src/io/pbstream';

const schema = protobuf.parse(`syntax="proto3";
 message XYZ { double x=1; double y=2; double z=3; }
 message Q { double w=4; }
 message Pose { XYZ translation=1; Q rotation=2; }
 message N { int64 timestamp=1; Pose pose=5; }
 message T { repeated N node=1; int32 trajectoryId=3; }
 message G { repeated T trajectory=4; }
 message D { G poseGraph=1; }
 message H { uint32 formatVersion=1; }`).root;
function fixture(time: string, version = 2) {
  const magic = new Uint8Array(8); new DataView(magic.buffer).setBigUint64(0, 0x7b1d1f7b5bf501dbn, true);
  const parts = [magic];
  for (const [name, value] of [['H', { formatVersion: version }], ['D', { poseGraph: { trajectory: [{ trajectoryId: 7, node: [{ timestamp: time, pose: { translation: { x: 12, y: -4 }, rotation: { w: 1 } } }] }] } }]] as const) {
    const type = schema.lookupType(name), data = gzipSync(type.encode(type.fromObject(value)).finish());
    const length = new Uint8Array(8); new DataView(length.buffer).setBigUint64(0, BigInt(data.length), true); parts.push(length, data);
  }
  return new File(parts, '3.pbstream');
}
describe('optimized Cartographer mapping trajectory', () => {
  it('converts universal 100 ns ticks without losing integer precision or the map frame', async () => {
    const result = await readMappingTrajectory(fixture('637451035812164781'));
    expect(result.mapId).toBe('3');
    expect(result.points[0]).toEqual({ timeNs: 1609506781216478100n, trajectoryId: 7, pose: { position: [12, -4, 0], orientation: [0, 0, 0, 1] } });
  });
  it('rejects unsupported versions and incomplete compressed records', async () => {
    await expect(readMappingTrajectory(fixture('637451035812164781', 9))).rejects.toThrow(/版本/);
    const file = fixture('637451035812164781');
    await expect(readMappingTrajectory(new File([file.slice(0, file.size - 1)], '3.pbstream'))).rejects.toThrow(/长度/);
  });
});

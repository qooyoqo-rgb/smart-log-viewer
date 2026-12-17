import { describe, expect, it } from 'vitest';
import protobuf from 'protobufjs';
import Long from 'long';
import { gzipSync } from 'fflate';
import schema from '../src/io/sensor-schema.json';
import { indexRecording, iterateRecords, prepareRecordingFiles, readDecodedRecord, readScanFrame } from '../src/io/sensor-log';

protobuf.util.Long = Long;
protobuf.configure();
const entry = protobuf.Root.fromJSON(schema).lookupType('robot_recorder.proto.SensorLogEntry');
const ticks = '16095116946170001';
const timeNs = 1609511694617000100n;
function u64(value: bigint): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}
function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}
function raw(data: Record<string, unknown>): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(entry.encode(entry.fromObject(data)).finish());
}
function framed(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const gzip = gzipSync(data, { mtime: 0 });
  return concat(u64(BigInt(gzip.length)), gzip);
}
function file(records: Uint8Array[], name = 'record.log', path?: string): File {
  const value = new File([concat(u64(0x7b1d1f7b5bf501dbn), ...records)], name);
  if (path) Object.defineProperty(value, 'webkitRelativePath', { value: path });
  return value;
}
async function collect(files: File[]) {
  const values = [];
  for await (const value of iterateRecords(files)) values.push(value);
  return values;
}
const imu = () => raw({ sensor_id: 'imu', frame_id: 'BASE_LINK', generation: '9007199254740993', generation_gap: '2', imu: { timestamp: ticks, angular_velocity: { x: 1, y: -2, z: 3 }, linear_acceleration: { z: 9.8 } } });

describe('recording input selection', () => {
  it('orders numeric and timestamp segments without mutating caller input', () => {
    const files = [file([], 'segment_10.sensorlog'), file([], 'segment_2.sensorlog')];
    expect(prepareRecordingFiles(files).map(value => value.name)).toEqual(['segment_2.sensorlog', 'segment_10.sensorlog']);
    expect(files[0].name).toBe('segment_10.sensorlog');
    const timed = ['record_20210101_143454_10.log', 'record_20210101_143455.log', 'record_20210101_143454_2.log'].map(name => file([], name));
    expect(prepareRecordingFiles(timed).map(value => value.name)).toEqual(['record_20210101_143454_2.log', 'record_20210101_143454_10.log', 'record_20210101_143455.log']);
  });
  it('orders timestamped logs across boot directories and retains their paths', () => {
    const first = file([], 'record_20210101_143454.log', 'data/record.log/boot1/record_20210101_143454.log');
    const second = file([], 'record_20210101_143534.log', 'data/record.log/boot2/record_20210101_143534.log');
    expect(prepareRecordingFiles([second, first])).toEqual([first, second]);
    expect(first.webkitRelativePath).toContain('boot1');
  });
  it('rejects duplicate identifiers and mixed formats', () => {
    expect(() => prepareRecordingFiles([file([], 'segment_1.sensorlog'), file([], 'segment_01.log')])).toThrow(/Duplicate/);
    expect(() => prepareRecordingFiles([file([], 'segment_1.sensorlog'), file([], 'record_20210101_143454.log')])).toThrow(/Mixed/);
    expect(() => prepareRecordingFiles([new File(['abc'], 'notes.txt')])).toThrow(/No record/);
  });
  it('records initial localization status per boot without repeating it for every segment', async () => {
    const source = (directory: string, segment: number) => file([framed(raw({ sensor_id: 'localization', localization: {
      fixed_frame_pose: { timestamp: (BigInt(ticks) + BigInt(segment) * 100n).toString() }, localization_status: 2,
    } }))], `segment_${segment}.sensorlog`, `${directory}/segment_${segment}.sensorlog`);
    const recording = await indexRecording([source('boot1', 1), source('boot1', 2), source('boot2', 3)]);
    expect(recording.events.filter(event => event.kind === 'localization-status')).toHaveLength(2);
  });
});

describe('exact normalized records', () => {
  it('reuses bounded blocks for bulk export reads while preserving every payload', async () => {
    const source = file(Array.from({ length: 128 }, () => framed(imu())));
    const records = await collect([source]);
    let reads = 0;
    const slice = source.slice.bind(source);
    source.slice = (...args) => { reads++; return slice(...args); };
    for (const original of records) expect((await readDecodedRecord([source], original.ref, { readAhead: true })).raw).toEqual(original.raw);
    expect(reads).toBeLessThan(10);
  });
  it('keeps concurrent random reads correct when different cache fills finish out of order', async () => {
    let seed = 1;
    const noise = Uint8Array.from({ length: 700_000 }, () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 24; });
    const payload = concat(imu(), protobuf.Writer.create().uint32(777 << 3 | 2).bytes(noise).finish());
    const source = file([framed(payload), framed(imu()), framed(payload)]);
    const records = await collect([source]);
    const decoded = await Promise.all([records[2], records[0], records[1]].map(item => readDecodedRecord([source], item.ref, { readAhead: true })));
    expect(decoded.map(item => item.raw)).toEqual([records[2].raw, records[0].raw, records[1].raw]);
  });
  it('preserves 64-bit ticks, generations, unknown fields, and original source references', async () => {
    const unknown = protobuf.Writer.create().uint32(777 << 3 | 2).string('future payload').finish();
    const bytes = concat(imu(), unknown);
    const encoded = framed(bytes);
    const values = await collect([file([encoded])]);
    expect(values).toHaveLength(1);
    expect(values[0].raw).toEqual(bytes);
    expect(values[0].ref).toEqual({ fileIndex: 0, offset: 8, length: encoded.length, ordinal: 0 });
    expect(values[0].record).toMatchObject({ kind: 'imu', timeNs, generation: 9007199254740993n, generationGap: 2n, angularVelocity: [1, -2, 3], linearAcceleration: [0, 0, 9.8] });
  });
  it('retains unknown records without inventing measurement times or setting the range to zero', async () => {
    const unknown = concat(raw({ sensor_id: 'future', generation: '12' }), protobuf.Writer.create().uint32(25 << 3 | 2).bytes(new Uint8Array([1, 2])).finish());
    const files = [file([framed(unknown), framed(raw({ sensor_id: 'startup', imu: {} })), framed(imu())])];
    const values = await collect(files);
    expect(values[0].record).toMatchObject({ kind: 'unknown', sensorId: 'future', timeNs: 0n });
    const recording = await indexRecording(files);
    expect(recording.recordCount).toBe(3);
    expect(recording.startNs).toBe(timeNs);
    expect(recording.endNs).toBe(timeNs);
    expect(recording.counts).toMatchObject({ unknown: 1, imu: 2, 'sensor:future': 1 });
    expect(recording.events.map(event => event.kind)).toEqual(['segment', 'gap']);
  });
  it('keeps absent poses and twists null and all real localization statuses and NaN scores', async () => {
    const records = [framed(raw({ sensor_id: 'odom', odometry: { timestamp: ticks } })), ...[-1, 0, 1, 2, 3].map(status => framed(raw({ sensor_id: 'localization', localization: { fixed_frame_pose: { timestamp: ticks }, localization_status: status, scan_match_score: NaN } })))];
    const recording = await indexRecording([file(records)]);
    expect(recording.odom[0]).toMatchObject({ pose: null, linearVelocity: null, angularVelocity: null });
    expect(recording.localization.map(value => value.status)).toEqual([-1, 0, 1, 2, 3]);
    expect(recording.localization.every(value => value.pose === null && Number.isNaN(value.score))).toBe(true);
    expect(recording.events.filter(event => event.kind === 'localization-status').map(event => event.status)).toEqual([-1, 0, 1, 2, 3]);
    expect(recording.events.some(event => ['mapping-start', 'mapping-end', 'relocalization'].includes(event.kind))).toBe(false);
    expect(Object.isFrozen(recording) && Object.isFrozen(recording.odom) && Object.isFrozen(recording.odom[0])).toBe(true);
  });
  it('keeps incomplete, non-finite, and near-zero quaternion poses unavailable', async () => {
    const invalid = [
      { translation: { x: 1 } },
      { rotation: { w: 1 } },
      { translation: {}, rotation: {} },
      { translation: {}, rotation: { w: 1e-15 } },
      { translation: { x: Infinity }, rotation: { w: 1 } },
      { translation: {}, rotation: { z: NaN, w: 1 } },
    ];
    const encoded = invalid.flatMap(value => [
      raw({ sensor_id: 'odom', odometry: { timestamp: ticks, pose: value } }),
      raw({ sensor_id: 'localization', localization: { fixed_frame_pose: { timestamp: ticks, pose: value } } }),
    ]);
    const files = [file(encoded.map(framed))];
    const values = await collect(files);
    expect(values.map(value => value.raw)).toEqual(encoded);
    const recording = await indexRecording(files);
    expect(recording.recordCount).toBe(12);
    expect(recording.odom.every(value => value.pose === null)).toBe(true);
    expect(recording.localization.every(value => value.pose === null)).toBe(true);
    expect(recording.startNs).toBe(timeNs);
  });
  it('validates a usable pose without normalizing the recorded quaternion', async () => {
    const encoded = raw({ sensor_id: 'odom', odometry: { timestamp: ticks, pose: { translation: { x: -2, y: 3, z: 0.125 }, rotation: { z: 2, w: 2 } } } });
    const decoded = (await collect([file([framed(encoded)])]))[0];
    expect(decoded.record).toMatchObject({ kind: 'odometry', pose: { position: [-2, 3, 0.125], orientation: [0, 0, 2, 2] } });
    expect(decoded.raw).toEqual(encoded);
  });
  it('uses recorded static nanoseconds and stores transforms without applying them to scan points', async () => {
    const stop = 1609511694715837806n;
    const data = raw({ sensor_id: 'left_laser', frame_id: 'LEFT_LIDAR', lidar_scan: { timestamp_start_ns: (stop - 100000000n).toString(), timestamp_stop_ns: stop.toString(), intensity_flag: true, points: [{ angle_rad: 0, distance_m: 2, intensity: 12, timestamp_ns: (stop - 1n).toString() }, { angle_rad: Math.PI / 2, distance_m: -1, timestamp_ns: '0' }] } });
    const tf = raw({ sensor_id: 'static_transforms', static_transforms: { timestamp_ns: '123', transforms: [{ parent_frame_id: 'BASE_LINK', child_frame_id: 'LEFT_LIDAR', transform: { translation: { x: 100 }, rotation: { w: 1 } } }] } });
    const files = [file([framed(tf), framed(data), framed(data)])];
    const recording = await indexRecording(files);
    expect(recording.staticTransforms[0].timeNs).toBe(123n);
    expect(recording.startNs).toBe(stop);
    expect(recording.scans.left).toHaveLength(2);
    const decoded = (await collect(files))[1].record;
    expect(decoded.kind).toBe('lidar');
    if (decoded.kind !== 'lidar') throw new Error('Expected raw lidar.');
    expect([...decoded.pointTimesNs]).toEqual([stop - 1n, 0n]);
    expect([...decoded.ranges]).toEqual([2, -1]);
    const frame = await readScanFrame(files, recording.scans.left[0].ref);
    expect([...frame.points].slice(0, 3)).toEqual([2, 0, 0]);
    expect(frame.points[4]).toBe(-1);
    expect(frame.relativeTimes[0]).toBe(-1e-9);
    expect(frame.intensities[0]).toBe(12);
    expect(frame.frameId).toBe('LEFT_LIDAR');
  });
  it('supports old Vector4f clouds, current timed clouds, and all six processed cloud IDs', async () => {
    const ids = ['left_lidar_point_cloud', 'right_lidar_point_cloud', 'fused_point_cloud', 'left_lidar_undistorted_point_cloud', 'right_lidar_undistorted_point_cloud', 'fused_undistorted_point_cloud'];
    const old = raw({ sensor_id: 'right_laser', frame_id: 'RIGHT_LIDAR', timed_point_cloud: { timestamp: ticks, origin: { x: 4 }, point_data_legacy: [{ x: 1, y: 2, z: 3, t: -0.125 }] } });
    const modern = ids.map(sensor_id => raw({ sensor_id, frame_id: 'BASE_LINK', timed_point_cloud: { timestamp: ticks, point_data: [{ position: { x: 5, y: 6, z: 7 }, time: -0.25 }] } }));
    const files = [file([old, ...modern].map(framed))];
    const values = await collect(files);
    expect(values).toHaveLength(7);
    expect(values.every(value => value.record.kind === 'cloud')).toBe(true);
    expect(values[1].record).toMatchObject({ timeNs });
    const recording = await indexRecording(files);
    expect(recording.counts.cloud).toBe(7);
    expect(recording.scans.right).toHaveLength(1);
    expect(recording.scans.undistorted).toHaveLength(1);
    expect(recording.scans.left).toHaveLength(0);
    const merged = await readScanFrame(files, recording.scans.undistorted[0].ref);
    expect(merged).toMatchObject({ sensorId: 'fused_undistorted_point_cloud', frameId: 'BASE_LINK', timeNs });
    expect([...merged.points]).toEqual([5, 6, 7]);
    const frame = await readScanFrame(files, recording.scans.right[0].ref);
    expect([...frame.points]).toEqual([1, 2, 3]);
    expect([...frame.relativeTimes]).toEqual([-0.125]);
    expect(Object.keys(recording).some(key => key === 'clouds')).toBe(false);
  });
  it('indexes a cloud-only recording in time order with lazy references across segments', async () => {
    const make = (offset: bigint) => raw({ sensor_id: 'fused_undistorted_point_cloud', frame_id: 'BASE_LINK', timed_point_cloud: { timestamp: (BigInt(ticks) + offset).toString(), point_data: [{ position: { x: 1, y: 2, z: 0 }, time: 0 }] } });
    const files = [file([framed(make(1000n))], 'segment_1.sensorlog'), file([framed(make(0n))], 'segment_2.sensorlog')];
    const recording = await indexRecording(files);
    expect(recording.scans.undistorted.map(frame => frame.timeNs)).toEqual([timeNs, timeNs + 100000n]);
    expect(recording.scans.left).toHaveLength(0);
    expect(recording.scans.right).toHaveLength(0);
    expect(Object.isFrozen(recording.scans.undistorted)).toBe(true);
    for (const indexed of recording.scans.undistorted) {
      const frame = await readScanFrame(files, indexed.ref);
      expect(frame.timeNs).toBe(indexed.timeNs);
      expect([...frame.points]).toEqual([1, 2, 0]);
      expect([...frame.relativeTimes]).toEqual([0]);
    }
  });
  it('uses the provided file order for iteration and lazy references', async () => {
    const files = [file([framed(imu())], 'segment_2.sensorlog'), file([framed(imu())], 'segment_1.sensorlog')];
    const values = await collect(files);
    expect(values.map(value => value.ref.fileIndex)).toEqual([0, 1]);
    expect(values.map(value => value.ref.ordinal)).toEqual([0, 1]);
    const recording = await indexRecording(files);
    expect(recording.files.map(value => value.name)).toEqual(['segment_2.sensorlog', 'segment_1.sensorlog']);
    expect(recording.imu).toHaveLength(2);
    expect(recording.events.filter(event => event.kind === 'segment')).toHaveLength(2);
  });
  it('converts host double seconds without a second epoch-sized rounding', async () => {
    const value = (await collect([file([framed(raw({ sensor_id: 'wheel_motion', wheel_motion: { timestamp: 1609511694.638999939, left_speed_mmps: -22, right_speed_mmps: 30 } }))])]))[0].record;
    expect(value).toMatchObject({ kind: 'wheel', timeNs: 1609511694638999939n, leftMmps: -22, rightMmps: 30 });
  });
});

describe('lazy decoded source records', () => {
  it('reads exact references in caller order, including unknown payloads and original bytes', async () => {
    const unknown = concat(raw({ sensor_id: 'future' }), protobuf.Writer.create().uint32(25 << 3 | 2).bytes(new Uint8Array([5])).finish());
    const files = [file([framed(imu()), framed(unknown)], 'segment_1.sensorlog'), file([framed(imu())], 'segment_2.sensorlog')];
    const values = await collect(files);
    for (const original of [...values].reverse()) {
      const decoded = await readDecodedRecord(files, original.ref);
      expect(decoded.record).toEqual(original.record);
      expect(decoded.raw).toEqual(original.raw);
      expect(decoded.ref).toEqual(original.ref);
      expect(Object.isFrozen(decoded.ref)).toBe(true);
    }
  });
  it('limits source reads to the referenced frame and its magic header', async () => {
    const encoded = framed(imu());
    const source = file([encoded, new Uint8Array(2 * 1024 * 1024)]);
    const ranges: [number, number][] = [];
    const originalSlice = source.slice.bind(source);
    Object.defineProperty(source, 'slice', { value: (start = 0, end = source.size) => {
      ranges.push([start, end]);
      if (end - start > encoded.length) throw new Error('Unrelated source bytes were read.');
      return originalSlice(start, end);
    } });
    const decoded = await readDecodedRecord([source], { fileIndex: 0, offset: 8, length: encoded.length, ordinal: 0 });
    expect(decoded.raw).toEqual(imu());
    expect(ranges).toEqual([[0, 8], [8, 8 + encoded.length]]);
  });
  it('rejects invalid references, mismatched length headers, bad magic, and corrupt gzip', async () => {
    const encoded = framed(imu());
    const source = file([encoded, encoded]);
    const ref = { fileIndex: 0, offset: 8, length: encoded.length, ordinal: 0 };
    for (const invalid of [{ ...ref, fileIndex: -1 }, { ...ref, ordinal: -1 }, { ...ref, offset: 8.5 }, { ...ref, length: 25 }, { ...ref, offset: source.size }]) {
      await expect(readDecodedRecord([source], invalid)).rejects.toThrow(/Invalid source/);
    }
    await expect(readDecodedRecord([source], { ...ref, length: encoded.length + 1 })).rejects.toThrow(/record header/);
    await expect(readDecodedRecord([source], { ...ref, offset: 9 })).rejects.toThrow(/record header/);
    const badMagic = new File([concat(new Uint8Array(8), encoded)], 'record.log');
    await expect(readDecodedRecord([badMagic], ref)).rejects.toThrow(/magic/);
    const corrupt = encoded.slice();
    corrupt[corrupt.length - 8] ^= 1;
    await expect(readDecodedRecord([file([corrupt])], ref)).rejects.toThrow(/corrupt record/);
    const controller = new AbortController();
    controller.abort();
    await expect(readDecodedRecord([source], ref, { signal: controller.signal })).rejects.toThrow();
  });
});

describe('framing failures and incomplete evidence', () => {
  it('rejects bad magic and complete gzip or protobuf corruption', async () => {
    await expect(indexRecording([new File(['invalid!'], 'record.log')])).rejects.toThrow(/magic/);
    const corrupt = framed(imu());
    corrupt[corrupt.length - 8] ^= 1;
    await expect(indexRecording([file([corrupt, framed(imu())])])).rejects.toThrow(/corrupt record/);
    await expect(indexRecording([file([framed(new Uint8Array([0x52, 0x08, 0xff]))])])).rejects.toThrow(/corrupt record/);
  });
  it('rejects damaged interior lengths even when they claim the rest of the file is a tail', async () => {
    const damaged = concat(u64(99999999n), new Uint8Array([1, 2, 3]), framed(imu()));
    await expect(indexRecording([file([damaged])])).rejects.toThrow(/corrupt interior record header/);
  });
  it('warns on an incomplete final payload or header and retains complete records', async () => {
    const valid = framed(imu());
    for (const tail of [new Uint8Array([1, 2, 3]), concat(u64(1000n), new Uint8Array([0x1f, 0x8b, 8]))]) {
      const warnings: string[] = [];
      const files = [file([valid, tail])];
      const recording = await indexRecording(files, { onProgress: progress => { if (progress.phase === 'warning') warnings.push(progress.detail!); } });
      expect(recording.recordCount).toBe(1);
      expect(recording.warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`${8 + valid.length}`);
      expect(warnings[0]).toContain(`${tail.length} source bytes retained`);
      expect((await collect(files))[0].raw).toEqual(imu());
    }
  });
  it('rejects an incomplete earlier segment and invalid scan references', async () => {
    const incomplete = file([framed(imu()), new Uint8Array([1])], 'segment_1.sensorlog');
    await expect(indexRecording([incomplete, file([], 'segment_2.sensorlog')])).rejects.toThrow(/incomplete interior/);
    await expect(readScanFrame([file([framed(imu())])], { fileIndex: 0, offset: 8, length: framed(imu()).length, ordinal: 0 })).rejects.toThrow(/not a scan/);
    await expect(readScanFrame([], { fileIndex: 0, offset: 8, length: 8, ordinal: 0 })).rejects.toThrow(/Invalid source/);
  });
  it('honors cancellation and leaves empty recordings without fabricated measurements', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(indexRecording([file([framed(imu())])], { signal: controller.signal })).rejects.toThrow();
    expect(await indexRecording([file([])])).toMatchObject({ recordCount: 0, startNs: 0n, endNs: 0n, events: [] });
  });
});

describe('BOOTTIME recorder', () => {
  const header = (boot_id: string, capture?: { capture_boottime_ns: string; capture_realtime_ns: string }) => framed(raw({
    ...capture,
    clock_metadata: { measurement_clock: 1, format_version: 2, boot_id, timestamp_ticks_per_second: 10000000 },
  }));
  const sample = (seconds: number, wall: string) => framed(raw({
    capture_boottime_ns: String(seconds * 1e9), capture_realtime_ns: wall,
    imu: { timestamp: String(seconds * 1e7) },
  }));

  it('indexes clock steps without extending the measurement range or rounding epoch nanoseconds', async () => {
    const rec = await indexRecording([file([header('abc'), sample(10, '1797256835414598058'),
      sample(11, '1797256836414599000'), sample(12, '1765688800057981597')])]);
    expect(rec.clockSegments).toEqual([
      { timeNs: 10_000000000n, endNs: 11_000000000n, offsetNs: 10_000000000n - 1797256835414598058n },
      { timeNs: 12_000000000n, endNs: 12_000000000n, offsetNs: 12_000000000n - 1765688800057981597n },
    ]);
    expect(rec.startNs).toBe(10_000000000n);
    expect(rec.endNs).toBe(12_000000000n);
  });

  it('ignores late segment headers and replayed static transforms for clock alignment', async () => {
    const lateHeader = header('a', { capture_boottime_ns: '11004000000', capture_realtime_ns: '111004000000' });
    const tf = framed(raw({
      capture_boottime_ns: '1000000000', capture_realtime_ns: '101000000000',
      static_transforms: { timestamp_ns: '1000000000' },
    }));
    const rec = await indexRecording([
      file([header('a'), tf, sample(10, '110000000000')], 'segment_1.log'),
      file([lateHeader, tf, sample(11, '111000000000')], 'segment_2.log'),
    ]);
    expect(rec.staticTransforms).toHaveLength(2);
    expect(rec.clockSegments).toEqual([
      { timeNs: 10_000000000n, endNs: 11_000000000n, offsetNs: -100_000000000n },
    ]);
  });

  it('still rejects out-of-order measurement captures', async () => {
    await expect(indexRecording([file([header('a'), sample(11, '111000000000'),
      sample(10, '110000000000')])])).rejects.toThrow(/开机时间回退/);
  });

  it('rejects cross-boot and missing clock pairs', async () => {
    await expect(indexRecording([file([header('a'), header('b')])])).rejects.toThrow(/boot_id/);
    await expect(indexRecording([file([header('a')])])).rejects.toThrow(/双时钟/);
  });
});

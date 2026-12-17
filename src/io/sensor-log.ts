import { addClockSample } from './clock';
import protobuf from 'protobufjs';
import Long from 'long';
import { gunzipSync } from 'fflate';
import schema from './sensor-schema.json';
import type {
  CloudRecord, DecodedRecord, JobOptions, LidarRecord, Pose, RecordMeta, RecordRef,
  Recording, ScanFrame, SensorRecord, TimelineEvent, Transform, Vec3,
} from '../domain';

protobuf.util.Long = Long;
protobuf.configure();
const entryType = protobuf.Root.fromJSON(schema).lookupType('robot_recorder.proto.SensorLogEntry');
const MAGIC = 0x7b1d1f7b5bf501dbn;
const CHUNK_BYTES = 1024 * 1024;
const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const validatedFileHeaders = new WeakSet<File>();
const randomReaders = new WeakMap<File, FileReader>();
const recordName = /^record_(\d{8}_\d{6})(?:_(\d+))?\.log$/;
const segmentName = /^segment_(\d+)\.(?:sensorlog|log)$/;
const payloadNames = ['imu', 'odometry', 'timed_point_cloud', 'localization', 'static_transforms', 'lidar_scan', 'wheel_motion', 'clock_metadata'] as const;
type PayloadName = typeof payloadNames[number];
type WireLong = Long | number | string | bigint;
type WireVector = { x?: number; y?: number; z?: number };
type WirePose = { translation?: WireVector; rotation?: WireVector & { w?: number } };
type WireCloud = { timestamp?: WireLong; origin?: WireVector; point_data?: { position?: WireVector; time?: number }[]; point_data_legacy?: (WireVector & { t?: number })[]; intensities?: number[] };
type WireEntry = {
  sensor_id?: string; frame_id?: string; generation?: WireLong; generation_gap?: WireLong;
  sensor_data?: PayloadName;
  capture_boottime_ns?: WireLong; capture_realtime_ns?: WireLong;
  clock_metadata?: { measurement_clock: number; boot_id: string; timestamp_ticks_per_second: number };
  imu?: { timestamp?: WireLong; angular_velocity?: WireVector; linear_acceleration?: WireVector };
  odometry?: { timestamp?: WireLong; pose?: WirePose; linear_velocity?: WireVector; angular_velocity?: WireVector };
  timed_point_cloud?: WireCloud;
  localization?: { fixed_frame_pose?: { timestamp?: WireLong; pose?: WirePose }; localization_status?: number; scan_match_score?: number };
  static_transforms?: { timestamp_ns?: WireLong; transforms?: { parent_frame_id?: string; child_frame_id?: string; transform?: WirePose }[] };
  lidar_scan?: { timestamp_start_ns?: WireLong; timestamp_stop_ns?: WireLong; model_code?: number; error_code?: number; intensity_flag?: boolean; speed_rpm?: number; points?: { angle_rad?: number; distance_m?: number; intensity?: number; timestamp_ns?: WireLong }[] };
  wheel_motion?: { timestamp?: number; left_speed_mmps?: number; right_speed_mmps?: number; linear_velocity_mps?: number; angular_velocity_radps?: number };
};

function pathOf(file: File): string {
  return file.webkitRelativePath || file.name;
}

export function prepareRecordingFiles(files: readonly File[]): File[] {
  const candidates = files.filter(file => recordName.test(file.name) || segmentName.test(file.name) || /(?:\.sensorlog|^record\.log)$/.test(file.name));
  if (!candidates.length) throw new Error('No record.log or sensorlog files found.');
  const identifiers = new Set<string>();
  for (const file of candidates) {
    const numbered = segmentName.exec(file.name);
    const timestamped = recordName.exec(file.name);
    const identifier = numbered ? `segment:${BigInt(numbered[1])}` : timestamped ? `record:${timestamped[1]}:${BigInt(timestamped[2] || 0)}` : file.name;
    if (identifiers.has(identifier)) throw new Error(`Duplicate recording segment ${file.name}.`);
    identifiers.add(identifier);
  }
  if (candidates.length === 1) return [...candidates];
  const timestamped = candidates.every(file => recordName.test(file.name));
  const numbered = candidates.every(file => segmentName.test(file.name));
  if (!timestamped && !numbered) throw new Error('Mixed recording segment formats. Select one recording session.');
  return [...candidates].sort((a, b) => {
    if (numbered) return compareBigInt(BigInt(segmentName.exec(a.name)![1]), BigInt(segmentName.exec(b.name)![1]));
    const aa = recordName.exec(a.name)!;
    const bb = recordName.exec(b.name)!;
    return aa[1].localeCompare(bb[1]) || compareBigInt(BigInt(aa[2] || 0), BigInt(bb[2] || 0));
  });
}

function compareBigInt(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function integer(value: WireLong | undefined): bigint {
  return value === undefined ? 0n : BigInt(value.toString());
}

function vector(value: WireVector | undefined): Vec3 {
  return [value?.x ?? 0, value?.y ?? 0, value?.z ?? 0];
}

function pose(value: WirePose | undefined): Pose | null {
  if (!value?.translation || !value.rotation) return null;
  const position = vector(value.translation);
  const orientation: Pose['orientation'] = [value.rotation.x ?? 0, value.rotation.y ?? 0, value.rotation.z ?? 0, value.rotation.w ?? 0];
  const norm = Math.hypot(...orientation);
  if (!position.every(Number.isFinite) || !orientation.every(Number.isFinite) || !Number.isFinite(norm) || norm < 1e-12) return null;
  return { position, orientation };
}

function secondsToNs(seconds: number): bigint {
  if (!Number.isFinite(seconds)) throw new Error('Non-finite wheel measurement timestamp.');
  const whole = Math.floor(seconds);
  return BigInt(whole) * 1_000_000_000n + BigInt(Math.round((seconds - whole) * 1e9));
}

function cloudRecord(entry: WireEntry, meta: RecordMeta): CloudRecord {
  const cloud = entry.timed_point_cloud!;
  const modern = cloud.point_data ?? [];
  const legacy = cloud.point_data_legacy ?? [];
  const length = modern.length || legacy.length;
  const points = new Float32Array(length * 3);
  const relativeTimes = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const point = modern.length ? modern[i].position : legacy[i];
    points.set(vector(point), i * 3);
    relativeTimes[i] = modern.length ? modern[i].time ?? 0 : legacy[i].t ?? 0;
  }
  return { ...meta, kind: 'cloud', timeNs: integer(cloud.timestamp) * 100n, points, relativeTimes, origin: vector(cloud.origin) };
}

function normalize(entry: WireEntry): SensorRecord {
  const meta: RecordMeta = {
    timeNs: 0n, sensorId: entry.sensor_id ?? '', frameId: entry.frame_id ?? '',
    generation: integer(entry.generation), generationGap: integer(entry.generation_gap),
  };
  const kind = entry.sensor_data ?? payloadNames.find(name => entry[name] != null);
  switch (kind) {
    case 'clock_metadata': {
      const clock = entry.clock_metadata!;
      return { ...meta, kind: 'clock', domain: clock.measurement_clock, bootId: clock.boot_id, ticks: clock.timestamp_ticks_per_second };
    }
    case 'imu': {
      const data = entry.imu!;
      return { ...meta, kind: 'imu', timeNs: integer(data.timestamp) * 100n, angularVelocity: vector(data.angular_velocity), linearAcceleration: vector(data.linear_acceleration) };
    }
    case 'odometry': {
      const data = entry.odometry!;
      return { ...meta, kind: 'odometry', timeNs: integer(data.timestamp) * 100n, pose: pose(data.pose), linearVelocity: data.linear_velocity ? vector(data.linear_velocity) : null, angularVelocity: data.angular_velocity ? vector(data.angular_velocity) : null };
    }
    case 'localization': {
      const data = entry.localization!;
      return { ...meta, kind: 'localization', timeNs: integer(data.fixed_frame_pose?.timestamp) * 100n, pose: pose(data.fixed_frame_pose?.pose), status: data.localization_status ?? 0, score: data.scan_match_score ?? 0 };
    }
    case 'wheel_motion': {
      const data = entry.wheel_motion!;
      return { ...meta, kind: 'wheel', timeNs: secondsToNs(data.timestamp ?? 0), leftMmps: data.left_speed_mmps ?? 0, rightMmps: data.right_speed_mmps ?? 0, linearVelocity: data.linear_velocity_mps ?? 0, angularVelocity: data.angular_velocity_radps ?? 0 };
    }
    case 'static_transforms': {
      const data = entry.static_transforms!;
      const transforms: Transform[] = [];
      for (const tf of data.transforms ?? []) {
        const value = pose(tf.transform);
        if (value) transforms.push({ ...value, parent: tf.parent_frame_id ?? '', child: tf.child_frame_id ?? '' });
      }
      return { ...meta, kind: 'static', timeNs: integer(data.timestamp_ns), transforms };
    }
    case 'timed_point_cloud': return cloudRecord(entry, meta);
    case 'lidar_scan': {
      const data = entry.lidar_scan!;
      const points = data.points ?? [];
      return {
        ...meta, kind: 'lidar', timeNs: integer(data.timestamp_stop_ns), startNs: integer(data.timestamp_start_ns),
        angles: Float64Array.from(points, point => point.angle_rad ?? 0),
        ranges: Float64Array.from(points, point => point.distance_m ?? 0),
        intensities: Float64Array.from(points, point => point.intensity ?? 0),
        pointTimesNs: BigUint64Array.from(points, point => integer(point.timestamp_ns)),
        hasIntensity: data.intensity_flag ?? false, modelCode: data.model_code ?? 0,
        errorCode: data.error_code ?? 0, speedRpm: data.speed_rpm ?? 0,
      };
    }
    default: return { ...meta, kind: 'unknown' };
  }
}

class FileReader {
  private start = 0;
  private bytes = new Uint8Array();
  constructor(private readonly file: File, private readonly signal?: AbortSignal) {}

  async read(offset: number, length: number): Promise<Uint8Array> {
    this.signal?.throwIfAborted();
    if (offset < this.start || offset + length > this.start + this.bytes.length) {
      const bytes = new Uint8Array(await this.file.slice(offset, Math.min(this.file.size, offset + Math.max(CHUNK_BYTES, length))).arrayBuffer());
      this.signal?.throwIfAborted();
      this.start = offset;
      this.bytes = bytes;
      return bytes.subarray(0, length);
    }
    return this.bytes.subarray(offset - this.start, offset - this.start + length);
  }
}

function uint64(bytes: Uint8Array): bigint {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0, true);
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ value >>> 1 : value >>> 1;
  return value >>> 0;
});

function decode(payload: Uint8Array): Omit<DecodedRecord, 'ref'> {
  if (payload.length < 18 || payload[0] !== 0x1f || payload[1] !== 0x8b || payload[2] !== 8) throw new Error('Invalid gzip record.');
  const footer = new DataView(payload.buffer, payload.byteOffset + payload.length - 8, 8);
  if (footer.getUint32(4, true) > MAX_RECORD_BYTES) throw new Error('Decompressed record exceeds the 64 MiB safety limit.');
  const raw = gunzipSync(payload);
  let crc = 0xffffffff;
  for (const byte of raw) crc = crcTable[(crc ^ byte) & 255] ^ crc >>> 8;
  if (((crc ^ 0xffffffff) >>> 0) !== footer.getUint32(0, true) || raw.length !== footer.getUint32(4, true)) throw new Error('Gzip checksum or size mismatch.');
  const entry = entryType.decode(raw) as unknown as WireEntry;
  const bootNs = integer(entry.capture_boottime_ns), realNs = integer(entry.capture_realtime_ns);
  return { record: normalize(entry), raw, capture: bootNs > 0n && realNs > 0n ? { bootNs, realNs } : undefined };
}

async function followingRecord(reader: FileReader, offset: number, end: number): Promise<number | null> {
  for (let start = offset + 8; start + 26 <= end; start += CHUNK_BYTES - 32) {
    const block = await reader.read(start, Math.min(CHUNK_BYTES, end - start));
    for (let i = 8; i + 18 <= block.length; i++) {
      if (block[i] !== 0x1f || block[i + 1] !== 0x8b || block[i + 2] !== 8) continue;
      const candidate = start + i - 8;
      const length = uint64(block.subarray(i - 8, i));
      if (length < 18n || length > BigInt(MAX_RECORD_BYTES) || length > BigInt(end - candidate - 8)) continue;
      try {
        decode(await reader.read(candidate + 8, Number(length)));
        return candidate;
      } catch {
      }
    }
  }
  return null;
}

async function* records(files: readonly File[], options: JobOptions, warn: (message: string) => void): AsyncGenerator<DecodedRecord> {
  let ordinal = 0;
  let bytesDone = 0;
  const total = files.reduce((sum, file) => sum + file.size, 0);
  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    const file = files[fileIndex];
    const reader = new FileReader(file, options.signal);
    if (file.size < 8 || uint64(await reader.read(0, 8)) !== MAGIC) throw new Error(`${pathOf(file)}: bad ProtoStream magic.`);
    validatedFileHeaders.add(file);
    let offset = 8;
    while (offset < file.size) {
      options.signal?.throwIfAborted();
      const remaining = file.size - offset;
      const length = remaining >= 8 ? uint64(await reader.read(offset, 8)) : null;
      if (length === null || length > BigInt(remaining - 8)) {
        const following = length === null ? null : await followingRecord(reader, offset, file.size);
        if (following !== null) throw new Error(`${pathOf(file)}: corrupt interior record header at byte ${offset}; valid following record at byte ${following}.`);
        const message = `${pathOf(file)}: incomplete final record at byte ${offset}; ${remaining} source bytes retained${length === null ? ', partial length header' : `, declared payload ${length} bytes`}.`;
        if (fileIndex < files.length - 1) throw new Error(message.replace('incomplete final', 'incomplete interior'));
        warn(message);
        break;
      }
      if (length > BigInt(MAX_RECORD_BYTES)) throw new Error(`${pathOf(file)}: compressed record at byte ${offset} exceeds the 64 MiB safety limit.`);
      const size = Number(length);
      let decoded: Omit<DecodedRecord, 'ref'>;
      try {
        decoded = decode(await reader.read(offset + 8, size));
      } catch (error) {
        throw new Error(`${pathOf(file)}: corrupt record at byte ${offset}. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      const ref = Object.freeze({ fileIndex, offset, length: size + 8, ordinal: ordinal++ });
      yield { ...decoded, ref };
      offset += size + 8;
      if (ordinal % 256 === 0) options.onProgress?.({ phase: 'index', done: bytesDone + offset, total, detail: file.name });
    }
    bytesDone += file.size;
    options.onProgress?.({ phase: 'index', done: bytesDone, total, detail: file.name });
  }
}

export async function* iterateRecords(files: readonly File[], options: JobOptions = {}): AsyncGenerator<DecodedRecord> {
  yield* records(files, options, message => {
    if (options.onProgress) options.onProgress({ phase: 'warning', done: 0, total: 0, detail: message });
    else console.warn(message);
  });
}

function freezePose(value: Pose | null): void {
  if (!value) return;
  Object.freeze(value.position);
  Object.freeze(value.orientation);
  Object.freeze(value);
}

function freezeRecord(record: SensorRecord): void {
  switch (record.kind) {
    case 'imu': Object.freeze(record.angularVelocity); Object.freeze(record.linearAcceleration); break;
    case 'odometry':
      freezePose(record.pose);
      if (record.linearVelocity) Object.freeze(record.linearVelocity);
      if (record.angularVelocity) Object.freeze(record.angularVelocity);
      break;
    case 'localization': freezePose(record.pose); break;
    case 'static':
      for (const transform of record.transforms) freezePose(transform);
      Object.freeze(record.transforms);
      break;
  }
  Object.freeze(record);
}

export async function indexRecording(files: readonly File[], options: JobOptions = {}): Promise<Recording> {
  const recording: Recording = {
    files: files.map(file => Object.freeze({ name: file.name, size: file.size, relativePath: pathOf(file) })),
    startNs: 0n, endNs: 0n, recordCount: 0, counts: {}, warnings: [], imu: [], odom: [],
    localization: [], wheel: [], staticTransforms: [], scans: { left: [], right: [], undistorted: [] }, events: [],
  };
  const segments = new Set<number>();
  let lastStatus: number | undefined, lastStatusSession: string | undefined;
  let bootId: string | undefined;
  for await (const { record, ref, capture } of records(files, options, message => {
    recording.warnings.push(message);
    options.onProgress?.({ phase: 'warning', done: 0, total: 0, detail: message });
  })) {
    if (record.kind === 'clock') {
      if (bootId === undefined && recording.startNs > 0n) throw new Error('请将旧版录制和开机时间录制分开导入。');
      if (record.domain !== 1 || record.ticks !== 10_000_000) throw new Error('不支持此录制的时钟或时间戳频率。');
      if (bootId !== undefined && record.bootId !== bootId) throw new Error('录制跨越设备重启，请按 boot_id 分开导入。');
      bootId = record.bootId;
      recording.clockSegments ??= [];
    }
    // Headers may postdate queued measurements and replay old static transforms.
    if (capture && recording.clockSegments && record.kind !== 'static' && record.kind !== 'clock') {
      addClockSample(recording.clockSegments, capture.bootNs, capture.realNs);
    }
    recording.recordCount++;
    recording.counts[record.kind] = (recording.counts[record.kind] ?? 0) + 1;
    const sensorKey = `sensor:${record.sensorId}`;
    recording.counts[sensorKey] = (recording.counts[sensorKey] ?? 0) + 1;
    const measurement = record.timeNs > 0n && record.kind !== 'static' && record.kind !== 'unknown';
    if (measurement && recording.clockSegments && !capture) throw new Error('开机时间录制中有测量记录缺少双时钟采样，请检查是否混入旧版录制。');
    if (measurement) {
      if (recording.startNs === 0n || record.timeNs < recording.startNs) recording.startNs = record.timeNs;
      if (record.timeNs > recording.endNs) recording.endNs = record.timeNs;
      if (!segments.has(ref.fileIndex)) {
        segments.add(ref.fileIndex);
        recording.events.push({ timeNs: record.timeNs, kind: 'segment', label: files[ref.fileIndex].name, source: pathOf(files[ref.fileIndex]), detail: `Source file ${ref.fileIndex + 1}; first measurement at source record ${ref.ordinal + 1}.` });
      }
    }
    if (record.generationGap > 0n && record.timeNs > 0n) recording.events.push({ timeNs: record.timeNs, kind: 'gap', label: `${record.sensorId} generation gap`, source: record.sensorId, detail: `${record.generationGap} source generations missing before generation ${record.generation}.` });
    switch (record.kind) {
      case 'imu': recording.imu.push(record); break;
      case 'odometry': recording.odom.push(record); break;
      case 'wheel': recording.wheel.push(record); break;
      case 'static': recording.staticTransforms.push(record); break;
      case 'localization':
        recording.localization.push(record);
        const statusSession = pathOf(files[ref.fileIndex]).split('/').slice(0, -1).join('/');
        if ((record.status !== lastStatus || lastStatusSession !== statusSession) && record.timeNs > 0n) {
          recording.events.push({ timeNs: record.timeNs, kind: 'localization-status', label: `Localization status ${record.status}`, status: record.status, source: record.sensorId, detail: lastStatus === undefined ? 'First recorded localization status.' : `Recorded status changed from ${lastStatus} to ${record.status}.` });
          lastStatus = record.status; lastStatusSession = statusSession;
        }
        break;
      case 'lidar':
      case 'cloud': {
        const side = record.sensorId === 'left_laser' ? 'left' : record.sensorId === 'right_laser' ? 'right' : record.kind === 'cloud' && record.sensorId === 'fused_undistorted_point_cloud' ? 'undistorted' : null;
        if (side) recording.scans[side].push(Object.freeze({ timeNs: record.timeNs, ref, sensorId: record.sensorId, frameId: record.frameId, pointCount: record.kind === 'lidar' ? record.ranges.length : record.points.length / 3 }));
        break;
      }
    }
    if (record.kind !== 'lidar' && record.kind !== 'cloud') freezeRecord(record);
  }
  if (recording.clockSegments) {
    for (const segment of recording.clockSegments) Object.freeze(segment);
    Object.freeze(recording.clockSegments);
    const count = recording.clockSegments.length;
    if (!count) throw new Error('开机时间录制缺少有效的双时钟采样。');
    if (count > 1) recording.warnings.push(`检测到 ${count - 1} 次系统时间跳变，已按开机时间分段对齐日志。`);
  }
  const timedArrays = [recording.imu, recording.odom, recording.localization, recording.wheel, recording.staticTransforms, recording.scans.left, recording.scans.right, recording.scans.undistorted, recording.events];
  for (const values of timedArrays) {
    values.sort((a, b) => compareBigInt(a.timeNs, b.timeNs));
    Object.freeze(values);
  }
  for (const event of recording.events) Object.freeze(event);
  Object.freeze(recording.files);
  Object.freeze(recording.counts);
  Object.freeze(recording.warnings);
  Object.freeze(recording.scans);
  return Object.freeze(recording);
}

function scanFrame(record: LidarRecord | CloudRecord): ScanFrame {
  if (record.kind === 'cloud') return { timeNs: record.timeNs, frameId: record.frameId, sensorId: record.sensorId, points: record.points, relativeTimes: Float64Array.from(record.relativeTimes), intensities: new Float64Array() };
  const points = new Float32Array(record.ranges.length * 3);
  const relativeTimes = new Float64Array(record.ranges.length);
  for (let i = 0; i < record.ranges.length; i++) {
    points[i * 3] = record.ranges[i] * Math.cos(record.angles[i]);
    points[i * 3 + 1] = record.ranges[i] * Math.sin(record.angles[i]);
    relativeTimes[i] = Number(record.pointTimesNs[i] - record.timeNs) / 1e9;
  }
  return { timeNs: record.timeNs, frameId: record.frameId, sensorId: record.sensorId, points, relativeTimes, intensities: record.intensities };
}

export async function readDecodedRecord(files: readonly File[], ref: RecordRef, options: JobOptions & { readAhead?: boolean } = {}): Promise<DecodedRecord> {
  options.signal?.throwIfAborted();
  const file = files[ref.fileIndex];
  if (!file || !Number.isSafeInteger(ref.fileIndex) || ref.fileIndex < 0 || !Number.isSafeInteger(ref.offset) || !Number.isSafeInteger(ref.length) || !Number.isSafeInteger(ref.ordinal) || ref.ordinal < 0 || ref.offset < 8 || ref.length < 26 || ref.length > MAX_RECORD_BYTES + 8 || !Number.isSafeInteger(ref.offset + ref.length) || ref.offset + ref.length > file.size) throw new Error('Invalid source record reference.');
  if (!validatedFileHeaders.has(file)) {
    const header = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    options.signal?.throwIfAborted();
    if (header.length !== 8 || uint64(header) !== MAGIC) throw new Error(`${pathOf(file)}: bad ProtoStream magic.`);
    validatedFileHeaders.add(file);
  }
  let reader = randomReaders.get(file);
  if (!reader) { reader = new FileReader(file); randomReaders.set(file, reader); }
  const bytes = options.readAhead && ref.length <= CHUNK_BYTES ? await reader.read(ref.offset, ref.length) : new Uint8Array(await file.slice(ref.offset, ref.offset + ref.length).arrayBuffer());
  options.signal?.throwIfAborted();
  if (bytes.length !== ref.length || uint64(bytes.subarray(0, 8)) !== BigInt(ref.length - 8)) throw new Error('Source record reference does not match the record header.');
  try {
    return { ...decode(bytes.subarray(8)), ref: Object.freeze({ ...ref }) };
  } catch (error) {
    throw new Error(`${pathOf(file)}: corrupt record at byte ${ref.offset}. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export async function readScanFrame(files: readonly File[], ref: RecordRef): Promise<ScanFrame> {
  const { record } = await readDecodedRecord(files, ref);
  if (record.kind !== 'lidar' && record.kind !== 'cloud') throw new Error('Source reference is not a scan.');
  return scanFrame(record);
}

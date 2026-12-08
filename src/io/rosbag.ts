import { parse } from '@foxglove/rosmsg';
import { MessageWriter } from '@foxglove/rosmsg2-serialization';
import { strToU8, Zip, ZipPassThrough } from 'fflate';
import initSqlJs, { type Database, type Statement } from 'sql.js';
import { stringify } from 'yaml';
import type { BagExportSettings, CloudRecord, ExportResult, JobOptions, LidarRecord, OdomRecord, Pose, Quaternion, Recording, RecordRef, SessionContext, Transform, Vec3 } from '../domain';
import { phaseSegments } from './events';
import { iterateRecords, readDecodedRecord } from './sensor-log';
import schemas from './ros-schemas.json';

const DATABASE_TARGET_BYTES = 32 * 1024 * 1024;
const MAX_BLOB_BYTES = 2 * 1024 * 1024 * 1024;
const SOURCE_CHUNK_BYTES = 1024 * 1024;
const BILLION = 1_000_000_000n;
const BAG_DIRECTORY = 'smart_ros2_bag';
const SCAN_ANGLE_INCREMENT = 0.8 * Math.PI / 180;
const SCAN_RANGES = { left: { range: [0.01, 30], angles: [[0, 0.523598776], [3.14159265, 6.28318531]] }, right: { range: [0.01, 30], angles: [[2.617993878, 6.28318531]] } };
const wasmUrl = new URL('../../node_modules/sql.js/dist/sql-wasm.wasm', import.meta.url).href;
type RosType = keyof typeof schemas;
type Topic = { id: number; name: string; type: RosType; writer: MessageWriter; qos: string; count: number };
type FileSummary = { path: string; starting_time: { nanoseconds_since_epoch: bigint }; duration: { nanoseconds: bigint }; message_count: number };

function messageDefinition(type: RosType): string {
  const visited = new Set<string>([type]);
  let definition = schemas[type];
  const append = (name: RosType) => {
    for (const match of schemas[name].matchAll(/^([\w/]+)(?:\[[^\]]*\])?\s/gm)) {
      const dependency = match[1] as RosType;
      if (dependency in schemas && !visited.has(dependency)) {
        visited.add(dependency);
        definition += `\n\n===\nMSG: ${dependency}\n${schemas[dependency]}`;
        append(dependency);
      }
    }
  };
  append(type);
  return definition;
}

function stamp(timeNs: bigint) {
  let sec = timeNs / BILLION;
  let nanosec = timeNs % BILLION;
  if (nanosec < 0n) { sec -= 1n; nanosec += BILLION; }
  if (sec < -2147483648n || sec > 2147483647n) throw new Error('A measurement timestamp is outside the ROS 2 Time range. Original source bytes remain available in the input files.');
  return { sec: Number(sec), nanosec: Number(nanosec) };
}

function header(timeNs: bigint, frame: string) { return { stamp: stamp(timeNs), frame_id: frame }; }
function vector(value: Vec3) { return { x: value[0], y: value[1], z: value[2] }; }
function quaternion(value: Quaternion) { return { x: value[0], y: value[1], z: value[2], w: value[3] }; }
function pose(value: Pose) { return { position: vector(value.position), orientation: quaternion(value.orientation) }; }
function normalizedPose(value: Pose | null): Pose | null {
  if (!value || !value.position.every(Number.isFinite)) return null;
  const norm = Math.hypot(...value.orientation);
  return Number.isFinite(norm) && norm >= 1e-12 ? { position: value.position, orientation: value.orientation.map(component => component / norm) as Quaternion } : null;
}
function transform(value: Transform, timeNs: bigint) {
  return { header: header(timeNs, value.parent), child_frame_id: value.child, transform: { translation: vector(value.position), rotation: quaternion(value.orientation) } };
}
function json(value: unknown) {
  return JSON.stringify(value, (_, item: unknown) => typeof item === 'bigint' ? item.toString() : typeof item === 'number' && !Number.isFinite(item) ? String(item) : item);
}
function abort(options: JobOptions) { options.signal?.throwIfAborted(); }
function sideTopic(id: string) { return /right/i.test(id) ? 'right' : /left/i.test(id) ? 'left' : null; }
function safeTopic(id: string) { return '/' + id.replace(/[^a-zA-Z0-9_/]/g, '_').replace(/^\/+/, ''); }
function qos(transient: boolean) {
  return stringify([{ history: 1, depth: 0, reliability: 1, durability: transient ? 1 : 2, deadline: { sec: 9223372036, nsec: 854775807 }, lifespan: { sec: 9223372036, nsec: 854775807 }, liveliness: 1, liveliness_lease_duration: { sec: 9223372036, nsec: 854775807 }, avoid_ros_namespace_conventions: false }]);
}

function pointField(name: string, offset: number, datatype: number) { return { name, offset, datatype, count: 1 }; }

function lidarCloud(record: LidarRecord) {
  const width = record.ranges.length;
  const step = 68;
  const data = new Uint8Array(width * step);
  const view = new DataView(data.buffer);
  let dense = true;
  for (let index = 0; index < width; index++) {
    const offset = index * step;
    const angle = record.angles[index];
    const range = record.ranges[index];
    const timeNs = record.pointTimesNs[index];
    const time = stamp(timeNs);
    const x = range * Math.cos(angle), y = range * Math.sin(angle);
    dense &&= Number.isFinite(x) && Number.isFinite(y);
    view.setFloat32(offset, x, true);
    view.setFloat32(offset + 4, y, true);
    view.setFloat32(offset + 8, 0, true);
    view.setUint32(offset + 12, index, true);
    view.setFloat64(offset + 16, angle, true);
    view.setFloat64(offset + 24, range, true);
    view.setFloat64(offset + 32, record.intensities[index], true);
    view.setFloat64(offset + 40, Number(timeNs - record.timeNs) / 1e9, true);
    view.setInt32(offset + 48, time.sec, true);
    view.setUint32(offset + 52, time.nanosec, true);
    view.setUint32(offset + 56, Number(timeNs & 0xffffffffn), true);
    view.setUint32(offset + 60, Number(timeNs >> 32n), true);
    view.setUint32(offset + 64, record.hasIntensity ? 1 : 0, true);
  }
  return { header: header(record.timeNs, record.frameId), height: 1, width,
    fields: [pointField('x', 0, 7), pointField('y', 4, 7), pointField('z', 8, 7), pointField('ray_index', 12, 6), pointField('angle', 16, 8), pointField('range', 24, 8), pointField('intensity', 32, 8), pointField('time', 40, 8), pointField('time_sec', 48, 5), pointField('time_nanosec', 52, 6), pointField('timestamp_ns_low', 56, 6), pointField('timestamp_ns_high', 60, 6), pointField('intensity_present', 64, 6)],
    is_bigendian: false, point_step: step, row_step: width * step, data, is_dense: dense };
}

function timedCloud(record: CloudRecord) {
  const width = record.points.length / 3;
  const step = 40;
  const data = new Uint8Array(width * step);
  const view = new DataView(data.buffer);
  let dense = true;
  for (let index = 0; index < width; index++) {
    const offset = index * step;
    for (let axis = 0; axis < 3; axis++) {
      const value = record.points[index * 3 + axis];
      dense &&= Number.isFinite(value);
      view.setFloat32(offset + axis * 4, value, true);
      view.setFloat64(offset + 16 + axis * 8, record.origin[axis], true);
    }
    view.setFloat32(offset + 12, record.relativeTimes[index], true);
  }
  return { header: header(record.timeNs, record.frameId), height: 1, width,
    fields: [pointField('x', 0, 7), pointField('y', 4, 7), pointField('z', 8, 7), pointField('time', 12, 7), pointField('origin_x', 16, 8), pointField('origin_y', 24, 8), pointField('origin_z', 32, 8)],
    is_bigendian: false, point_step: step, row_step: width * step, data, is_dense: dense };
}

function derivedScan(record: LidarRecord, side: 'left' | 'right') {
  const count = record.ranges.length;
  if (count < 2 || record.startNs <= 0n || record.startNs >= record.timeNs) return null;
  const angles = new Float64Array(count), indices = new Int32Array(count);
  let correction = 0, maximumIndex = 0;
  const tau = 2 * Math.PI;
  for (let index = 0; index < count; index++) {
    const raw = record.angles[index];
    if (!Number.isFinite(raw)) return null;
    if (index > 0) {
      const difference = raw - record.angles[index - 1];
      let wrapped = ((difference + Math.PI) % tau + tau) % tau - Math.PI;
      if (wrapped === -Math.PI && difference > 0) wrapped = Math.PI;
      if (Math.abs(difference) >= Math.PI) correction += wrapped - difference;
    }
    angles[index] = raw + correction;
    const relative = (angles[index] - angles[0]) / SCAN_ANGLE_INCREMENT;
    if (relative < -0.5 || relative >= 1000) return null;
    const floor = Math.floor(relative);
    indices[index] = relative - floor === 0.5 ? floor + (floor % 2 === 0 ? 0 : 1) : Math.round(relative);
    if (indices[index] < 0) return null;
    maximumIndex = Math.max(maximumIndex, indices[index]);
    const offset = record.pointTimesNs[index] - record.timeNs;
    if (offset < -BILLION || offset > 1_000_000n || index > 0 && (angles[index] - angles[index - 1] < -1e-4 || record.pointTimesNs[index] - record.pointTimesNs[index - 1] < -10_000n)) return null;
  }
  const bins = maximumIndex + 1;
  const durationNs = record.pointTimesNs[count - 1] - record.pointTimesNs[0];
  if (bins < 2 || bins > 1000 || durationNs <= 0n || durationNs > BILLION) return null;
  const config = SCAN_RANGES[side];
  const [low, high] = config.range;
  const ranges = new Float32Array(bins).fill(Infinity);
  for (let index = 0; index < count; index++) {
    let angle = record.angles[index] % tau;
    if (angle < 0) angle += tau;
    const range = record.ranges[index];
    if (low <= range && range <= high && config.angles.some(([a, b]) => a <= angle && angle <= b)) ranges[indices[index]] = Math.min(ranges[indices[index]], range);
  }
  const duration = Number(durationNs) / 1e9;
  return { header: header(record.pointTimesNs[0], record.frameId || (side === 'left' ? 'LEFT_LIDAR' : 'RIGHT_LIDAR')), angle_min: angles[0], angle_max: angles[0] + (bins - 1) * SCAN_ANGLE_INCREMENT, angle_increment: SCAN_ANGLE_INCREMENT,
    time_increment: duration / (bins - 1), scan_time: duration, range_min: low, range_max: high, ranges, intensities: new Float32Array() };
}

function multiply(a: Quaternion, b: Quaternion): Quaternion {
  return [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
}
function rotate(q: Quaternion, value: Vec3): Vec3 {
  const result = multiply(multiply(q, [...value, 0]), [-q[0], -q[1], -q[2], q[3]]);
  return [result[0], result[1], result[2]];
}
function interpolateOdom(odometry: OdomRecord[], timeNs: bigint): Pose | null {
  let low = 0, high = odometry.length;
  while (low < high) { const middle = (low + high) >>> 1; if (odometry[middle].timeNs < timeNs) low = middle + 1; else high = middle; }
  const after = odometry[low], before = odometry[low - 1];
  if (after?.timeNs === timeNs) return after.pose;
  if (!before?.pose || !after?.pose || after.timeNs - before.timeNs > 200_000_000n) return null;
  const fraction = Number(timeNs - before.timeNs) / Number(after.timeNs - before.timeNs);
  let second = after.pose.orientation;
  const first = before.pose.orientation;
  let dot = first.reduce((sum, value, index) => sum + value * second[index], 0);
  if (dot < 0) { second = second.map(value => -value) as Quaternion; dot = -dot; }
  const angle = Math.acos(Math.min(1, dot));
  const a = dot > 0.9995 ? 1 - fraction : Math.sin((1 - fraction) * angle) / Math.sin(angle);
  const b = dot > 0.9995 ? fraction : Math.sin(fraction * angle) / Math.sin(angle);
  const rotation = first.map((value, index) => a * value + b * second[index]) as Quaternion;
  const norm = Math.hypot(...rotation);
  return { position: before.pose.position.map((value, index) => value + fraction * (after.pose!.position[index] - value)) as Vec3, orientation: rotation.map(value => value / norm) as Quaternion };
}
function mapToOdom(localization: Pose, odometry: Pose): Transform {
  const inverse: Quaternion = [-odometry.orientation[0], -odometry.orientation[1], -odometry.orientation[2], odometry.orientation[3]];
  const orientation = multiply(localization.orientation, inverse);
  const displacement = rotate(orientation, odometry.position);
  return { parent: 'map', child: 'ODOM', orientation, position: localization.position.map((value, index) => value - displacement[index]) as Vec3 };
}

function derivedTfEdges(recording: Recording) {
  const parents = new Map<string, Set<string>>();
  for (const record of recording.staticTransforms) for (const value of record.transforms) {
    const existing = parents.get(value.child) ?? new Set<string>();
    existing.add(value.parent); parents.set(value.child, existing);
  }
  const add = (parent: string, child: string) => {
    if (parents.has(child)) return false;
    const pending = [parent], visited = new Set<string>();
    while (pending.length) {
      const frame = pending.pop()!;
      if (frame === child) return false;
      if (visited.has(frame)) continue;
      visited.add(frame);
      pending.push(...(parents.get(frame) ?? []));
    }
    parents.set(child, new Set([parent]));
    return true;
  };
  const odom = add('ODOM', 'BASE_LINK');
  return { odom, map: odom && add('map', 'ODOM') };
}

export async function exportRos2Bag(files: readonly File[], recording: Recording, options: JobOptions & Partial<BagExportSettings> & { wasmBinary?: Uint8Array; session?: SessionContext } = {}): Promise<ExportResult> {
  abort(options);
  const sourceBytes = files.reduce((total, file) => total + file.size, 0);
  if (options.includeSourceArchive && sourceBytes > MAX_BLOB_BYTES) throw new Error('所选源文件已超过 2 GiB 的浏览器归档上限，请关闭原始日志归档或使用本机转换器。未生成不完整数据包。');
  const SQL = await initSqlJs({ locateFile: () => wasmUrl, ...(options.wasmBinary ? { wasmBinary: Uint8Array.from(options.wasmBinary).buffer } : {}) });
  abort(options);
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let outputBytes = 0;
  const archive = new Zip((error, data) => {
    if (error) throw error;
    outputBytes += data.byteLength;
    if (outputBytes > MAX_BLOB_BYTES) throw new Error('完整 bag 超过 2 GiB 的浏览器下载上限。未生成不完整数据包。');
    parts.push(data);
  });
  const addFile = (path: string, bytes: Uint8Array) => { abort(options); const entry = new ZipPassThrough(`${BAG_DIRECTORY}/${path}`); archive.add(entry); entry.push(bytes, true); };
  const topics = new Map<string, Topic>();
  const summaries: FileSummary[] = [];
  const warnings = new Set(recording.warnings);
  const staticValues = new Map<string, string>();
  const odometry = recording.odom.map(record => ({ ...record, pose: normalizedPose(record.pose) })).filter(record => record.pose).sort((a, b) => a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0);
  const dynamic = derivedTfEdges(recording);
  if (!dynamic.odom || !dynamic.map) warnings.add('Some dynamic TF edges were omitted to avoid a static-owned child frame or a transform cycle.');
  let database: Database | null = null, insert: Statement | null = null;
  let databaseBytes = 0, databaseMessages = 0, messageCount = 0, typedCount = 0, derivedCount = 0, sourceChunks = 0;
  let databaseStart = 0n, databaseEnd = 0n, start = 0n, end = 0n;
  const createDatabase = () => {
    database = new SQL.Database();
    database.run('PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF; CREATE TABLE schema(schema_version INTEGER PRIMARY KEY, ros_distro TEXT NOT NULL); INSERT INTO schema VALUES(3, \'humble\'); CREATE TABLE topics(id INTEGER PRIMARY KEY,name TEXT NOT NULL,type TEXT NOT NULL,serialization_format TEXT NOT NULL,offered_qos_profiles TEXT NOT NULL); CREATE TABLE messages(id INTEGER PRIMARY KEY,topic_id INTEGER NOT NULL,timestamp INTEGER NOT NULL,data BLOB NOT NULL); CREATE INDEX timestamp_idx ON messages(timestamp); BEGIN TRANSACTION;');
    for (const topic of topics.values()) database.run('INSERT INTO topics VALUES(?,?,?,?,?)', [topic.id, topic.name, topic.type, 'cdr', topic.qos]);
    insert = database.prepare('INSERT INTO messages(topic_id,timestamp,data) VALUES(?,CAST(? AS INTEGER),?)');
    databaseBytes = 0; databaseMessages = 0;
  };
  const finishDatabase = () => {
    if (!database) return;
    insert!.free(); insert = null;
    database.run('COMMIT;');
    const path = `smart_${summaries.length}.db3`;
    const bytes = database.export();
    database.close(); database = null;
    if (bytes.length > DATABASE_TARGET_BYTES + 1024 * 1024) throw new Error('A SQLite chunk exceeded its bounded allocation. No partial bag was produced.');
    addFile(path, bytes);
    summaries.push({ path, starting_time: { nanoseconds_since_epoch: databaseStart }, duration: { nanoseconds: databaseEnd - databaseStart }, message_count: databaseMessages });
  };
  const closeDatabase = () => { insert?.free(); database?.close(); insert = null; database = null; };
  const write = (name: string, type: RosType, timeNs: bigint, value: unknown, category: 'typed' | 'derived' | 'archive' | 'manifest' = 'typed') => {
    abort(options);
    if (timeNs < -9223372036854775808n || timeNs > 9223372036854775807n) throw new Error('A timestamp is outside the SQLite ROS bag integer range. No partial bag was produced.');
    if (messageCount > 0 && timeNs < end) throw new Error('Export chronology is inconsistent. No partial bag was produced.');
    let topic = topics.get(name);
    if (!topic) {
      topic = { id: topics.size + 1, name, type, writer: new MessageWriter(parse(messageDefinition(type), { ros2: true })), qos: qos(name === '/tf_static'), count: 0 };
      topics.set(name, topic);
      database?.run('INSERT INTO topics VALUES(?,?,?,?,?)', [topic.id, name, type, 'cdr', topic.qos]);
    }
    if (topic.type !== type) throw new Error(`Conflicting ROS message types for ${name}.`);
    const bytes = topic.writer.writeMessage(value);
    if (bytes.byteLength > DATABASE_TARGET_BYTES - 1024 * 1024) throw new Error('A single sensor message exceeds the 31 MiB export message limit. No partial bag was produced.');
    const allocation = bytes.byteLength + 128 + Math.ceil(bytes.byteLength / 4000) * 128;
    if (database && databaseBytes + allocation > DATABASE_TARGET_BYTES - 65536) finishDatabase();
    if (!database) createDatabase();
    insert!.run([topic.id, timeNs.toString(), bytes]);
    databaseBytes += allocation;
    if (databaseMessages++ === 0) databaseStart = databaseEnd = timeNs;
    else { if (timeNs < databaseStart) databaseStart = timeNs; if (timeNs > databaseEnd) databaseEnd = timeNs; }
    if (messageCount++ === 0) start = end = timeNs;
    else { if (timeNs < start) start = timeNs; if (timeNs > end) end = timeNs; }
    topic.count++;
    if (category === 'typed') typedCount++;
    if (category === 'derived') derivedCount++;
  };
  try {
    const order: { timeNs: bigint; ref: RecordRef }[] = [];
    for await (const { record, ref } of iterateRecords(files, options)) {
      order.push({ timeNs: record.timeNs, ref });
      if (order.length % 128 === 0) {
        options.onProgress?.({ phase: 'export-index', done: order.length, total: recording.recordCount, detail: 'Indexing every source timestamp' });
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    }
    abort(options);
    order.sort((a, b) => a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : a.ref.ordinal - b.ref.ordinal);
    const archiveTime = recording.startNs;
    let archivedBytes = 0, archived = false, processedRecords = 0;
    const archiveSources = async () => {
      if (!options.includeSourceArchive) { archived = true; return; }
      for (let source = 0; source < files.length; source++) {
        const file = files[source];
        for (let offset = 0; offset < file.size; offset += SOURCE_CHUNK_BYTES) {
          abort(options);
          const bytes = new Uint8Array(await file.slice(offset, offset + SOURCE_CHUNK_BYTES).arrayBuffer());
          write('/smart/source_chunks', 'std_msgs/msg/UInt8MultiArray', archiveTime, { layout: { dim: [{ label: `smart-source-v1;source=${source};offset=${offset}`, size: bytes.byteLength, stride: bytes.byteLength }], data_offset: 0 }, data: bytes }, 'archive');
          sourceChunks++; archivedBytes += bytes.byteLength;
          options.onProgress?.({ phase: 'archive', done: archivedBytes, total: sourceBytes, detail: file.name });
        }
      }
      archived = true;
    };
    for (const indexed of order) {
      if (!archived && indexed.timeNs >= archiveTime) await archiveSources();
      const { record } = await readDecodedRecord(files, indexed.ref, { ...options, readAhead: true });
      const timeNs = record.timeNs;
      switch (record.kind) {
        case 'imu': write('/imu', 'sensor_msgs/msg/Imu', timeNs, { header: header(timeNs, 'BASE_LINK'), orientation: quaternion([0, 0, 0, 1]), orientation_covariance: [-1, 0, 0, 0, 0, 0, 0, 0, 0], angular_velocity: vector(record.angularVelocity), angular_velocity_covariance: new Float64Array(9), linear_acceleration: vector(record.linearAcceleration), linear_acceleration_covariance: new Float64Array(9) }); break;
        case 'odometry': {
          const value = normalizedPose(record.pose);
          if (!value) { warnings.add('Odometry without a valid pose has no typed message. Enable the source archive to retain its source bytes.'); break; }
          write('/odom', 'nav_msgs/msg/Odometry', timeNs, { header: header(timeNs, 'ODOM'), child_frame_id: 'BASE_LINK', pose: { pose: pose(value), covariance: new Float64Array(36) }, twist: { twist: { linear: vector(record.linearVelocity ?? [0, 0, 0]), angular: vector(record.angularVelocity ?? [0, 0, 0]) }, covariance: record.linearVelocity && record.angularVelocity ? new Float64Array(36) : Array.from({ length: 36 }, (_, index) => index % 7 === 0 ? 1e12 : 0) } });
          if (!record.linearVelocity || !record.angularVelocity) warnings.add('Missing odometry twist is represented by zero values with 1e12 diagonal uncertainty, not a measured stop.');
          if (dynamic.odom) write('/tf', 'tf2_msgs/msg/TFMessage', timeNs, { transforms: [transform({ ...value, parent: 'ODOM', child: 'BASE_LINK' }, timeNs)] }, 'derived');
          break;
        }
        case 'localization': {
          const value = normalizedPose(record.pose);
          if (!value) { warnings.add('Localization without a valid pose has no Odometry message. Enable the source archive to retain its original metadata.'); break; }
          const frame = record.frameId || 'map';
          const covariance = new Float64Array(36);
          covariance[0] = record.status; covariance[1] = record.score;
          write('/localization', 'nav_msgs/msg/Odometry', timeNs, { header: header(timeNs, frame), child_frame_id: 'BASE_LINK', pose: { pose: pose(value), covariance }, twist: { twist: { linear: vector([0, 0, 0]), angular: vector([0, 0, 0]) }, covariance: new Float64Array(36) } });
          if (dynamic.map && frame === 'map') {
            const odom = interpolateOdom(odometry, timeNs);
            if (odom) write('/tf', 'tf2_msgs/msg/TFMessage', timeNs, { transforms: [transform(mapToOdom(value, odom), timeNs)] }, 'derived');
            else warnings.add('map-to-ODOM TF was omitted where no bracketing odometry existed within 200 ms.');
          }
          if (frame !== 'map') warnings.add('Dynamic map-to-ODOM TF was omitted for localization recorded in a non-map frame. The typed localization retains its recorded frame.');
          break;
        }
        case 'wheel': {
          const frame = record.frameId || 'BASE_LINK';
          write('/wheel_motion', 'nav_msgs/msg/Odometry', timeNs, { header: header(timeNs, frame), child_frame_id: frame, pose: { pose: pose({ position: [record.leftMmps, record.rightMmps, 0], orientation: [0, 0, 0, 1] }), covariance: new Float64Array(36) }, twist: { twist: { linear: vector([record.linearVelocity, 0, 0]), angular: vector([0, 0, record.angularVelocity]) }, covariance: new Float64Array(36) } });
          break;
        }
        case 'lidar': {
          const side = sideTopic(record.sensorId);
          if (options.includeRawPointClouds) write(side ? `/points_${side}` : safeTopic(record.sensorId), 'sensor_msgs/msg/PointCloud2', timeNs, lidarCloud(record));
          const scan = side ? derivedScan(record, side) : null;
          if (side && scan) write(`/scan_${side}`, 'sensor_msgs/msg/LaserScan', timeNs, scan, 'derived');
          else warnings.add('LaserScan omitted where scan bounds, angle/time ordering, or span fail the reference checks. Enable raw point clouds or the source archive to retain the original rays.');
          break;
        }
        case 'cloud': {
          const side = /^(left|right)_laser$/.test(record.sensorId) ? sideTopic(record.sensorId) : null;
          write(side ? `/points_${side}` : safeTopic(record.sensorId), 'sensor_msgs/msg/PointCloud2', timeNs, timedCloud(record));
          break;
        }
        case 'static': {
          const transforms = record.transforms.flatMap(value => {
            const normalized = normalizedPose(value);
            if (!normalized || !value.parent || !value.child) { warnings.add('Invalid static transforms have no TF message. Enable the source archive to retain their source bytes.'); return []; }
            const spec = { ...value, ...normalized };
            const key = `${spec.parent}\0${spec.child}`;
            const signature = json(spec);
            if (staticValues.get(key) === signature) return [];
            staticValues.set(key, signature);
            return [transform(spec, timeNs)];
          });
          if (transforms.length) write('/tf_static', 'tf2_msgs/msg/TFMessage', timeNs, { transforms });
          break;
        }
        case 'unknown': warnings.add(options.includeSourceArchive ? 'Unsupported semantic records are retained byte-for-byte in the source archive.' : 'Unsupported semantic records have no ROS topic. Enable the source archive to retain them byte-for-byte.'); break;
      }
      if (++processedRecords % 128 === 0) { options.onProgress?.({ phase: 'export', done: processedRecords, total: order.length, detail: 'Serializing every sensor stream in timestamp order' }); await new Promise<void>(resolve => setTimeout(resolve, 0)); }
    }
    if (!archived) await archiveSources();
    if (!messageCount) throw new Error('录制中没有可转换的 ROS 话题。可开启原始日志归档以保存源数据。');
    const manifestTime = end;
    const manifest = {
      format: 'SMART script-compatible ROS 2 bag', version: 2, ros_distro: 'humble', sensor_schema: 'Cartographer SensorRecorder SensorLogEntry',
      event_context: options.session ? { source: options.session.appLog.name, events_file: 'events.json', mapping_trajectory_file: options.session.mapping.length ? 'mapping_trajectory.json' : null, note: 'Sidecars retain calibrated lifecycle events and optimized pbstream nodes. Sensor ROS topics are unchanged; odometry fallback is not exported as SLAM mapping pose.' } : null,
      export_options: { include_raw_point_clouds: Boolean(options.includeRawPointClouds), include_source_archive: Boolean(options.includeSourceArchive) },
      sources: files.map((file, ordinal) => ({ ordinal, name: file.name, relative_path: file.webkitRelativePath || file.name, size: file.size })),
      source_archive: { enabled: Boolean(options.includeSourceArchive), topic: '/smart/source_chunks', type: 'std_msgs/msg/UInt8MultiArray', encoding: 'When enabled: original file bytes without a prefix. layout.dim[0].label is smart-source-v1;source=<zero-based ordinal>;offset=<decimal byte offset>. data_offset is zero. Sort chunks by source and offset, then concatenate data.', chunk_bytes: SOURCE_CHUNK_BYTES, timestamp_ns: archiveTime.toString(), timestamp_policy: 'Archive time only. Uses recording start or zero if no measurement exists. Zero sensor times remain zero in typed messages.' },
      chronology: { order: 'All source records sorted by exact timestamp, then source ordinal. Original payloads are lazily reread by source reference. Archive chunks are inserted at their archive timestamp before later sensor times. The session manifest uses the final bag timestamp. SQLite files have nonoverlapping chronological ranges, with equal timestamps permitted at boundaries.', manifest_timestamp_ns: manifestTime.toString() },
      counts: { source_records: order.length, typed_messages: typedCount, derived_messages: derivedCount, source_chunks: sourceChunks, source_bytes: archivedBytes, manifest_messages: options.includeSourceArchive ? 1 : 0 },
      policy: { selection: 'Every selected recording time. No tab, visibility, clock or chart-window trimming. Standard topics follow convert_sensorlog_to_ros2_bag.py. Raw per-ray PointCloud2 and complete input-byte archival are independent optional additions. Identical static TF updates are deduplicated.', timestamps: 'Exact integer nanoseconds. Wheel source timestamps originated as binary64 seconds; normalized conversion rounds to the nearest nanosecond.', imu: 'Already body aligned, BASE_LINK. Orientation unknown.', odometry: 'ODOM to BASE_LINK. Missing twist uses large diagonal uncertainty. Valid recorded quaternions are normalized for typed pose and TF, matching the reference converter.', localization: 'nav_msgs/Odometry in the recorded frame or map fallback. pose.covariance[0]=status and [1]=score, including NaN. child_frame_id=BASE_LINK.', lidar: 'Optional: one PointCloud2 point for every original ray, including invalid values. time_sec/time_nanosec and timestamp_ns_low/high retain exact original per-ray uint64 time, including zero. time is seconds relative to header. Range, angle and intensity are float64. intensity_present retains the recorded scan flag independently of intensity values.', clouds: 'Every cloud stream retains frame, XYZ, relative float32 time and repeated origin fields.', laser_scan: { reference: 'carto/scripts/sensorlog_to_rosbag2.py Messages.laser', projection: 'Explicitly derived scan with a 0.8 degree grid, nearest bin using ties-to-even, minimum range per bin, infinity for empty bins, no intensity. Header is first ray acquisition time; bag row uses recorded stop time. Reference bounds/order/span checks apply.', configuration: SCAN_RANGES }, tf: 'Recorded static transforms at recorded times, omitting identical repeated values. Dynamic ODOM to BASE_LINK from odometry. map to ODOM requires a bracketing odometry interval at most 200 ms. Static-owned children and transform cycles suppress derived dynamic edges.' },
      limits: { blob_output_bytes: MAX_BLOB_BYTES, sqlite_target_bytes: DATABASE_TARGET_BYTES, maximum_message_bytes: DATABASE_TARGET_BYTES - 1024 * 1024 }, warnings: [...warnings],
    };
    if (options.includeSourceArchive) write('/smart/session', 'std_msgs/msg/String', manifestTime, { data: json(manifest) }, 'manifest');
    finishDatabase();
    const metadata = { rosbag2_bagfile_information: { version: 5, storage_identifier: 'sqlite3', duration: { nanoseconds: end - start }, starting_time: { nanoseconds_since_epoch: start }, message_count: messageCount, topics_with_message_count: [...topics.values()].map(topic => ({ topic_metadata: { name: topic.name, type: topic.type, serialization_format: 'cdr', offered_qos_profiles: topic.qos }, message_count: topic.count })), compression_format: '', compression_mode: '', relative_file_paths: summaries.map(file => file.path), files: summaries } };
    addFile('metadata.yaml', strToU8(stringify(metadata)));
    addFile('manifest.json', strToU8(json(manifest)));
    if (options.session) {
      const events = [...recording.events, ...options.session.appLog.events].sort((a, b) => a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0);
      addFile('events.json', strToU8(json({ version: 1, timestamp_unit: 'integer nanoseconds as decimal strings', app_log: options.session.appLog, recording: { startNs: recording.startNs, endNs: recording.endNs }, phases: phaseSegments(recording, events) })));
      if (options.session.mapping.length) addFile('mapping_trajectory.json', strToU8(json({ frame: 'map', source: 'Cartographer optimized pose-graph nodes, interpolated only for display', trajectories: options.session.mapping })));
    }
    archive.end();
    abort(options);
    options.onProgress?.({ phase: 'complete', done: messageCount, total: messageCount, detail: 'Complete ROS 2 bag ready' });
    return { blob: new Blob(parts, { type: 'application/zip' }), filename: 'smart_ros2_all_data.zip', messageCount, sourceBytes, warnings: [...warnings] };
  } catch (error) {
    closeDatabase(); archive.terminate(); throw error;
  }
}

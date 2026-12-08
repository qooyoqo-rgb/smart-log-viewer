import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse } from '@foxglove/rosmsg';
import { MessageReader } from '@foxglove/rosmsg2-serialization';
import { gzipSync, unzipSync } from 'fflate';
import protobuf from 'protobufjs';
import initSqlJs from 'sql.js';
import { parse as parseYaml } from 'yaml';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ExportResult } from '../src/domain';
import { exportRos2Bag } from '../src/io/rosbag';
import schemas from '../src/io/ros-schemas.json';
import sensorSchema from '../src/io/sensor-schema.json';
import { indexRecording } from '../src/io/sensor-log';

const entry = protobuf.Root.fromJSON(sensorSchema).lookupType('robot_recorder.proto.SensorLogEntry');
const start = 1609511694617000200n;
const ticks = (time: bigint) => (time / 100n).toString();
const rigidPose = (x = 1) => ({ translation: { x, y: 2, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } });
let wasmBinary: Uint8Array;
beforeAll(async () => { wasmBinary = await readFile(fileURLToPath(new URL('../node_modules/sql.js/dist/sql-wasm.wasm', import.meta.url))); });

function framed(records: Record<string, unknown>[], tail = new Uint8Array(), unknown = false): File {
  const magic = new Uint8Array(8);
  new DataView(magic.buffer).setBigUint64(0, 0x7b1d1f7b5bf501dbn, true);
  const pieces: BlobPart[] = [magic];
  for (const record of records) {
    let raw = Uint8Array.from(entry.encode(entry.fromObject(record)).finish());
    if (unknown) raw = Uint8Array.from([...raw, 0xa0, 0x06, 0x07]);
    const bytes = gzipSync(raw);
    const length = new Uint8Array(8);
    new DataView(length.buffer).setBigUint64(0, BigInt(bytes.length), true);
    pieces.push(length, bytes);
  }
  pieces.push(Uint8Array.from(tail));
  return new File(pieces, 'record.log');
}

type BagRow = { topic: string; type: keyof typeof schemas; time: bigint; bytes: Uint8Array; message: unknown };
type Metadata = { message_count: bigint; duration: { nanoseconds: bigint }; starting_time: { nanoseconds_since_epoch: bigint }; relative_file_paths: string[]; topics_with_message_count: { topic_metadata: { name: string; offered_qos_profiles: string }; message_count: bigint }[]; files: { path: string; message_count: bigint; starting_time: { nanoseconds_since_epoch: bigint }; duration: { nanoseconds: bigint } }[] };

async function openBag(result: ExportResult) {
  const archive = unzipSync(new Uint8Array(await result.blob.arrayBuffer()));
  const root = 'smart_ros2_bag/';
  const metadata = parseYaml(new TextDecoder().decode(archive[root + 'metadata.yaml']), { intAsBigInt: true }).rosbag2_bagfile_information as Metadata;
  const manifest = JSON.parse(new TextDecoder().decode(archive[root + 'manifest.json']));
  const SQL = await initSqlJs({ wasmBinary: Uint8Array.from(wasmBinary).buffer });
  const readers = new Map<string, MessageReader>();
  const rows: BagRow[] = [];
  const databaseSizes: number[] = [];
  for (const path of metadata.relative_file_paths) {
    const data = archive[root + path];
    expect(data).toBeDefined();
    databaseSizes.push(data.length);
    const db = new SQL.Database(data);
    expect(db.exec('PRAGMA integrity_check')[0].values[0][0]).toBe('ok');
    const query = db.prepare('SELECT topics.name,topics.type,CAST(messages.timestamp AS TEXT),messages.data FROM messages JOIN topics ON messages.topic_id=topics.id ORDER BY messages.id');
    const fileRows: BagRow[] = [];
    while (query.step()) {
      const [topic, type, time, bytes] = query.get() as [string, keyof typeof schemas, string, Uint8Array];
      let reader = readers.get(type);
      if (!reader) {
        const definition = schemas[type] + Object.entries(schemas).filter(([name]) => name !== type).map(([name, body]) => `\n\n===\nMSG: ${name}\n${body}`).join('');
        reader = new MessageReader(parse(definition, { ros2: true }));
        readers.set(type, reader);
      }
      fileRows.push({ topic, type, time: BigInt(time), bytes, message: reader.readMessage(bytes) });
    }
    query.free(); db.close();
    const declared = metadata.files.find(file => file.path === path)!;
    const times = fileRows.map(row => row.time).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    expect(BigInt(fileRows.length)).toBe(declared.message_count);
    expect(times[0]).toBe(declared.starting_time.nanoseconds_since_epoch);
    expect(times.at(-1)! - times[0]).toBe(declared.duration.nanoseconds);
    rows.push(...fileRows);
  }
  expect(BigInt(rows.length)).toBe(metadata.message_count);
  expect(rows.length).toBe(result.messageCount);
  for (let index = 1; index < rows.length; index++) expect(rows[index].time >= rows[index - 1].time).toBe(true);
  for (let index = 1; index < metadata.files.length; index++) {
    const previous = metadata.files[index - 1];
    expect(metadata.files[index].starting_time.nanoseconds_since_epoch >= previous.starting_time.nanoseconds_since_epoch + previous.duration.nanoseconds).toBe(true);
  }
  const times = rows.map(row => row.time).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  expect(times[0]).toBe(metadata.starting_time.nanoseconds_since_epoch);
  expect(times.at(-1)! - times[0]).toBe(metadata.duration.nanoseconds);
  for (const topic of metadata.topics_with_message_count) expect(BigInt(rows.filter(row => row.topic === topic.topic_metadata.name).length)).toBe(topic.message_count);
  return { rows, metadata, manifest, databaseSizes };
}

type Header = { stamp: { sec: number; nanosec: number }; frame_id: string };
type Cloud = { header: Header; width: number; fields: { name: string; offset: number }[]; point_step: number; data: Uint8Array; is_dense: boolean };
type SourceChunk = { layout: { dim: { label: string; size: number; stride: number }[]; data_offset: number }; data: Uint8Array };

describe('complete ROS 2 bag artifact', () => {
  it('retains calibrated events and mapping nodes as sidecars without changing sensor messages', async () => {
    const file = framed([{ sensor_id: 'imu', imu: { timestamp: ticks(start) } }]);
    const recording = await indexRecording([file]);
    const result = await exportRos2Bag([file], recording, { wasmBinary, session: {
      appLog: { name: 'app.log', startNs: start, endNs: start, offsetsNs: [0n], events: [{ timeNs: start, kind: 'mapping-start', mapId: '3', label: '开始建图', source: 'app.log:12' }] },
      mapping: [{ mapId: '3', source: '3.pbstream', points: [{ timeNs: start, trajectoryId: 0, pose: { position: [1, 2, 0], orientation: [0, 0, 0, 1] } }] }],
    } });
    const { rows } = await openBag(result);
    expect(rows.map(row => row.topic)).toEqual(['/imu']);
    const archive = unzipSync(new Uint8Array(await result.blob.arrayBuffer()));
    const events = JSON.parse(new TextDecoder().decode(archive['smart_ros2_bag/events.json']));
    const mapping = JSON.parse(new TextDecoder().decode(archive['smart_ros2_bag/mapping_trajectory.json']));
    expect(events.app_log.events[0].timeNs).toBe(start.toString());
    expect(events.phases[0].mapId).toBe('3');
    expect(mapping.trajectories[0].points[0].timeNs).toBe(start.toString());
  });
  it.each([[false, false], [true, false], [false, true], [true, true]])('exports script-compatible topics with raw=%s archive=%s', async (includeRawPointClouds, includeSourceArchive) => {
    const transform = { sensor_id: 'static_transforms', static_transforms: { timestamp_ns: start.toString(), transforms: [{ parent_frame_id: 'BASE_LINK', child_frame_id: 'LEFT_LIDAR', transform: rigidPose() }] } };
    const file = framed([
      transform, transform,
      { sensor_id: 'imu', imu: { timestamp: ticks(start) } },
      { sensor_id: 'odom', odometry: { timestamp: ticks(start), pose: rigidPose(), linear_velocity: { x: 1 }, angular_velocity: { z: .2 } } },
      { sensor_id: 'wheel_motion', frame_id: 'BASE_LINK', wheel_motion: { timestamp: 1609511694.617, left_speed_mmps: 125, right_speed_mmps: 250, linear_velocity_mps: .1875, angular_velocity_radps: .3 } },
      { sensor_id: 'localization', frame_id: 'map', localization: { fixed_frame_pose: { timestamp: ticks(start), pose: rigidPose() }, localization_status: 1, scan_match_score: .2 } },
      ...['left', 'right'].map(side => ({ sensor_id: side + '_laser', frame_id: side.toUpperCase() + '_LIDAR', lidar_scan: { timestamp_start_ns: start.toString(), timestamp_stop_ns: (start + 1_000_000n).toString(), points: [{ angle_rad: 0, distance_m: 1, timestamp_ns: start.toString() }, { angle_rad: .8 * Math.PI / 180, distance_m: 2, timestamp_ns: (start + 1_000_000n).toString() }] } })),
    ]);
    const settings = { includeRawPointClouds, includeSourceArchive };
    const options = includeRawPointClouds || includeSourceArchive ? settings : {};
    const { rows, manifest } = await openBag(await exportRos2Bag([file], await indexRecording([file]), { wasmBinary, ...options }));
    const expected = ['/imu', '/odom', '/wheel_motion', '/localization', '/tf', '/tf_static', '/scan_left', '/scan_right'];
    if (includeRawPointClouds) expected.push('/points_left', '/points_right');
    if (includeSourceArchive) expected.push('/smart/source_chunks', '/smart/session');
    expect([...new Set(rows.map(row => row.topic))].sort()).toEqual(expected.sort());
    expect(rows.filter(row => row.topic === '/tf_static')).toHaveLength(1);
    expect(rows.find(row => row.topic === '/wheel_motion')!.type).toBe('nav_msgs/msg/Odometry');
    expect(rows.find(row => row.topic === '/localization')!.type).toBe('nav_msgs/msg/Odometry');
    const wheel = rows.find(row => row.topic === '/wheel_motion')!.message as { pose: { pose: { position: { x: number; y: number } } }; twist: { twist: { linear: { x: number }; angular: { z: number } } } };
    expect(wheel.pose.pose.position).toMatchObject({ x: 125, y: 250 });
    expect(wheel.twist.twist.linear.x).toBe(.1875);
    expect(wheel.twist.twist.angular.z).toBe(.3);
    const localization = rows.find(row => row.topic === '/localization')!.message as { pose: { covariance: number[] } };
    expect(Array.from(localization.pose.covariance).slice(0, 2)).toEqual([1, .2]);
    expect(manifest.export_options).toEqual({ include_raw_point_clouds: includeRawPointClouds, include_source_archive: includeSourceArchive });
    expect(manifest.source_archive.enabled).toBe(includeSourceArchive);
    expect(manifest.counts.source_bytes).toBe(includeSourceArchive ? file.size : 0);
  });

  it('preserves exact time, every stream, unknown fields, NaNs, duplicates and incomplete source tails', async () => {
    const cloudIds = ['left_lidar_point_cloud', 'right_lidar_point_cloud', 'fused_point_cloud', 'left_lidar_undistorted_point_cloud', 'right_lidar_undistorted_point_cloud', 'fused_undistorted_point_cloud'];
    const imu = { sensor_id: 'imu', frame_id: 'IMU_LINK', generation: '7', imu: { timestamp: ticks(start), angular_velocity: { x: 1, y: 2, z: 3 }, linear_acceleration: { x: 4, y: 5, z: 6 } } };
    const records: Record<string, unknown>[] = [
      { sensor_id: 'static_transforms', static_transforms: { timestamp_ns: start.toString(), transforms: [{ parent_frame_id: 'BASE_LINK', child_frame_id: 'LEFT_LIDAR', transform: rigidPose(.5428) }] } },
      imu, imu,
      { sensor_id: 'odom', frame_id: 'ODOM', odometry: { timestamp: ticks(start), pose: rigidPose(), linear_velocity: { x: .5 }, angular_velocity: { z: .25 } } },
      { sensor_id: 'odom', frame_id: 'ODOM', odometry: { timestamp: ticks(start + 100_000_000n), pose: rigidPose(3) } },
      { sensor_id: 'localization', frame_id: 'map', localization: { fixed_frame_pose: { timestamp: ticks(start + 50_000_000n), pose: rigidPose(8) }, localization_status: -1, scan_match_score: NaN } },
      { sensor_id: 'wheel_motion', frame_id: 'BASE_LINK', wheel_motion: { timestamp: 1609511694.617, left_speed_mmps: 125, right_speed_mmps: 250, linear_velocity_mps: .1875, angular_velocity_radps: .3 } },
      { sensor_id: 'left_laser', frame_id: 'LEFT_LIDAR', lidar_scan: { timestamp_start_ns: start.toString(), timestamp_stop_ns: (start + 123n).toString(), intensity_flag: true, points: [{ angle_rad: 0, distance_m: 2, intensity: 5, timestamp_ns: start.toString() }, { angle_rad: .4, distance_m: NaN, intensity: NaN, timestamp_ns: '0' }, { angle_rad: .5, distance_m: -1, intensity: 7, timestamp_ns: (start + 123n).toString() }] } },
      { sensor_id: 'right_laser', frame_id: 'RIGHT_LIDAR', timed_point_cloud: { timestamp: ticks(start), origin: { x: .1, y: .2, z: .3 }, point_data_legacy: [{ x: 1, y: 2, z: 3, t: -.125 }] } },
      ...cloudIds.map(sensor_id => ({ sensor_id, frame_id: 'BASE_LINK', timed_point_cloud: { timestamp: ticks(start), origin: { x: .25, y: .5, z: .75 }, point_data: [{ position: { x: 4, y: 5, z: 6 }, time: -.25 }] } })),
      { sensor_id: 'future_unsupported', generation: '99' },
      { sensor_id: 'imu', frame_id: 'IMU_LINK', imu: { timestamp: '0' } },
    ];
    const file = framed(records, new Uint8Array([44, 33, 22]), true);
    const recording = await indexRecording([file]);
    const result = await exportRos2Bag([file], recording, { includeRawPointClouds: true, includeSourceArchive: true, wasmBinary });
    const { rows, metadata, manifest } = await openBag(result);
    expect(manifest.counts.source_records).toBe(records.length);
    expect(result.sourceBytes).toBe(file.size);
    expect(rows.filter(row => row.topic === '/imu')).toHaveLength(3);
    const imuRow = rows.find(row => row.topic === '/imu' && row.time === start)!;
    const decodedImu = imuRow.message as { header: Header; orientation_covariance: number[]; angular_velocity: { x: number; y: number; z: number } };
    expect(imuRow.time).toBe(1609511694617000200n);
    expect(decodedImu.header).toEqual({ stamp: { sec: 1609511694, nanosec: 617000200 }, frame_id: 'BASE_LINK' });
    expect(decodedImu.angular_velocity).toEqual({ x: 1, y: 2, z: 3 });
    expect(decodedImu.orientation_covariance[0]).toBe(-1);
    expect(rows.filter(row => row.topic === '/imu' && row.time === 0n)).toHaveLength(1);
    expect(metadata.starting_time.nanoseconds_since_epoch).toBe(0n);
    for (const id of cloudIds) expect(rows.filter(row => row.topic === '/' + id)).toHaveLength(1);
    const left = rows.find(row => row.topic === '/points_left')!.message as Cloud;
    expect(left.width).toBe(3);
    expect(left.is_dense).toBe(false);
    const points = new DataView(left.data.buffer, left.data.byteOffset, left.data.byteLength);
    const field = (name: string) => left.fields.find(value => value.name === name)!.offset;
    expect(points.getFloat64(field('range'), true)).toBe(2);
    expect(Number.isNaN(points.getFloat64(left.point_step + field('range'), true))).toBe(true);
    expect(points.getFloat64(2 * left.point_step + field('range'), true)).toBe(-1);
    expect(points.getUint32(left.point_step + field('time_nanosec'), true)).toBe(0);
    expect(points.getInt32(field('time_sec'), true)).toBe(1609511694);
    expect(points.getUint32(field('time_nanosec'), true)).toBe(617000200);
    expect(rows.filter(row => row.topic === '/scan_left')).toHaveLength(0);
    const legacy = rows.find(row => row.topic === '/points_right')!.message as Cloud;
    const legacyView = new DataView(legacy.data.buffer, legacy.data.byteOffset, legacy.data.byteLength);
    expect(legacyView.getFloat32(legacy.fields.find(value => value.name === 'time')!.offset, true)).toBe(-.125);
    expect(legacyView.getFloat64(legacy.fields.find(value => value.name === 'origin_x')!.offset, true)).toBeCloseTo(.1);
    const localization = rows.find(row => row.topic === '/localization')!.message as { pose: { covariance: number[] } };
    expect(localization.pose.covariance[0]).toBe(-1);
    expect(localization.pose.covariance[1]).toBeNaN();
    const wheel = rows.find(row => row.topic === '/wheel_motion')!.message as { pose: { pose: { position: { x: number; y: number } } } };
    expect(wheel.pose.pose.position.x).toBe(125);
    expect(wheel.pose.pose.position.y).toBe(250);
    const qos = parseYaml(metadata.topics_with_message_count.find(topic => topic.topic_metadata.name === '/tf_static')!.topic_metadata.offered_qos_profiles);
    expect(qos[0].durability).toBe(1);
    const corrections = rows.filter(row => row.topic === '/tf').flatMap(row => (row.message as { transforms: { header: Header; child_frame_id: string; transform: { translation: { x: number } } }[] }).transforms).filter(tf => tf.header.frame_id === 'map');
    expect(corrections).toHaveLength(1);
    expect(corrections[0].child_frame_id).toBe('ODOM');
    expect(corrections[0].transform.translation.x).toBe(6);
    const chunks = rows.filter(row => row.topic === '/smart/source_chunks').map(row => ({ time: row.time, message: row.message as SourceChunk }));
    const recovered: Uint8Array[] = [];
    let offset = 0;
    for (const chunk of chunks) {
      expect(chunk.time).toBe(recording.startNs);
      expect(chunk.message.layout.dim[0].label).toBe(`smart-source-v1;source=0;offset=${offset}`);
      expect(chunk.message.layout.data_offset).toBe(0);
      recovered.push(chunk.message.data);
      offset += chunk.message.data.length;
    }
    expect(new Uint8Array(await new Blob(recovered.map(value => Uint8Array.from(value))).arrayBuffer())).toEqual(new Uint8Array(await file.arrayBuffer()));
    expect(result.warnings.some(warning => /incomplete|truncated/i.test(warning))).toBe(true);
  });

  it('archives unsupported-only sessions and missing poses without inventing sensor samples', async () => {
    const file = framed([{ sensor_id: 'future' }, { sensor_id: 'odom', odometry: { timestamp: '0' } }, { sensor_id: 'localization', localization: { localization_status: -1, scan_match_score: NaN } }]);
    const recording = await indexRecording([file]);
    const { rows, manifest } = await openBag(await exportRos2Bag([file], recording, { includeRawPointClouds: true, includeSourceArchive: true, wasmBinary }));
    expect(rows.some(row => row.topic === '/odom' || row.topic === '/localization' || row.topic === '/tf')).toBe(false);
    expect(rows.find(row => row.topic === '/smart/source_chunks')!.time).toBe(0n);
    expect(manifest.counts.source_records).toBe(3);
    expect(manifest.counts.source_bytes).toBe(file.size);
  });

  it('omits map corrections outside the odometry bracket and respects static-owned children', async () => {
    const file = framed([
      { sensor_id: 'static_transforms', static_transforms: { timestamp_ns: start.toString(), transforms: [{ parent_frame_id: 'fixed', child_frame_id: 'BASE_LINK', transform: rigidPose() }] } },
      { sensor_id: 'odom', odometry: { timestamp: ticks(start), pose: rigidPose() } },
      { sensor_id: 'localization', localization: { fixed_frame_pose: { timestamp: ticks(start + 500_000_000n), pose: rigidPose() } } },
    ]);
    const { rows } = await openBag(await exportRos2Bag([file], await indexRecording([file]), { includeRawPointClouds: true, includeSourceArchive: true, wasmBinary }));
    expect(rows.filter(row => row.topic === '/tf')).toHaveLength(0);
    expect(rows.filter(row => row.topic === '/tf_static')).toHaveLength(1);
    expect(rows.filter(row => row.topic === '/odom')).toHaveLength(1);
  });

  it('does not add a dynamic edge that would close a recorded transform cycle', async () => {
    const file = framed([
      { sensor_id: 'static_transforms', static_transforms: { timestamp_ns: start.toString(), transforms: [{ parent_frame_id: 'BASE_LINK', child_frame_id: 'ODOM', transform: rigidPose() }] } },
      { sensor_id: 'odom', odometry: { timestamp: ticks(start), pose: rigidPose() } },
    ]);
    const { rows } = await openBag(await exportRos2Bag([file], await indexRecording([file]), { includeRawPointClouds: true, includeSourceArchive: true, wasmBinary }));
    expect(rows.filter(row => row.topic === '/tf')).toHaveLength(0);
    expect(rows.filter(row => row.topic === '/tf_static')).toHaveLength(1);
  });

  it('exports reference-compatible filtered 0.8 degree scans alongside unfiltered raw rays', async () => {
    const angleStep = .8 * Math.PI / 180;
    const angles = [0, .2 * angleStep, angleStep, 2 * angleStep, 10 * Math.PI / 180, 40 * Math.PI / 180, Math.PI, 227 * angleStep];
    const distances = [2, 1, 1.5, 31, .005, 3, 4, 5];
    const points = angles.map((angle_rad, index) => ({ angle_rad, distance_m: distances[index], intensity: 99, timestamp_ns: (start + BigInt(index) * 1_000_000n).toString() }));
    const file = framed(['left', 'right'].map(side => ({ sensor_id: side + '_laser', frame_id: side.toUpperCase() + '_LIDAR', lidar_scan: { timestamp_start_ns: start.toString(), timestamp_stop_ns: (start + 10_000_000n).toString(), intensity_flag: false, points } })));
    const { rows } = await openBag(await exportRos2Bag([file], await indexRecording([file]), { includeRawPointClouds: true, includeSourceArchive: true, wasmBinary }));
    type Laser = { header: Header; angle_increment: number; angle_min: number; angle_max: number; range_min: number; range_max: number; time_increment: number; scan_time: number; ranges: Float32Array; intensities: Float32Array };
    const leftRow = rows.find(row => row.topic === '/scan_left')!;
    const left = leftRow.message as Laser;
    expect(leftRow.time).toBe(start + 10_000_000n);
    expect(left.header.stamp).toEqual({ sec: 1609511694, nanosec: 617000200 });
    expect(left.angle_increment).toBeCloseTo(angleStep, 8);
    expect(left.ranges).toHaveLength(228);
    expect(left.ranges[0]).toBe(1);
    expect(left.ranges[1]).toBe(1.5);
    expect(left.ranges[2]).toBe(Infinity);
    expect(left.ranges[50]).toBe(Infinity);
    expect(left.ranges[225]).toBe(4);
    expect(left.ranges[227]).toBe(5);
    expect(left.range_min).toBeCloseTo(.01);
    expect(left.range_max).toBe(30);
    expect(left.scan_time).toBeCloseTo(.007);
    expect(left.time_increment).toBeCloseTo(.007 / 227);
    expect(left.intensities).toHaveLength(0);
    const right = rows.find(row => row.topic === '/scan_right')!.message as Laser;
    expect(right.ranges[0]).toBe(Infinity);
    expect(right.ranges[225]).toBe(4);
    const raw = rows.find(row => row.topic === '/points_left')!.message as Cloud;
    expect(raw.width).toBe(8);
    const data = new DataView(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength);
    expect(data.getFloat64(raw.fields.find(field => field.name === 'intensity')!.offset, true)).toBe(99);
    expect(data.getUint32(raw.fields.find(field => field.name === 'intensity_present')!.offset, true)).toBe(0);
  });

  it('does not interpolate a localization correction across a 300 ms odometry interval', async () => {
    const file = framed([
      { sensor_id: 'odom', odometry: { timestamp: ticks(start), pose: rigidPose() } },
      { sensor_id: 'odom', odometry: { timestamp: ticks(start + 300_000_000n), pose: rigidPose() } },
      { sensor_id: 'localization', frame_id: 'map', localization: { fixed_frame_pose: { timestamp: ticks(start + 150_000_000n), pose: rigidPose() } } },
    ]);
    const { rows } = await openBag(await exportRos2Bag([file], await indexRecording([file]), { includeRawPointClouds: true, includeSourceArchive: true, wasmBinary }));
    expect(rows.filter(row => row.topic === '/tf')).toHaveLength(2);
  });

  it('globally orders arbitrary source times across bounded SQLite files with consistent metadata', async () => {
    const points = Array.from({ length: 32_000 }, (_, index) => ({ angle_rad: index * .0001, distance_m: 1, timestamp_ns: (start + BigInt(index)).toString() }));
    const record = { sensor_id: 'left_laser', frame_id: 'LEFT_LIDAR', lidar_scan: { timestamp_start_ns: start.toString(), timestamp_stop_ns: (start + 32_000n).toString(), points } };
    const order = Array.from({ length: 18 }, (_, index) => index % 2 === 0 ? 17 - index / 2 : (index - 1) / 2);
    const file = framed(order.map(milliseconds => ({ ...record, lidar_scan: { ...record.lidar_scan, timestamp_stop_ns: (start + BigInt(milliseconds) * 1_000_000n + 32_000n).toString() } })));
    const { rows, metadata, databaseSizes } = await openBag(await exportRos2Bag([file], await indexRecording([file]), { includeRawPointClouds: true, includeSourceArchive: true, wasmBinary }));
    expect(metadata.relative_file_paths.length).toBeGreaterThan(1);
    expect(databaseSizes.every(size => size <= 33 * 1024 * 1024)).toBe(true);
    expect(rows.filter(row => row.topic === '/points_left')).toHaveLength(18);
    expect(rows.filter(row => row.topic === '/scan_left')).toHaveLength(18);
    expect(rows.filter(row => row.topic === '/points_left').map(row => row.time)).toEqual(Array.from({ length: 18 }, (_, milliseconds) => start + BigInt(milliseconds) * 1_000_000n + 32_000n));
    expect(rows[0].topic).toBe('/smart/source_chunks');
    expect(rows.at(-1)!.topic).toBe('/smart/session');
    const archive = rows.filter(row => row.topic === '/smart/source_chunks').map(row => (row.message as SourceChunk).data);
    expect(new Uint8Array(await new Blob(archive.map(value => Uint8Array.from(value))).arrayBuffer())).toEqual(new Uint8Array(await file.arrayBuffer()));
  }, 60_000);

  it('rejects cancellation without returning a partial artifact', async () => {
    const file = framed([{ sensor_id: 'future' }]);
    const controller = new AbortController();
    controller.abort();
    await expect(exportRos2Bag([file], await indexRecording([file]), { includeRawPointClouds: true, includeSourceArchive: true, wasmBinary, signal: controller.signal })).rejects.toThrow();
  });

  it('rejects cancellation after source archival starts', async () => {
    const file = framed([{ sensor_id: 'future' }]);
    const controller = new AbortController();
    await expect(exportRos2Bag([file], await indexRecording([file]), { includeRawPointClouds: true, includeSourceArchive: true, wasmBinary, signal: controller.signal, onProgress: progress => { if (progress.phase === 'archive') controller.abort(); } })).rejects.toThrow();
  });

  it('rejects an oversized complete download before allocating an output artifact', async () => {
    const file = framed([]);
    Object.defineProperty(file, 'size', { value: 2 * 1024 * 1024 * 1024 + 1 });
    const recording = await indexRecording([framed([])]);
    await expect(exportRos2Bag([file], recording, { includeRawPointClouds: true, includeSourceArchive: true, wasmBinary })).rejects.toThrow(/2 GiB/);
  });
});

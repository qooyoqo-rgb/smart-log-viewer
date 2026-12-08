import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, openAsBlob } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { indexRecording, iterateRecords, prepareRecordingFiles, readScanFrame } from '../src/io/sensor-log';
import type { SensorRecord } from '../src/domain';

const args = process.argv.slice(2);
const outputFlag = args.indexOf('--output');
const output = outputFlag < 0 ? null : args.splice(outputFlag, 2)[1];
if (!args.length) throw new Error('Usage: npx tsx scripts/check-real-record.ts INPUT... [--output summary.json]');
const files = prepareRecordingFiles(await Promise.all(args.map(async path => {
  const file = new File([await openAsBlob(path)], basename(path));
  Object.defineProperty(file, 'webkitRelativePath', { value: `${dirname(path)}/${basename(path)}` });
  return file;
})));
const recording = await indexRecording(files);
const rawHash = createHash('sha256');
const sensors: Record<string, { count: number; firstTimeNs: bigint | null; lastTimeNs: bigint | null; generationGaps: bigint; first: SensorRecord; last: SensorRecord }> = {};
const statuses: Record<string, number> = {};
let nanScores = 0;
let zeroTimestamps = 0;
let sourceRecordBytes = 0;
let iterated = 0;
for await (const { record, raw, ref } of iterateRecords(files)) {
  iterated++;
  sourceRecordBytes += ref.length;
  rawHash.update(raw);
  if (record.timeNs === 0n) zeroTimestamps++;
  const sensor = sensors[record.sensorId] ??= { count: 0, firstTimeNs: null, lastTimeNs: null, generationGaps: 0n, first: record, last: record };
  sensor.count++;
  sensor.last = record;
  sensor.generationGaps += record.generationGap;
  if (record.kind !== 'unknown' && record.timeNs > 0n) {
    if (sensor.firstTimeNs === null || record.timeNs < sensor.firstTimeNs) sensor.firstTimeNs = record.timeNs;
    if (sensor.lastTimeNs === null || record.timeNs > sensor.lastTimeNs) sensor.lastTimeNs = record.timeNs;
  }
  if (record.kind === 'localization') {
    statuses[String(record.status)] = (statuses[String(record.status)] ?? 0) + 1;
    if (Number.isNaN(record.score)) nanScores++;
  }
}
assert.equal(iterated, recording.recordCount);
const scans = await Promise.all((['left', 'right'] as const).map(async side => {
  const index = recording.scans[side];
  const selected = [...new Set([0, Math.floor(index.length / 2), index.length - 1])].filter(i => i >= 0 && i < index.length);
  return [side, await Promise.all(selected.map(async position => {
    const frame = await readScanFrame(files, index[position].ref);
    assert.equal(frame.points.length / 3, index[position].pointCount);
    return { position, ref: index[position].ref, timeNs: frame.timeNs, sensorId: frame.sensorId, frameId: frame.frameId, pointCount: frame.points.length / 3, points: frame.points, relativeTimes: frame.relativeTimes, intensities: frame.intensities };
  }))];
}));
const sourceHashes = await Promise.all(args.map(async path => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { name: basename(path), sha256: hash.digest('hex') };
}));
const summary = {
  recordCount: recording.recordCount, counts: recording.counts, startNs: recording.startNs, endNs: recording.endNs,
  zeroTimestamps, sourceRecordBytes, decompressedRecordsSha256: rawHash.digest('hex'), sourceHashes,
  warnings: recording.warnings, statuses, nanScores, sensors, staticTransforms: recording.staticTransforms,
  events: recording.events, scans: Object.fromEntries(scans), immutableIndex: Object.isFrozen(recording) && Object.isFrozen(recording.imu) && Object.isFrozen(recording.scans.left),
};
const json = JSON.stringify(summary, (_key, value: unknown) => {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const values = Array.from(value as unknown as ArrayLike<number | bigint>);
    return { length: values.length, first: values.slice(0, 6), last: values.slice(-6) };
  }
  return value;
}, 2) + '\n';
if (output) await writeFile(output, json);
process.stdout.write(json);

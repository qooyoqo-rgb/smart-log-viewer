import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@foxglove/rosmsg';
import { MessageReader } from '@foxglove/rosmsg2-serialization';
import { unzipSync } from 'fflate';
import initSqlJs from 'sql.js';
import { parse as parseYaml } from 'yaml';
import { exportRos2Bag } from '../src/io/rosbag';
import { indexRecording } from '../src/io/sensor-log';

const [input, output, ...flags] = process.argv.slice(2);
if (flags.some(flag => !['--raw-points', '--source-archive'].includes(flag))) throw new Error('Unknown export option.');
const settings = { includeRawPointClouds: flags.includes('--raw-points'), includeSourceArchive: flags.includes('--source-archive') };
if (!input || !output) throw new Error('Usage: npx tsx scripts/check-export.ts INPUT OUTPUT.zip [--raw-points] [--source-archive]');
const source = new File([await openAsBlob(input)], basename(input));
const recording = await indexRecording([source]);
const wasmBinary = await readFile(fileURLToPath(new URL('../node_modules/sql.js/dist/sql-wasm.wasm', import.meta.url)));
const result = await exportRos2Bag([source], recording, { wasmBinary, ...settings });
const zipBytes = new Uint8Array(await result.blob.arrayBuffer());
await writeFile(output, zipBytes);
const archive = unzipSync(zipBytes);
const root = 'smart_ros2_bag/';
const metadata = parseYaml(new TextDecoder().decode(archive[root + 'metadata.yaml']), { intAsBigInt: true }).rosbag2_bagfile_information;
const manifest = JSON.parse(new TextDecoder().decode(archive[root + 'manifest.json']));
const SQL = await initSqlJs({ wasmBinary: Uint8Array.from(wasmBinary).buffer });
const sourceReader = new MessageReader(parse('std_msgs/msg/MultiArrayLayout layout\nuint8[] data\n===\nMSG: std_msgs/msg/MultiArrayLayout\nstd_msgs/msg/MultiArrayDimension[] dim\nuint32 data_offset\n===\nMSG: std_msgs/msg/MultiArrayDimension\nstring label\nuint32 size\nuint32 stride', { ros2: true }));
const chunks: { offset: number; bytes: Uint8Array }[] = [];
const counts: Record<string, number> = {};
const types: Record<string, string> = {};
let messageCount = 0;
let first: bigint | null = null, last: bigint | null = null;
const databases = [];
for (const file of metadata.relative_file_paths as string[]) {
  const bytes = archive[root + file];
  assert(bytes, `Missing ${file}`);
  const database = new SQL.Database(bytes);
  assert.equal(database.exec('PRAGMA integrity_check')[0].values[0][0], 'ok');
  const rows = database.prepare('SELECT topics.name,topics.type,CAST(messages.timestamp AS TEXT),messages.data FROM messages JOIN topics ON topics.id=messages.topic_id ORDER BY messages.id');
  let fileCount = 0;
  let fileFirst: bigint | null = null, fileLast: bigint | null = null;
  while (rows.step()) {
    const [name, type, time, data] = rows.get() as [string, string, string, Uint8Array];
    const timestamp = BigInt(time);
    assert(last === null || timestamp >= last, 'ROS bag rows must remain chronological across SQLite files.');
    first = first === null || timestamp < first ? timestamp : first;
    last = last === null || timestamp > last ? timestamp : last;
    fileFirst = fileFirst === null || timestamp < fileFirst ? timestamp : fileFirst;
    fileLast = fileLast === null || timestamp > fileLast ? timestamp : fileLast;
    counts[name] = (counts[name] ?? 0) + 1;
    types[name] = type;
    messageCount++; fileCount++;
    if (name === '/smart/source_chunks') {
      const message = sourceReader.readMessage(data) as { layout: { dim: { label: string }[]; data_offset: number }; data: Uint8Array };
      const match = /^smart-source-v1;source=0;offset=(\d+)$/.exec(message.layout.dim[0].label);
      assert(match);
      assert.equal(message.layout.data_offset, 0);
      chunks.push({ offset: Number(match[1]), bytes: message.data });
    }
  }
  rows.free(); database.close();
  const declared = metadata.files.find((entry: { path: string }) => entry.path === file);
  assert.equal(fileCount, Number(declared.message_count));
  assert.equal(fileFirst?.toString(), String(declared.starting_time.nanoseconds_since_epoch));
  assert.equal((fileLast! - fileFirst!).toString(), String(declared.duration.nanoseconds));
  databases.push({ path: file, bytes: bytes.length, messageCount: fileCount, firstNs: fileFirst?.toString(), lastNs: fileLast?.toString() });
}
assert.equal(Number(metadata.message_count), messageCount);
assert.equal(result.messageCount, messageCount);
assert.equal(String(metadata.starting_time.nanoseconds_since_epoch), first!.toString());
assert.equal(String(metadata.duration.nanoseconds), (last! - first!).toString());
for (const topic of metadata.topics_with_message_count) assert.equal(Number(topic.message_count), counts[topic.topic_metadata.name]);
const sourceHash = createHash('sha256').update(new Uint8Array(await source.arrayBuffer())).digest('hex');
const reconstructed = createHash('sha256');
let reconstructedBytes = 0;
for (const chunk of chunks.sort((a, b) => a.offset - b.offset)) {
  assert.equal(chunk.offset, reconstructedBytes);
  reconstructed.update(chunk.bytes); reconstructedBytes += chunk.bytes.length;
}
const reconstructedHash = reconstructed.digest('hex');
if (settings.includeSourceArchive) {
  assert.equal(reconstructedBytes, source.size);
  assert.equal(reconstructedHash, sourceHash);
} else assert.equal(reconstructedBytes, 0);
const summary = { input: basename(input), output, zipBytes: zipBytes.length, sourceBytes: source.size, sourceSha256: sourceHash, reconstructedSha256: settings.includeSourceArchive ? reconstructedHash : null, exportSettings: settings, sourceRecords: recording.recordCount, messageCount, counts, types, databases, manifestCounts: manifest.counts, warnings: result.warnings };
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');

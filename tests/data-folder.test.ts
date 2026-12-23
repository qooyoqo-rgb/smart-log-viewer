import { prepareRecordingFiles } from '../src/io/sensor-log';
import { describe, expect, it } from 'vitest';
import { classifyDataFiles } from '../src/io/data-folder';

describe('data directory discovery', () => {
  it('discovers app.log, every recording boot and maps while ignoring unrelated logs and video', () => {
    const paths = ['data/log/app.log', 'data/record.log/boot1/record_20210101_143454.log', 'data/record.log/boot2/record_20210101_143534.log', 'data/maps/a/a.yaml', 'data/maps/a/a.pgm', 'data/maps/a/a.pbstream', 'data/log/slam.log', 'data/screen_recordings/screen.mp4'];
    const files = paths.map(path => {
      const file = new File([], path.split('/').pop()!);
      Object.defineProperty(file, 'webkitRelativePath', { value: path });
      return file;
    });
    const result = classifyDataFiles(files);
    expect(result.app).toBe(files[0]);
    expect(result.sensors).toEqual(files.slice(1, 3));
    expect(result.maps).toEqual(files.slice(3, 6));
  });
  it('requires an unambiguous app.log and allows a directory without maps', () => {
    expect(classifyDataFiles([new File([], 'app.log'), new File([], 'record.log')]).maps).toEqual([]);
    expect(() => classifyDataFiles([new File([], 'app.log'), new File([], 'app.log')])).toThrow(/多份/);
  });
});

it('orders the to_now recording with timestamped segments and excludes its report', () => {
  const first = new File([], 'record_20261223_054631.log');
  const last = new File([], 'record_20261223_055754_to_now.log');
  const report = new File([], 'record_20261223_055754_to_now_report.txt');
  const { sensors } = classifyDataFiles([last, report, first]);
  expect(sensors).toEqual([last, first]);
  expect(prepareRecordingFiles(sensors).map(file => file.name)).toEqual([first.name, last.name]);
});

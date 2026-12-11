import type { Recording, ScanFrame } from './domain';
import { indexRecording, prepareRecordingFiles, readScanFrame } from './io/sensor-log';
import { exportRos2Bag } from './io/rosbag';
import { RECORDING_WORKER_PROTOCOL } from './lib/worker-protocol';

let files: File[] = [];
let recording: Recording | null = null;
const cache = new Map<string, ScanFrame>();

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  const onProgress = (progress: unknown) => self.postMessage({ id, type: 'progress', progress });
  try {
    let result: unknown;
    if (type === 'open') {
      files = prepareRecordingFiles(data.files);
      cache.clear();
      recording = await indexRecording(files, { onProgress });
      result = recording;
    } else if (type === 'scan') {
      const key = `${data.ref.fileIndex}:${data.ref.offset}`;
      let frame = cache.get(key);
      if (!frame) {
        frame = await readScanFrame(files, data.ref);
        cache.set(key, frame);
        if (cache.size > 12) cache.delete(cache.keys().next().value!);
      }
      result = frame;
    } else if (type === 'export') {
      if (!recording) throw new Error('请先导入日志。');
      result = await exportRos2Bag(files, recording, { ...data.settings, session: data.session, onProgress });
    } else throw new Error('未知数据任务。');
    self.postMessage({ id, type: 'result', result });
  } catch (error) {
    self.postMessage({ id, type: 'error', error: error instanceof Error ? error.message : String(error) });
  }
};

self.postMessage({ type: 'ready', protocol: RECORDING_WORKER_PROTOCOL });

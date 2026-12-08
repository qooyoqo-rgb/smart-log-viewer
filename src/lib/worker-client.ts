import type { ExportResult, Progress, RecordRef, Recording, ScanFrame } from '../domain';

type Pending = { resolve: (value: unknown) => void; reject: (reason: Error) => void; progress?: (progress: Progress) => void };

export class RecordingClient {
  private worker = new Worker(new URL('../recording.worker.ts', import.meta.url), { type: 'module' });
  private sequence = 0;
  private pending = new Map<number, Pending>();

  constructor() {
    this.worker.onmessage = ({ data }) => {
      const pending = this.pending.get(data.id);
      if (!pending) return;
      if (data.type === 'progress') pending.progress?.(data.progress);
      else {
        this.pending.delete(data.id);
        if (data.type === 'error') pending.reject(new Error(data.error));
        else pending.resolve(data.result);
      }
    };
    this.worker.onerror = event => {
      for (const pending of this.pending.values()) pending.reject(new Error(event.message || '数据 Worker 异常，请重新导入日志。'));
      this.pending.clear();
    };
  }

  private request<T>(type: string, payload: object, progress?: (progress: Progress) => void): Promise<T> {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as T), reject, progress });
      this.worker.postMessage({ id, type, ...payload });
    });
  }

  open(files: File[], progress: (progress: Progress) => void) { return this.request<Recording>('open', { files }, progress); }
  scan(ref: RecordRef) { return this.request<ScanFrame>('scan', { ref }); }
  export(progress: (progress: Progress) => void) { return this.request<ExportResult>('export', {}, progress); }

  close() {
    this.worker.terminate();
    for (const pending of this.pending.values()) pending.reject(new Error('已取消当前数据任务。'));
    this.pending.clear();
  }
}

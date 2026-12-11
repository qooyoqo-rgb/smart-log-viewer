import type { BagExportSettings, ExportResult, Progress, RecordRef, Recording, ScanFrame, SessionContext } from '../domain';

import { RECORDING_WORKER_PROTOCOL } from './worker-protocol';

type Pending = { resolve: (value: unknown) => void; reject: (reason: Error) => void; progress?: (progress: Progress) => void };

export class RecordingClient {
  private worker = new Worker(new URL('../recording.worker.ts', import.meta.url), { type: 'module' });
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private ready = false;
  private closed = false;
  private failure: Error | null = null;

  constructor() {
    this.worker.onmessage = ({ data }) => {
      if (data.type === 'ready') {
        if (data.protocol !== RECORDING_WORKER_PROTOCOL) {
          this.fail(new Error('网页与数据模块版本不一致，请按 Ctrl+Shift+R 强制刷新网页后重新导入日志。'));
        } else this.ready = true;
        return;
      }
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
      const message = this.ready ? '数据处理后台已停止，请重新导入日志；若仍失败，请刷新网页。' : '数据模块加载失败，网页可能已更新。请刷新网页后重新导入日志。';
      this.fail(new Error(event.message ? `${message}\n${event.message}` : message));
    };
    this.worker.onmessageerror = () => this.fail(new Error('数据后台返回的消息无法读取，请重新导入日志。'));
  }

  private fail(error: Error) {
    if (this.closed || this.failure) return;
    this.failure = error;
    this.worker.terminate();
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private request<T>(type: string, payload: object, progress?: (progress: Progress) => void): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(new Error('已取消当前数据任务。'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as T), reject, progress });
      try { this.worker.postMessage({ id, type, ...payload }); }
      catch (error) { this.pending.delete(id); reject(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  open(files: File[], progress: (progress: Progress) => void) { return this.request<Recording>('open', { files }, progress); }
  scan(ref: RecordRef) { return this.request<ScanFrame>('scan', { ref }); }
  export(progress: (progress: Progress) => void, settings: BagExportSettings, session?: SessionContext) { return this.request<ExportResult>('export', { settings, session }, progress); }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
    for (const pending of this.pending.values()) pending.reject(new Error('已取消当前数据任务。'));
    this.pending.clear();
  }
}

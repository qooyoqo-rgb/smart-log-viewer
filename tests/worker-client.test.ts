import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordingClient } from '../src/lib/worker-client';

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  messages: { id: number; type: string }[] = [];
  terminate = vi.fn();
  postMessage = vi.fn((message: { id: number; type: string }) => this.messages.push(message));
  constructor() { FakeWorker.instances.push(this); }
  receive(data: unknown) { this.onmessage?.({ data } as MessageEvent); }
  crash(message = '') { this.onerror?.({ message } as ErrorEvent); }
}

beforeEach(() => { FakeWorker.instances = []; vi.stubGlobal('Worker', FakeWorker); });
afterEach(() => vi.unstubAllGlobals());

describe('recording worker lifecycle', () => {
  it('reports startup failure and rejects subsequent requests immediately', async () => {
    const client = new RecordingClient();
    const result = client.open([], () => {});
    const worker = FakeWorker.instances[0];
    worker.crash();
    await expect(result).rejects.toThrow('刷新网页');
    await expect(client.open([], () => {})).rejects.toThrow('数据模块加载失败');
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('resolves requests after readiness and distinguishes a later runtime failure', async () => {
    const client = new RecordingClient();
    const worker = FakeWorker.instances[0];
    worker.receive({ type: 'ready' });
    const result = client.open([], () => {});
    worker.receive({ id: worker.messages[0].id, type: 'result', result: { recordCount: 12 } });
    await expect(result).resolves.toEqual({ recordCount: 12 });
    const next = client.open([], () => {});
    worker.crash('runtime failure');
    await expect(next).rejects.toThrow('数据处理后台已停止');
    await expect(client.open([], () => {})).rejects.toThrow('runtime failure');
  });

  it('a new client can import after the previous worker failed', async () => {
    const failed = new RecordingClient();
    FakeWorker.instances[0].crash();
    await expect(failed.open([], () => {})).rejects.toThrow();
    const replacement = new RecordingClient();
    const worker = FakeWorker.instances[1];
    const result = replacement.open([], () => {});
    worker.receive({ type: 'ready' });
    worker.receive({ id: worker.messages[0].id, type: 'result', result: { recordCount: 20 } });
    await expect(result).resolves.toEqual({ recordCount: 20 });
  });

  it('rejects pending requests when messages cannot be decoded', async () => {
    const client = new RecordingClient();
    const result = client.open([], () => {});
    FakeWorker.instances[0].onmessageerror?.();
    await expect(result).rejects.toThrow('消息无法读取');
    await expect(client.open([], () => {})).rejects.toThrow('消息无法读取');
  });

  it('closes once and never posts another request to a terminated worker', async () => {
    const client = new RecordingClient();
    const result = client.open([], () => {});
    const worker = FakeWorker.instances[0];
    client.close(); client.close();
    await expect(result).rejects.toThrow('已取消');
    await expect(client.open([], () => {})).rejects.toThrow('已取消');
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(worker.messages).toHaveLength(1);
  });
});

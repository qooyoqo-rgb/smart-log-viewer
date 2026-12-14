import { wallToBoot } from './clock';
import type { CpuLog, CpuSample, Recording } from '../domain';

function epochNs(value: string): bigint | null {
  if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 1_000_000_000n + BigInt((fraction + '000000000').slice(0, 9));
}

export async function readCpuFiles(files: readonly File[], recording: Pick<Recording, 'startNs' | 'endNs' | 'clockSegments'>): Promise<CpuLog> {
  const result: CpuLog = { samples: [], sources: [], cores: 4, modules: [], warnings: [] };
  for (const file of files) {
    const convert = recording.clockSegments ? wallToBoot(recording.clockSegments) : null;
    const source = file.webkitRelativePath || file.name;
    let headers: string[] = [], cores = 4, invalid = 0;
    const samples: CpuSample[] = [];
    const process = (line: string) => {
      const text = line.trim().replace(/^\uFEFF/, '');
      if (!text) return;
      if (text.startsWith('#')) {
        const count = /\bncpu=(\d+)/.exec(text);
        if (count && Number(count[1]) > 0 && Number(count[1]) <= 1024) cores = Number(count[1]);
        return;
      }
      if (!headers.length) { headers = text.split(',').map(value => value.trim()); return; }
      // The companion TID CSV is diagnostic detail, not another process sample.
      if (!headers.includes('process_cpu_pct')) return;
      const columns = text.split(',');
      const read = (name: string) => columns[headers.indexOf(name)]?.trim() ?? '';
      const number = (name: string) => {
        const value = read(name) === '' ? NaN : Number(read(name));
        return Number.isFinite(value) ? value : NaN;
      };
      const epoch = epochNs(read('epoch_s'));
      if (epoch === null) { invalid++; return; }
      const timeNs = convert ? convert(epoch) : epoch;
      if (timeNs === null) return;
      if (timeNs < recording.startNs || timeNs > recording.endNs) return;
      samples.push({ timeNs, source, cores, pid: number('pid'), processCpu: number('process_cpu_pct'),
        systemCpu: number('system_cpu_pct') * cores, memoryPercent: number('process_mem_pct'),
        rssMiB: number('rss_kb') / 1024, virtualMiB: number('vsz_kb') / 1024,
        moduleCpu: Object.fromEntries(headers.filter(name => name.endsWith('_cpu_pct') && !['process_cpu_pct', 'system_cpu_pct'].includes(name))
          .map(name => [name.slice(0, -8), number(name)])) });
    };
    let tail = '';
    const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        const lines = (tail + part.value).split('\n'); tail = lines.pop()!;
        for (const line of lines) process(line);
      }
      if (tail) process(tail);
    } finally { reader.releaseLock(); }
    if (headers.includes('tid') && headers.includes('thread_cpu_pct')) continue;
    if (!headers.includes('epoch_s') || !headers.includes('process_cpu_pct')) {
      result.warnings.push(`${source}：缺少 epoch_s 或 process_cpu_pct，未加载。`);
      continue;
    }
    if (samples.length) {
      result.sources.push(source);
      result.cores = result.sources.length === 1 ? cores : Math.max(result.cores, cores);
      for (const sample of samples) result.samples.push(sample);
      for (const name of Object.keys(samples[0].moduleCpu)) if (!result.modules.includes(name)) result.modules.push(name);
    }
    if (invalid) result.warnings.push(`${source}：忽略 ${invalid} 行无效 CPU 时间戳。`);
  }
  result.samples.sort((a, b) => a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0);
  return result;
}

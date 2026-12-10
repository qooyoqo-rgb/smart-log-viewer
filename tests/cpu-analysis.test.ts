import { describe, expect, it } from 'vitest';
import type { CpuLog, TimelineEvent } from '../src/domain';
import { readCpuFiles } from '../src/io/cpu';
import { readAppLog } from '../src/io/events';
import { classifyDataFiles } from '../src/io/data-folder';
import { cpuAnnotations, cpuPhaseSegments, cpuStageStatistics } from '../src/lib/cpu-analysis';
import { layoutPlotMarkers } from '../src/lib/plot-data';

const origin = 1609504800_000000000n;
const bounds = { startNs: origin, endNs: origin + 12_000000000n };
const event = (second: number, kind: TimelineEvent['kind']): TimelineEvent => ({ timeNs: origin + BigInt(second) * 1000000000n, kind, label: kind, source: 'app.log' });
const header = '# ncpu=4\nepoch_s,iso8601,pid,process_cpu_pct,system_cpu_pct,Map_cpu_pct,PureLocal_cpu_pct,CartoMapping_cpu_pct,other_cpu_pct\n';

describe('named module CPU import', () => {
  it('reads exact new columns including zeros and fractional epochs without counting companion TIDs again', async () => {
    const main = new File([header + '1609504800.123456789,,123,156,50,6,100,0,50\n1609504801,,123,160,55,8,,0,Infinity\n'], 'run1.csv');
    const detail = new File(['epoch_s,iso8601,pid,tid,thread_name,thread_cpu_pct\n1609504800.123456789,,123,456,"PureLocal",100\n'], 'run1_threads.csv');
    const cpu = await readCpuFiles([main, detail], bounds);
    expect(cpu.samples).toHaveLength(2);
    expect(cpu.modules).toEqual(['Map', 'PureLocal', 'CartoMapping', 'other']);
    expect(cpu.samples[0]).toMatchObject({ timeNs: origin + 123456789n, processCpu: 156, systemCpu: 200, moduleCpu: { Map: 6, PureLocal: 100, CartoMapping: 0, other: 50 } });
    expect(cpu.samples[1].moduleCpu.PureLocal).toBeNaN();
    expect(cpu.samples[1].moduleCpu.other).toBeNaN();
    expect(cpu.sources).toEqual(['run1.csv']);
    expect(cpu.warnings).toEqual([]);
  });

  it('discovers custom output names in data/cpu while leaving unrelated CSVs alone', () => {
    const file = new File([], 'run1.csv');
    Object.defineProperty(file, 'webkitRelativePath', { value: 'data/cpu/run1.csv' });
    expect(classifyDataFiles([file, new File([], 'report.csv')]).cpu).toEqual([file]);
  });
});

describe('operational CPU stages', () => {
  it('uses enable events, carries pre-recording state, excludes localization status and restores localization after navigation', () => {
    const events = [event(-2, 'session-start'), event(-1, 'localization-start'), event(2, 'navigation-start'),
      { ...event(3, 'localization-status'), status: 2 }, event(4, 'relocalization'), event(5, 'navigation-end'),
      event(6, 'localization-stop'), event(7, 'mapping-start'), event(9, 'mapping-end'), event(11, 'session-start')];
    const phases = cpuPhaseSegments(bounds, events.reverse());
    expect(phases.map(phase => [Number((phase.startNs - origin) / 1000000000n), Number((phase.endNs - origin) / 1000000000n), phase.mode])).toEqual([
      [0, 2, 'localization'], [2, 5, 'navigation'], [5, 6, 'localization'], [6, 7, 'idle'], [7, 9, 'mapping'], [9, 12, 'idle'],
    ]);
    const { bands, markers } = cpuAnnotations(bounds, phases, events);
    expect(bands[1]).toMatchObject({ start: 2, end: 5, tone: 'navigation' });
    expect(markers.map(marker => marker.label)).toEqual(['开始导航', '结束导航', '关闭定位', '开启建图', '关闭建图']);
  });

  it('resets navigation on stop/restart and leaves unsupported state unknown', () => {
    expect(cpuPhaseSegments(bounds, [event(2, 'localization-status')])[0].mode).toBe('unknown');
    const phases = cpuPhaseSegments(bounds, [event(1, 'navigation-start'), event(3, 'localization-stop'), event(4, 'navigation-end'), event(5, 'navigation-start'), event(7, 'session-start')]);
    expect(phases.map(phase => phase.mode)).toEqual(['unknown', 'navigation', 'idle', 'navigation', 'idle']);
  });

  it('assigns exact boundaries to the next phase and averages only finite recorded module values', async () => {
    const cpu = await readCpuFiles([new File([header + [
      '1609504800,,123,100,25,0,,0,0',
      '1609504801,,123,200,50,10,,20,0',
      '1609504802,,123,300,75,100,,30,0',
      '1609504803,,123,400,100,200,,40,0',
      '1609504812,,123,200,50,300,,0,0',
    ].join('\n')], 'cpu.csv')], bounds);
    const phases = cpuPhaseSegments(bounds, [event(0, 'session-start'), event(2, 'mapping-start'), event(3, 'mapping-end')]);
    const { rows, counts } = cpuStageStatistics(cpu, phases);
    expect(counts).toMatchObject({ idle: 4, mapping: 1, localization: 0, navigation: 0 });
    expect(rows.find(row => row.id === 'module:Map')?.cells.idle).toEqual({ mean: 127.5, peak: 300, count: 4 });
    expect(rows.find(row => row.id === 'module:Map')?.cells.mapping).toEqual({ mean: 100, peak: 100, count: 1 });
    expect(rows.find(row => row.id === 'module:PureLocal')?.cells.idle.count).toBe(0);
    expect(rows[0].cells.navigation.mean).toBeNaN();
    expect(cpuStageStatistics({ ...cpu, modules: [] } as CpuLog, phases).rows).toHaveLength(2);
  });

  it('recognizes actual navigation start/result/abort/failure logs but ignores rejected requests', async () => {
    const line = (second: number, text: string) => `[2021-01-01 12:40:${String(second).padStart(2, '0')}.000] [LOGIC] [info] ${text}`;
    const app = await readAppLog(new File([[line(0, 'Application Start config_dir=config/'), line(1, 'HandleTimeStamp now: 1609504801.0'),
      line(2, 'navigate rejected: requested map=a'), line(3, 'navigate to location: A -> (1, 2, 0)'),
      line(4, 'COneClickRecallLogic start: goal=(1, 2, 0)'), line(5, 'COneClickRecallLogic report result: state=2, err=0'),
      line(6, 'COneClickRecallLogic start: goal=(1, 2, 0)'), line(7, 'COneClickRecallLogic exit: aborted=true, blocked=false'),
      line(8, 'COneClickRecallLogic start: goal=(1, 2, 0)'), line(9, 'COneClickRecallLogic get nav failed, code=1'),
      line(10, 'COneClickRecallLogic onHalted------------'), line(12, 'end')].join('\n')], 'app.log'), bounds);
    expect(app.events.filter(item => item.kind.startsWith('navigation')).map(item => item.kind)).toEqual([
      'navigation-start', 'navigation-end', 'navigation-start', 'navigation-end', 'navigation-start', 'navigation-end', 'navigation-end',
    ]);
  });

  it('clips and groups crowded labels without losing events, and expands them when zoomed', () => {
    const markers = [0, 1, 2, 3, 4, 5].map(seconds => ({ seconds, label: '开启定位', tone: 'localization' as const }));
    const groups = layoutPlotMarkers(markers, [0, 5], 105);
    expect(groups.flatMap(group => group.markers)).toHaveLength(6);
    expect(groups.every(group => group.left >= 0 && group.left + group.width <= 105)).toBe(true);
    expect(layoutPlotMarkers(markers, [2, 3], 400).flatMap(group => group.markers).map(item => item.seconds)).toEqual([2, 3]);
  });
});

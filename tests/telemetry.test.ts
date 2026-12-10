import { describe, expect, it } from 'vitest';
import type { CpuSample, LocalizationRecord, Recording, TimelinePhase } from '../src/domain';
import { readCpuFiles } from '../src/io/cpu';
import { buildConfidencePlot, buildCpuPlots } from '../src/lib/telemetry-plots';
import { scanMapPose, type TrajectoryPath } from '../src/lib/session-trajectory';
import { findTransform, transformPoint } from '../src/lib/geometry';
import { DEFAULT_ROBOT_CONFIG } from '../src/io/maps';

const origin = 1609508951_000000000n;
const bounds = { startNs: origin, endNs: origin + 10_000000000n };
const header = '# proc=wheelchair_application, interval_s=0.5, ncpu=4\nepoch_s,iso8601,pid,process_cpu_pct,process_mem_pct,rss_kb,vsz_kb,threads,system_cpu_pct\n';

describe('resource CSV time and CPU conventions', () => {
  it('keeps per-core process CPU, scales system CPU, converts KiB to MiB and preserves duplicate epoch samples', async () => {
    const file = new File([header + '1609508951,,1,150,2.5,65536,2097152,20,25\n1609508951,,1,175,2.6,66560,2097152,20,30\n1609508951.123456789,,1,200,2.7,67584,2097152,20,40\n'], 'cpu_sample.csv');
    const cpu = await readCpuFiles([file], bounds);
    expect(cpu.cores).toBe(4);
    expect(cpu.samples).toHaveLength(3);
    expect(cpu.samples[0]).toMatchObject({ processCpu: 150, systemCpu: 100, rssMiB: 64, virtualMiB: 2048, memoryPercent: 2.5, timeNs: origin });
    expect(cpu.samples[1].timeNs).toBe(origin);
    expect(cpu.samples[2].timeNs).toBe(origin + 123456789n);
    const plots = buildCpuPlots(cpu, origin);
    expect(plots[0].yRange).toEqual([0, 400]);
    expect([...plots[0].series[0].values]).toEqual([150, 175, 200]);
  });

  it('filters unrelated clock epochs and reports malformed CSV without synthesizing memory values', async () => {
    const cpu = await readCpuFiles([
      new File([header + '1795852400,,1,150,2.5,65536,2097152,20,25'], 'cpu_old.csv'),
      new File([header + '1609508952,,1,200,,,,,30\ninvalid,,1,0,0,0,0,0,0'], 'cpu_current.csv'),
      new File(['epoch_s,load\n1609508952,2'], 'cpu_broken.csv'),
    ], bounds);
    expect(cpu.samples).toHaveLength(1);
    expect(cpu.samples[0].rssMiB).toBeNaN();
    expect(cpu.sources).toEqual(['cpu_current.csv']);
    expect(cpu.warnings).toHaveLength(2);
  });

  it('breaks resource curves at process restarts and missing intervals', () => {
    const sample = (second: number, pid: number): CpuSample => ({ timeNs: origin + BigInt(second) * 1000000000n, pid, source: 'cpu.csv', cores: 4, processCpu: 200, systemCpu: 240, rssMiB: 100, virtualMiB: 2000, memoryPercent: 2.4, moduleCpu: {} });
    const plots = buildCpuPlots({ samples: [sample(0, 1), sample(1, 2), sample(8, 2)], sources: ['cpu.csv'], cores: 4, modules: [], warnings: [] }, origin);
    expect([...plots[0].series[0].values]).toEqual([200, NaN, 200, NaN, 200]);
  });
});

describe('localization confidence chart', () => {
  const recording = (samples: { second: number; score: number }[]) => ({ ...bounds, localization: samples.map(sample => ({ timeNs: origin + BigInt(sample.second) * 1000000000n, score: sample.score } as LocalizationRecord)) } as Recording);
  it('omits unavailable confidence, retains recorded zero and preserves gaps', () => {
    expect(buildConfidencePlot(recording([]))).toBeNull();
    expect(buildConfidencePlot(recording([{ second: 0, score: NaN }]))).toBeNull();
    const plot = buildConfidencePlot(recording([{ second: 0, score: .9 }, { second: 1, score: 0 }, { second: 8, score: .4 }]))!;
    expect([...plot.series[0].values]).toEqual([.9, 0, NaN, .4]);
    expect([...plot.times]).toEqual([0, 1, 8, 8]);
  });
});

describe('map scan registration', () => {
  const pose = (x: number) => ({ position: [x, 0, 0] as [number, number, number], orientation: [0, 0, 0, 1] as [number, number, number, number] });
  const phase: TimelinePhase = { ...bounds, mode: 'localization', session: 'boot1:a', mapId: 'a', label: '定位中', tone: 'localization' };
  const path: TrajectoryPath = { kind: 'localization', session: phase.session, mapId: 'a', reference: false, source: 'record.log', points: [{ timeNs: origin, pose: pose(0), trajectoryId: 0 }, { timeNs: origin + 1000000000n, pose: pose(10), trajectoryId: 0 }] };
  it('uses the scan sampling time instead of the later playback cursor', () => {
    expect(scanMapPose([phase], [path], origin + 500000000n, origin + 800000000n)?.position[0]).toBe(5);
    expect(scanMapPose([phase], [path], origin + 900000000n, origin + 800000000n)).toBeNull();
    expect(scanMapPose([phase], [path], origin, origin + 2000000000n)).toBeNull();
    const next = { ...phase, startNs: origin + 600000000n, session: 'boot1:b', mapId: 'b' };
    expect(scanMapPose([{ ...phase, endNs: next.startNs }, next], [path], origin + 500000000n, origin + 800000000n)).toBeNull();
  });
  it('applies sensor extrinsics followed by map-frame robot rotation', () => {
    const sensor = findTransform('BASE_LINK', 'LEFT_LIDAR', DEFAULT_ROBOT_CONFIG.transforms)!;
    const mapPose = { position: [10, 20, 0], orientation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] } as typeof sensor;
    const point = transformPoint(mapPose, transformPoint(sensor, [1, 0, 0]));
    expect(point[0]).toBeCloseTo(10 - .268);
    expect(point[1]).toBeCloseTo(20 + 1.5428);
  });
});

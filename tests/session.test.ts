import { describe, expect, it } from 'vitest';
import type { LocalizationRecord, MapPackage, MappingTrajectory, Recording, TimelineEvent } from '../src/domain';
import { phaseAt, phaseSegments, readAppLog } from '../src/io/events';
import { sessionTrajectories, trajectoryPose, trajectoryStroke } from '../src/lib/session-trajectory';
import { canShowMap, mapForPhase } from '../src/lib/session-map';

const startNs = 1609504800_000000000n;
const recording: Recording = { files: [], startNs, endNs: startNs + 120_000000000n, recordCount: 0, counts: {}, warnings: [], imu: [], odom: [], localization: [], wheel: [], staticTransforms: [], scans: { left: [], right: [], undistorted: [] }, events: [] };
const line = (time: string, message: string) => `[2021-01-01 ${time}] [LOGIC] [info] [test.cpp:1] ${message}`;

describe('Smart application lifecycle', () => {
  it('preserves hyphens in map names and hides a failed relocation until a new attempt', async () => {
    const app = await readAppLog(new File([[line('12:40:00.000', 'Application Start config_dir=config/'),
      line('12:40:01.000', 'HandleTimeStamp now: 1609504801.000'),
      line('12:40:02.000', 'SetSlamCommandData mapping_task:START, map_id:second-map------'),
      line('12:40:20.000', 'SetSlamCommandData mapping_task:END, map_id:second-map------'),
      line('12:40:21.000', 'auto location: load map second-map, attempt=1'),
      line('12:40:22.000', 'auto location: relocation failed'), line('12:42:00.000', 'end')].join('\n')], 'app.log'), recording);
    expect(app.events.find(event => event.kind === 'mapping-start')?.mapId).toBe('second-map');
    const phases = phaseSegments(recording, app.events);
    expect(phaseAt(phases, startNs + 23_000000000n)).toMatchObject({ mode: 'idle', mapId: 'second-map' });
  });

  it('selects the new phase at an event boundary and the final phase at the end of a recording', () => {
    const phases = phaseSegments(recording, [{ kind: 'mapping-start', label: 'start', source: 'app.log:1', timeNs: startNs }, { kind: 'mapping-end', label: 'end', source: 'app.log:2', timeNs: startNs + 60_000000000n }]);
    expect(phaseAt(phases, startNs + 59_999999999n)?.mode).toBe('mapping');
    expect(phaseAt(phases, startNs + 60_000000000n)?.mode).toBe('idle');
    expect(phaseAt(phases, recording.endNs)?.mode).toBe('idle');
    expect(phaseAt(phases, recording.endNs + 1n)).toBeNull();
  });
  it('calibrates the actual START/END format and carries state across the recording boundary', async () => {
    const text = [line('12:39:40.000', 'Application Start config_dir=config/'),
      line('12:39:45.000', 'auto location: load map 1, attempt=1'),
      line('12:39:46.100', 'Relocalization initial pose: relocalization_timestamp=1609504786.090'),
      line('12:40:20.000', 'auto location: stopped, localization switch set false'),
      line('12:40:20.100', 'CSlamLogic SetSlamCommandData mapping_task:START, map_id:2------'),
      line('12:40:50.000', 'CSlamLogic SetSlamCommandData mapping_task:END, map_id:2------'),
      line('12:41:00.000', 'auto location: load map 2, attempt=1'),
      line('12:42:00.000', 'end')].join('\n');
    const app = await readAppLog(new File([text], 'app.log'), recording);
    expect(app.offsetsNs).toEqual([0n]);
    expect(app.events.find(event => event.kind === 'mapping-start')?.mapId).toBe('2');
    const phases = phaseSegments(recording, [...app.events,
      { timeNs: startNs + 30_000000000n, kind: 'localization-status', status: -1, label: 'off', source: 'localization' },
      { timeNs: startNs + 35_000000000n, kind: 'localization-status', status: 0, label: 'stale', source: 'localization' }]);
    expect(phases[0].mode).toBe('relocating');
    const mapping = phases.filter(phase => phase.mode === 'mapping');
    expect(mapping).toHaveLength(1);
    expect(mapping[0].startNs).toBe(startNs + 20_100000000n);
    expect(mapping[0].endNs).toBe(startNs + 50_000000000n);
    expect(phases[phases.length - 1].mapId).toBe('2');
  });

  it('does not reuse calibration from an unrelated boot or silently accept a mismatched log', async () => {
    const text = [line('12:39:40.000', 'Application Start config_dir=config/'),
      line('12:39:46.100', 'Relocalization initial pose: relocalization_timestamp=1609504786.090'),
      line('12:39:50.000', 'end'), line('12:40:00.000', 'Application Start config_dir=config/'),
      line('12:41:00.000', 'CSlamLogic SetSlamCommandData mapping_task:START, map_id:2------')].join('\n');
    await expect(readAppLog(new File([text], 'app.log'), recording)).rejects.toThrow(/校准/);
  });

  it('can calibrate mapping-only app logs from the recorded device clock', async () => {
    const app = await readAppLog(new File([[line('12:40:00.000', 'Application Start config_dir=config/'),
      line('12:40:05.000', 'HandleTimeStamp ---- ts: 1609504804.990, now: 1609504805.000'),
      line('12:40:10.000', 'CSlamLogic SetSlamCommandData mapping_task:START, map_id:2------'),
      line('12:42:00.000', 'end')].join('\n')], 'app.log'), recording);
    expect(app.events.find(event => event.kind === 'mapping-start')?.timeNs).toBe(startNs + 10_000000000n);
  });
});

describe('automatic map selection', () => {
  it('switches by lifecycle map ID and never falls back to an unrelated map', () => {
    const maps: MapPackage[] = ['first', 'second'].map(name => ({ name, localization: null, obstacle: null, warnings: [] }));
    const events: TimelineEvent[] = [
      { timeNs: startNs, kind: 'localization-start', mapId: 'first', label: 'start', source: 'app.log:1' },
      { timeNs: startNs + 20_000000000n, kind: 'localization-start', mapId: 'second', label: 'start', source: 'app.log:2' },
      { timeNs: startNs + 40_000000000n, kind: 'mapping-start', mapId: 'missing', label: 'start', source: 'app.log:3' },
    ];
    const phases = phaseSegments(recording, events);
    expect(mapForPhase(maps, phaseAt(phases, startNs))?.name).toBe('first');
    expect(mapForPhase(maps, phaseAt(phases, startNs + 25_000000000n))?.name).toBe('second');
    expect(mapForPhase(maps, phaseAt(phases, startNs + 45_000000000n))).toBeNull();
    expect(mapForPhase(maps, null)).toBeNull();
  });

  it('shows the completed raster during mapping with a matching optimized trajectory and hides it in unlocalized states', () => {
    const phase = phaseSegments(recording, [{ timeNs: startNs, kind: 'localization-start', mapId: 'a', label: 'start', source: 'app.log:1' }])[0];
    const current = { pose: { position: [1, 2, 0], orientation: [0, 0, 0, 1] }, status: 0 } as LocalizationRecord;
    expect(canShowMap(phase, current)).toBe(true);
    expect(canShowMap({ ...phase, mode: 'mapping' }, current)).toBe(false);
    expect(canShowMap({ ...phase, mode: 'mapping' }, null, true)).toBe(true);
    expect(canShowMap({ ...phase, mode: 'idle' }, current)).toBe(false);
    expect(canShowMap({ ...phase, mode: 'relocating' }, current)).toBe(false);
    expect(canShowMap(phase, { ...current, status: -1 })).toBe(false);
    expect(canShowMap(phase, { ...current, status: 2 })).toBe(false);
    expect(canShowMap(phase, null)).toBe(false);
  });
});

describe('phase-specific mapping poses', () => {
  const events: TimelineEvent[] = [
    { timeNs: startNs, kind: 'mapping-start', mapId: '2', label: 'start', source: 'app.log:1' },
    { timeNs: startNs + 60_000000000n, kind: 'mapping-end', mapId: '2', label: 'end', source: 'app.log:2' },
  ];
  const pose = (x: number) => ({ position: [x, 0, 0] as [number, number, number], orientation: [0, 0, 0, 1] as [number, number, number, number] });
  const saved: MappingTrajectory = { mapId: '2', source: '2.pbstream', points: [{ timeNs: startNs + 1_000000000n, pose: pose(1), trajectoryId: 0 }, { timeNs: startNs + 3_000000000n, pose: pose(3), trajectoryId: 0 }] };
  it('splits only the drawn localization line at navigation boundaries', () => {
    const path = { kind: 'localization' as const, session: 'a', reference: false, source: 'test',
      points: [0, 1, 2, 4].map(x => ({ timeNs: startNs + BigInt(x) * 1_000_000_000n, pose: pose(x), trajectoryId: 0 })) };
    const navigation = [
      { startNs: startNs + 250_000_000n, endNs: startNs + 750_000_000n },
      { startNs: startNs + 1_000_000_000n, endNs: startNs + 2_000_000_000n },
      { startNs: startNs + 3_000_000_000n, endNs: startNs + 5_000_000_000n },
    ];
    const stroke = trajectoryStroke(path, navigation);
    expect(stroke.filter(p => !p.move).map(p => [p.x, p.navigating])).toEqual([
      [0.25, false], [0.75, true], [1, false], [2, true],
    ]);
    expect(stroke.at(-1)).toMatchObject({ x: 4, move: true });
    expect(path.points).toHaveLength(4);
    expect(trajectoryStroke(path, []).some(p => p.navigating)).toBe(false);
    expect(trajectoryStroke({ ...path, kind: 'mapping' }, navigation).some(p => p.navigating)).toBe(false);
  });

  it('uses matching optimized pbstream nodes and interpolates the robot within its phase', () => {
    const paths = sessionTrajectories(recording, phaseSegments(recording, events), [saved]);
    expect(paths[0].reference).toBe(false);
    expect(trajectoryPose(paths[0], startNs + 2_000000000n)?.pose.position[0]).toBeCloseTo(2);
    expect(trajectoryPose(paths[0], startNs)).toBeNull();
    expect(trajectoryPose(paths[0], startNs + 10_000000000n)).toBeNull();
  });
  it('does not overlay a different map trajectory or call odometry a saved mapping result', () => {
    const paths = sessionTrajectories(recording, phaseSegments(recording, events), [{ ...saved, mapId: '3' }]);
    expect(paths[0].reference).toBe(true);
    expect(paths[0].source).toContain('里程计参考');
    expect(paths[0].points).toEqual([]);
  });
});

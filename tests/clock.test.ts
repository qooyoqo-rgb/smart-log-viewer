import { expect, it } from 'vitest';
import type { ClockSegment } from '../src/domain';
import { addClockSample, clockOffset } from '../src/io/clock';
import { phaseSegments, readAppLog } from '../src/io/events';
import { readCpuFiles } from '../src/io/cpu';

const sec = 1_000_000_000n;
const clockSegments: ClockSegment[] = [];
// Return to the same wall-clock interval, then jump into the next year.
const times = ['2025-12-14T05:00:00', '2025-12-14T05:00:00', '2026-12-14T14:00:00'];
const epochs = times.map(t => BigInt(Date.parse(t + 'Z')) * 1_000_000n);
epochs.forEach((wall, i) => {
  const boot = BigInt(100 + i * 10) * sec;
  addClockSample(clockSegments, boot, wall);
  addClockSample(clockSegments, boot + 9n * sec, wall + 9n * sec);
});
const rec = { startNs: 100n * sec, endNs: 129n * sec, clockSegments };

it('aligns repeated app timestamps by file order and retains explicit measurement time', async () => {
  const log = [
    '[2025-12-14 13:00:01.000] HandleTimeStamp now: 101',
    '[2025-12-14 13:00:02.000] SetSlamCommandData mapping_task:START, map_id:3------',
    '[2025-12-14 13:00:09.000] ordinary line',
    '[2025-12-14 13:00:02.000] SetSlamCommandData mapping_task:END, map_id:3------',
    '[2026-12-14 22:00:01.000] Relocalization initial pose: relocalization_timestamp=120.975',
  ].join('\n');
  const app = await readAppLog(new File([log], 'app.log'), rec);
  expect(app.events.map(e => e.timeNs)).toEqual([102n * sec, 112n * sec, 120_975000000n]);
  expect(app.zoneNs).toBe(-28800n * sec);
  expect(clockOffset(clockSegments, 120n * sec)).toBe(120n * sec - epochs[2]);
});

it('aligns CPU samples independently of text timezones and excludes unrelated wall times', async () => {
  const rows = [epochs[0] + sec, epochs[0] + 8n * sec, epochs[1] + sec, epochs[2] + sec, epochs[2] + 90n * sec];
  const csv = ['epoch_s,process_cpu_pct', ...rows.map(t => String(t / sec) + ',12')].join('\n');
  const cpu = await readCpuFiles([new File([csv], 'cpu.csv')], rec);
  expect(cpu.samples.map(s => s.timeNs)).toEqual([101n, 108n, 111n, 121n].map(t => t * sec));
});

it('rejects an unrelated app log even when startup-relative timestamps coincide', async () => {
  const log = '[2024-12-14 05:00:01.000] HandleTimeStamp now: 101';
  await expect(readAppLog(new File([log], 'app.log'), rec)).rejects.toThrow(/没有重叠/);
});

it('inherits only the latest active map before the 30-second startup window', async () => {
  const log = [
    '[2025-12-14 04:58:30.000] auto location: load map old, attempt=1',
    '[2025-12-14 04:59:00.000] auto location: load map active, attempt=1',
    '[2025-12-14 05:00:01.000] ordinary line',
  ].join('\n');
  const app = await readAppLog(new File([log], 'app.log'), rec);
  expect(app.events.map(e => e.mapId)).toEqual(['active']);
  expect(phaseSegments(rec, app.events)[0]).toMatchObject({ mode: 'localization', mapId: 'active', startNs: rec.startNs });
});

it.each([
  'Application Start config_dir=config/',
  'auto location: stopped, localization switch set false',
  'SetSlamCommandData mapping_task:START, map_id:new------',
])('does not inherit an old map after %s', async event => {
  const log = [
    '[2025-12-14 04:58:30.000] auto location: load map old, attempt=1',
    '[2025-12-14 04:59:00.000] ' + event,
    '[2025-12-14 05:00:01.000] ordinary line',
  ].join('\n');
  const app = await readAppLog(new File([log], 'app.log'), rec);
  expect(app.events.some(e => e.mapId === 'old')).toBe(false);
});

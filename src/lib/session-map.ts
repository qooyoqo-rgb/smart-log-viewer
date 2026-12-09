import type { LocalizationRecord, MapPackage, TimelinePhase } from '../domain';

export function mapForPhase(maps: readonly MapPackage[], phase: TimelinePhase | null): MapPackage | null {
  return phase?.mapId ? maps.find(map => map.name === phase.mapId) ?? null : null;
}

export function canShowMap(phase: TimelinePhase | null, current: LocalizationRecord | null, hasMappingTrajectory = false): boolean {
  if (phase?.mode === 'mapping') return hasMappingTrajectory;
  return phase?.mode === 'localization' && !!current?.pose && [0, 1, 3].includes(current.status);
}

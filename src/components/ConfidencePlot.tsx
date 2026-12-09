import { useEffect, useMemo, useState } from 'react';
import type { Recording, Theme } from '../domain';
import { buildConfidencePlot } from '../lib/telemetry-plots';
import { secondsBetween } from '../lib/time';
import { PlotChart } from './Plots';

export function ConfidencePlot({ recording, timeNs, theme, onSeek }: { recording: Recording; timeNs: bigint; theme: Theme; onSeek: (seconds: number) => void }) {
  const plot = useMemo(() => buildConfidencePlot(recording), [recording]);
  const duration = secondsBetween(recording.endNs, recording.startNs);
  const currentSeconds = secondsBetween(timeNs, recording.startNs);
  const [window, setWindow] = useState<[number, number]>([0, duration || .001]);
  const [follow, setFollow] = useState(false);
  useEffect(() => {
    if (!follow || (currentSeconds >= window[0] && currentSeconds <= window[1])) return;
    const span = Math.min(duration, window[1] - window[0]);
    const start = Math.max(0, Math.min(duration - span, currentSeconds - span / 2));
    setWindow([start, start + span]);
  }, [currentSeconds, duration, follow, window]);
  if (!plot) return null;
  return <div className="confidence-plot plot-grid" data-plot-theme={theme}><PlotChart compact plot={plot} duration={duration} currentSeconds={currentSeconds}
    window={window} onWindowChange={setWindow} follow={follow} onFollowChange={setFollow} onSeek={onSeek} theme={theme} /></div>;
}

import type { ChainBlock } from '../../../services/adminApi';

export interface BlockCadenceBar {
  height: number;
  seconds: number;
  pct: number;
  latest: boolean;
}

export interface BlockCadenceSummary {
  status: 'producing' | 'stalled' | 'unknown';
  latest: number | null;
  average: number | null;
  median: number | null;
  max: number | null;
  threshold: number | null;
  latestAge: number | null;
  latestHeight: number | null;
  latestTime: string | null;
  bars: BlockCadenceBar[];
  intervalByHeight: Record<number, number>;
}

function round(value: number, places = 2): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

export function formatInterval(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—';
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}m ${secs}s`;
}

/**
 * Derives block cadence from the recent-blocks list. Blocks arrive newest
 * first; gaps between heights are normalised to a per-block interval so a
 * missed REST read does not masquerade as one very slow block. Missing or
 * unusable timestamps produce nulls ('—'), never zero.
 */
export function summarizeBlockCadence(blocks: ChainBlock[], nowMs = Date.now()): BlockCadenceSummary {
  const timed = blocks
    .filter((b) => typeof b.time === 'string' && Number.isFinite(new Date(b.time).getTime()))
    .slice()
    .sort((a, b) => b.height - a.height);

  const intervalByHeight: Record<number, number> = {};
  const perBlock: { height: number; seconds: number }[] = [];

  for (let i = 0; i < timed.length - 1; i += 1) {
    const newer = timed[i];
    const older = timed[i + 1];
    const heightGap = Math.max(1, newer.height - older.height);
    const deltaMs = new Date(newer.time).getTime() - new Date(older.time).getTime();
    const seconds = round(Math.max(0, deltaMs / 1000) / heightGap);
    intervalByHeight[newer.height] = seconds;
    perBlock.push({ height: newer.height, seconds });
  }

  const intervals = perBlock.map((p) => p.seconds);
  const latest = intervals.length ? intervals[0] : null;
  const average = intervals.length ? round(intervals.reduce((a, b) => a + b, 0) / intervals.length) : null;
  const sorted = [...intervals].sort((a, b) => a - b);
  const median = sorted.length
    ? round(sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]
      : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)
    : null;
  const max = sorted.length ? sorted[sorted.length - 1] : null;

  const latestHeight = timed.length ? timed[0].height : null;
  const latestTime = timed.length ? timed[0].time : null;
  const latestAge = timed.length
    ? round(Math.max(0, (nowMs - new Date(timed[0].time).getTime()) / 1000), 1)
    : null;

  const threshold = median != null ? Math.max(median * 3, 30) : null;
  const status: BlockCadenceSummary['status'] = latestAge == null || threshold == null
    ? 'unknown'
    : latestAge > threshold ? 'stalled' : 'producing';

  const newestHeight = perBlock.length ? perBlock[0].height : null;
  const bars: BlockCadenceBar[] = perBlock
    .slice()
    .reverse()
    .map((p) => ({
      height: p.height,
      seconds: p.seconds,
      pct: max != null && max > 0 ? Math.max(6, Math.round((p.seconds / max) * 100)) : 100,
      latest: p.height === newestHeight,
    }));

  return {
    status,
    latest,
    average,
    median,
    max,
    threshold: threshold == null ? null : round(threshold),
    latestAge,
    latestHeight,
    latestTime,
    bars,
    intervalByHeight,
  };
}

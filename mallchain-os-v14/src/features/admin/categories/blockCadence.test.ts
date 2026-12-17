import { describe, expect, test } from 'vitest';
import type { ChainBlock } from '../../../services/adminApi';
import { formatInterval, summarizeBlockCadence } from './blockCadence';

function block(height: number, secondsAgo: number, nowMs: number, txCount = 0): ChainBlock {
  return {
    height,
    hash: `HASH${height}`,
    proposer: 'mallvalcons1example',
    time: new Date(nowMs - secondsAgo * 1000).toISOString(),
    txCount,
  };
}

const NOW = Date.parse('2026-12-15T15:00:00Z');

describe('summarizeBlockCadence', () => {
  test('computes intervals oldest-to-newest and marks the chain producing', () => {
    // Newest block is height 104, 2s old; blocks are 5s apart.
    const blocks = [block(104, 2, NOW), block(103, 7, NOW), block(102, 12, NOW), block(101, 17, NOW)];
    const cadence = summarizeBlockCadence(blocks, NOW);

    expect(cadence.status).toBe('producing');
    expect(cadence.latest).toBe(5);
    expect(cadence.average).toBe(5);
    expect(cadence.median).toBe(5);
    expect(cadence.max).toBe(5);
    expect(cadence.threshold).toBe(30);
    expect(cadence.latestAge).toBe(2);
    expect(cadence.latestHeight).toBe(104);
    expect(cadence.intervalByHeight).toEqual({ 104: 5, 103: 5, 102: 5 });
    expect(cadence.bars.map((b) => b.height)).toEqual([102, 103, 104]);
    expect(cadence.bars[2].latest).toBe(true);
    expect(cadence.bars[2].pct).toBe(100);
  });

  test('flags a stall when the latest block is older than 3x median (min 30s)', () => {
    const blocks = [block(104, 45, NOW), block(103, 50, NOW), block(102, 55, NOW)];
    const cadence = summarizeBlockCadence(blocks, NOW);

    expect(cadence.status).toBe('stalled');
    expect(cadence.latestAge).toBe(45);
    expect(cadence.threshold).toBe(30);
  });

  test('normalises gaps between sampled heights to a per-block interval', () => {
    // Height 10 is 20s after height 8 => 10s per block, not a 20s single block.
    const blocks = [block(10, 5, NOW), block(8, 25, NOW)];
    const cadence = summarizeBlockCadence(blocks, NOW);

    expect(cadence.latest).toBe(10);
    expect(cadence.intervalByHeight).toEqual({ 10: 10 });
  });

  test('reports unknown cadence with nulls instead of zeros when timestamps are missing', () => {
    const bad = [
      { height: 10, hash: 'A', proposer: 'x', time: '', txCount: 0 },
      { height: 9, hash: 'B', proposer: 'x', time: 'not-a-date', txCount: 0 },
    ];
    const cadence = summarizeBlockCadence(bad, NOW);

    expect(cadence.status).toBe('unknown');
    expect(cadence.latest).toBeNull();
    expect(cadence.average).toBeNull();
    expect(cadence.median).toBeNull();
    expect(cadence.threshold).toBeNull();
    expect(cadence.latestAge).toBeNull();
    expect(cadence.bars).toEqual([]);
    expect(formatInterval(cadence.latest)).toBe('—');
  });

  test('formats seconds and minutes', () => {
    expect(formatInterval(5)).toBe('5.0s');
    expect(formatInterval(75.4)).toBe('1m 15s');
    expect(formatInterval(null)).toBe('—');
  });
});

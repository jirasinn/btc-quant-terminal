import { CandleBar, computeDonchianChannel, computeEMA, computeWilderATR } from './indicators';

/**
 * Reference-value tests (reviews#76). Every expected number below was computed by hand from this
 * six-bar fixture; the fixture has a gap up (bar 2) and a gap down (bar 4) so the true range differs
 * from high - low, and the EMA / Wilder smoothing factors are distinguishable at period 3.
 *
 *   i  open high low close   TR = max(H-L, |H-prevC|, |L-prevC|)
 *   0   10   12   9   11     -
 *   1   11   13  10   12     max(3, 2, 1) = 3
 *   2   15   16  14   15     max(2, 4, 2) = 4   (gap up over prevC 12)
 *   3   15   17  13   14     max(4, 2, 2) = 4
 *   4   10   11   9   10     max(2, 3, 5) = 5   (gap down under prevC 14)
 *   5   10   13  10   12     max(3, 3, 0) = 3
 */
const T0 = 1_767_225_600; // 2026-01-01T00:00:00Z
const rows: Array<[number, number, number, number]> = [
  [10, 12, 9, 11],
  [11, 13, 10, 12],
  [15, 16, 14, 15],
  [15, 17, 13, 14],
  [10, 11, 9, 10],
  [10, 13, 10, 12],
];
const bars: CandleBar[] = rows.map(([open, high, low, close], i) => ({
  time: T0 + i * 3600,
  open,
  high,
  low,
  close,
  volume: 1,
}));

describe('indicator reference values (hand-computed)', () => {
  it('EMA(3) seeds with the SMA of the first 3 closes, then k = 2/(n+1) = 0.5', () => {
    // seed (11+12+15)/3 = 38/3; then (14+38/3)/2 = 80/6; (10+80/6)/2 = 70/6; (12+70/6)/2 = 71/6
    expect(computeEMA(bars, 3)).toEqual([
      { time: bars[2].time, value: 12.67 },
      { time: bars[3].time, value: 13.33 },
      { time: bars[4].time, value: 11.67 },
      { time: bars[5].time, value: 11.83 },
    ]);
  });

  it('Wilder ATR(3) uses gap-aware true range and alpha = 1/n', () => {
    // seed (3+4+4)/3 = 11/3; then (11/3*2 + 5)/3 = 37/9; (37/9*2 + 3)/3 = 101/27
    expect(computeWilderATR(bars, 3)).toEqual([
      { time: bars[3].time, value: 3.67 },
      { time: bars[4].time, value: 4.11 },
      { time: bars[5].time, value: 3.74 },
    ]);
  });

  it('Donchian(3) at bar i covers bars i-3..i-1 only (no lookahead)', () => {
    // i=3: bars 0..2 -> H 16 / L 9; i=4: bars 1..3 -> 17 / 10; i=5: bars 2..4 -> 17 / 9
    const ch = computeDonchianChannel(bars, 3);
    expect(ch.upper.map((p) => p.value)).toEqual([16, 17, 17]);
    expect(ch.lower.map((p) => p.value)).toEqual([9, 10, 9]);
    expect(ch.upper.map((p) => p.time)).toEqual([bars[3].time, bars[4].time, bars[5].time]);
  });

  it('returns empty series when there is not enough history', () => {
    expect(computeEMA(bars.slice(0, 2), 3)).toEqual([]);
    expect(computeWilderATR(bars.slice(0, 3), 3)).toEqual([]);
    expect(computeDonchianChannel(bars.slice(0, 3), 3)).toEqual({ upper: [], lower: [] });
  });
});

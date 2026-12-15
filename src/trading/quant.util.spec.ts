import { CandleBar } from '../market/indicators';
import { computeD1MacroRegime, computeQuantStats, computeTurtleH4Snapshot, D1MacroState } from './quant.util';

/** Reference-value tests for the strategy math and stats (reviews#76). All expectations are hand-computed. */

const H4 = 4 * 3600;
const D1 = 86_400;
const T0 = 1_767_225_600; // 2026-01-01T00:00:00Z
const NO_MACRO: D1MacroState = { regime: 'INSUFFICIENT_DATA', lastClosedClose: null, ema50: null, aboveEma50: null };

/** Flat bar: open = close = c, high = c + 10, low = c - 10 (true range 20). */
function flat(i: number, c: number, step = H4): CandleBar {
  return { time: T0 + i * step, open: c, high: c + 10, low: c - 10, close: c, volume: 1 };
}

describe('computeQuantStats reference vector', () => {
  // R sequence: +2, -1, -1, 0, -1, +3, -1, +1
  // equity: 2, 1, 0, 0, -1, 2, 1, 2 -> peak 2, trough -1 -> maxDD 3
  // wins 3 (gross 6), losses 4 (gross 4), one scratch trade
  // sorted desc 3,2,1,0,-1 | -1,-1,-1 -> total without top-5 = -3
  // streaks: W, L, L(-2), scratch extends (-3), L(-4), W, L, W -> max loss streak 4, current +1
  // (a 0R trade is a streak loss, R <= 0, as FORWARD_TEST.md defines it; it is not in losses)
  const r = [2, -1, -1, 0, -1, 3, -1, 1];

  it('computes every summary field', () => {
    expect(computeQuantStats(r, [0.1, 0.2, 0.3])).toEqual({
      totalTrades: 8,
      wins: 3,
      losses: 4,
      winRatePct: 37.5,
      totalR: 2,
      expectancyR: 0.25,
      profitFactor: 1.5,
      avgWinR: 2,
      avgLossR: 1,
      maxDrawdownR: 3,
      currentStreak: 1,
      maxWinStreak: 1,
      maxLossStreak: 4,
      avgCostR: 0.2,
      mtmMaxDrawdownR: 3,
      totalRWithoutTop5: -3,
    });
  });

  it('a 0R scratch trade counts as a streak loss (R <= 0, FORWARD_TEST.md) but not in losses', () => {
    expect(computeQuantStats([-1, -1, 0, -1]).maxLossStreak).toBe(4);
    expect(computeQuantStats([-1, -1, 0, -1]).currentStreak).toBe(-4);
    expect(computeQuantStats([-1, -1, 0, -1]).losses).toBe(3);
    expect(computeQuantStats([1, 0]).currentStreak).toBe(-1);
    expect(computeQuantStats([1, 0]).maxWinStreak).toBe(1);
  });

  it('profit factor is null without losses; empty input is all zeros', () => {
    expect(computeQuantStats([1, 2]).profitFactor).toBeNull();
    expect(computeQuantStats([])).toMatchObject({ totalTrades: 0, totalR: 0, profitFactor: null, maxDrawdownR: 0 });
  });
});

describe('computeTurtleH4Snapshot closed-bar handling', () => {
  // Bars 0..22 flat at 1000 (high 1010); bar 23 breaks out (close 1100 > prior 20-bar high 1010)
  const bars: CandleBar[] = [...Array.from({ length: 23 }, (_, i) => flat(i, 1000))];
  bars.push({ time: T0 + 23 * H4, open: 1000, high: 1110, low: 1000, close: 1100, volume: 1 });

  it('drops the still-forming bar: a mid-bar breakout gives no signal (no repaint)', () => {
    const nowMs = (bars[23].time + H4 / 2) * 1000;
    const snap = computeTurtleH4Snapshot(bars, NO_MACRO, false, nowMs);
    expect(snap.closedBarTime).toBe(bars[22].time);
    expect(snap.signal).toBeNull();
  });

  it('a bar whose end time equals now counts as closed', () => {
    const nowMs = (bars[23].time + H4) * 1000;
    const snap = computeTurtleH4Snapshot(bars, NO_MACRO, false, nowMs);
    expect(snap.closedBarTime).toBe(bars[23].time);
    expect(snap.signal).toBe('LONG');
    expect(snap.donchianHigh20).toBe(1010);
  });

  it('entry channel excludes the latest closed bar, the 10-bar exit channel includes it', () => {
    // Bars 0..28 flat at 1000; bar 29 (latest closed) dips to 950 and closes 960
    const b: CandleBar[] = Array.from({ length: 29 }, (_, i) => flat(i, 1000));
    b.push({ time: T0 + 29 * H4, open: 1000, high: 1005, low: 950, close: 960, volume: 1 });
    const nowMs = (b[29].time + H4) * 1000;
    const snap = computeTurtleH4Snapshot(b, NO_MACRO, false, nowMs);
    expect(snap.donchianLow20).toBe(990); // bars 9..28 only
    expect(snap.donchianHigh20).toBe(1010);
    expect(snap.donchianLow10).toBe(950); // bars 20..29, includes the latest bar
    expect(snap.donchianHigh10).toBe(1010);
    // TR is 20 on every flat bar; bar 29: max(55, |1005-1000|, |950-1000|) = 55 -> (20*13 + 55)/14 = 22.5
    expect(snap.atr14).toBe(22.5);
    expect(snap.signal).toBe('SHORT'); // 960 < 990

    const spot = computeTurtleH4Snapshot(b, NO_MACRO, false, nowMs, H4, false);
    expect(spot.signal).toBeNull();
    expect(spot.blockedByMacro).toBe(false);
  });
});

describe('computeD1MacroRegime', () => {
  // 50 daily closes at 100, then one at 151: EMA50 = 151*2/51 + 100*49/51 = 102 exactly
  const d1: CandleBar[] = Array.from({ length: 50 }, (_, i) => flat(i, 100, D1));
  d1.push({ time: T0 + 50 * D1, open: 100, high: 152, low: 100, close: 151, volume: 1 });
  // A still-forming day that would flip the regime if it were (wrongly) used
  d1.push({ time: T0 + 51 * D1, open: 151, high: 151, low: 10, close: 10, volume: 1 });
  const nowMs = (T0 + 51 * D1 + 3600) * 1000;

  it('uses closed daily bars only and reports the EMA50 value', () => {
    expect(computeD1MacroRegime(d1, nowMs)).toEqual({
      regime: 'BULL',
      lastClosedClose: 151,
      ema50: 102,
      aboveEma50: true,
    });
  });

  it('needs 50 closed daily bars', () => {
    expect(computeD1MacroRegime(d1.slice(0, 49), nowMs).regime).toBe('INSUFFICIENT_DATA');
  });
});

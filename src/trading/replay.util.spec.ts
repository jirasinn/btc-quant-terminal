import { CostModel } from '@prisma/client';
import { CandleBar } from '../market/indicators';
import { ReplayOptions, runBtcHistoricalReplay } from './replay.util';

/**
 * Hand-computed replay fixtures (reviews#76, reviews#65, reviews#40 replay nits).
 *
 * Every fixture starts with 30 flat H4 bars at 50,000 (high 50,100 / low 49,900): the true range is
 * 200 on every bar, so Wilder ATR(14) = 200 exactly and the 2xATR stop distance is 400. Bar 30 is the
 * signal bar, bar 31 the entry bar (fills at its open), and the bars after it decide the exit.
 */
const H4 = 4 * 3600;
const D1 = 86_400;
const T0 = 1_767_225_600; // 2026-01-01T00:00:00Z

type Ohlc = [open: number, high: number, low: number, close: number];

function bars(rows: Ohlc[]): CandleBar[] {
  return rows.map(([open, high, low, close], i) => ({ time: T0 + i * H4, open, high, low, close, volume: 1 }));
}
const FLAT: Ohlc = [50_000, 50_100, 49_900, 50_000];
const flat = (n: number): Ohlc[] => Array.from({ length: n }, () => FLAT);

// LONG setup: bar 30 closes 50,150 > prior 20-bar high 50,100; entry at bar 31 open 50,150, SL 49,750.
// After the entry bar closes, Donchian-10 low (bars 22..31) = 49,900, so live ratchets the stop to 49,900.
const LONG_SETUP: Ohlc[] = [...flat(30), [50_000, 50_200, 50_000, 50_150], [50_150, 50_250, 50_050, 50_150]];
// Bar 32 dips to 49,800: below the ratcheted 49,900 but above the initial 49,750.
const LONG_FIRST_RATCHET_STOP = bars([...LONG_SETUP, [50_000, 50_100, 49_800, 49_950], ...flat(7)]);
// Bar 32 opens at 49,850, already through the 49,900 stop: the fill is the open, not the stop.
const LONG_GAP_STOP = bars([...LONG_SETUP, [49_850, 49_950, 49_800, 49_950], ...flat(7)]);

/** Ten rising bars (low = lowBase + 100j) lift the Donchian-10 low to lowBase, then bar 42 hits it. */
function longTrailing(lowBase: number): CandleBar[] {
  const rally: Ohlc[] = Array.from({ length: 10 }, (_, j) => {
    const low = lowBase + 100 * j;
    return [low, low + 200, low, low + 100];
  });
  return bars([...LONG_SETUP, ...rally, [51_000, 51_100, lowBase - 100, lowBase - 50]]);
}

// SHORT mirror: bar 30 closes 49,850 < prior 20-bar low 49,900; entry 49,850, SL 50,250, ratchet to
// Donchian-10 high 50,100 after the entry bar; bar 32 trades up to 50,200 -> exit 50,100.
const SHORT_STOP = bars([
  ...flat(30),
  [50_000, 50_000, 49_800, 49_850],
  [49_850, 49_950, 49_750, 49_850],
  [50_000, 50_200, 49_900, 50_050],
  ...flat(7),
]);

/** 60 closed daily bars before T0, rising (BULL vs EMA50) or falling (BEAR). */
function d1Trend(direction: 1 | -1): CandleBar[] {
  return Array.from({ length: 60 }, (_, k) => {
    const close = direction === 1 ? 40_000 + 100 * k : 60_000 - 100 * k;
    return { time: T0 - (60 - k) * D1, open: close, high: close + 50, low: close - 50, close, volume: 1 };
  });
}

function opts(costModel: CostModel, extra: Partial<ReplayOptions> = {}): ReplayOptions {
  return {
    days: 365,
    initialVaultThb: 0,
    initialBotThb: 10_000,
    riskPerTradePct: 1,
    skimTriggerPct: 50,
    skimMode: 'COMPOUND',
    maxDrawdownPct: 50,
    costModel,
    macroGuardEnabled: false,
    usdThb: 34,
    ...extra,
  };
}

describe('runBtcHistoricalReplay hand-computed fixtures', () => {
  it('ratchets at the entry bar close like live, so the next bar is stopped at the Donchian-10 level', () => {
    const r = runBtcHistoricalReplay(LONG_FIRST_RATCHET_STOP, [], opts('BINANCE_PERP'));
    expect(r.trades).toHaveLength(1);
    // PERP 0.10%: cost (50,150 + 49,900)/2 * 0.001 = 50.025; R = (49,900 - 50,150 - 50.025)/400 = -0.7500625
    expect(r.trades[0]).toEqual({
      index: 1,
      side: 'LONG',
      openedAt: new Date((T0 + 31 * H4) * 1000).toISOString(),
      closedAt: new Date((T0 + 32 * H4) * 1000).toISOString(),
      entryPrice: 50_150,
      exitPrice: 49_900,
      initialSl: 49_750,
      finalSl: 49_900,
      rMultiple: -0.75,
      netPnlThb: -75.01, // 1% of 10,000 = 100 THB risk
      costR: 0.125,
      closeReason: 'STOP_LOSS', // stop moved, but stayed below entry: not a profit lock
    });
  });

  it('honours a gap-open through the stop (fills at the open)', () => {
    const r = runBtcHistoricalReplay(LONG_GAP_STOP, [], opts('BINANCE_PERP'));
    expect(r.trades).toHaveLength(1);
    // cost (50,150 + 49,850)/2 * 0.001 = 50; R = (-300 - 50)/400 = -0.875
    expect(r.trades[0]).toMatchObject({ exitPrice: 49_850, rMultiple: -0.88, netPnlThb: -87.5 });
  });

  it('labels TRAILING_EXIT only once the stop reached the entry (live trailLocked rule)', () => {
    const locked = runBtcHistoricalReplay(longTrailing(50_400), [], opts('BINANCE_PERP'));
    expect(locked.trades).toHaveLength(1);
    // SL path 49,900 -> 50,000 -> 50,050 -> 50,400 (>= entry 50,150); exit at 50,400
    // R = (250 - (50,150 + 50,400)/2 * 0.001)/400 = 0.4993125
    expect(locked.trades[0]).toMatchObject({
      exitPrice: 50_400,
      finalSl: 50_400,
      rMultiple: 0.5,
      closeReason: 'TRAILING_EXIT',
    });
    // MTM: best float at bar 41 high 51,500 = (1,350 - 50.825)/400 = 3.2479375; realized 0.4993125
    expect(locked.botQuant.mtmMaxDrawdownR).toBe(2.75);
    expect(locked.botQuant.maxDrawdownR).toBe(0);

    // Boundary: stop exactly at entry still counts as locked (live uses >=)
    const boundary = runBtcHistoricalReplay(longTrailing(50_150), [], opts('BINANCE_PERP'));
    expect(boundary.trades[0]).toMatchObject({ exitPrice: 50_150, rMultiple: -0.13, closeReason: 'TRAILING_EXIT' });
  });

  it('SPOT never opens SHORT (precondition: PERP does on the same bars)', () => {
    const perp = runBtcHistoricalReplay(SHORT_STOP, [], opts('BINANCE_PERP'));
    expect(perp.trades).toHaveLength(1);
    // R = (49,850 - 50,100 - (49,850 + 50,100)/2 * 0.001)/400 = -0.7499375
    expect(perp.trades[0]).toMatchObject({ side: 'SHORT', entryPrice: 49_850, exitPrice: 50_100, rMultiple: -0.75 });

    const spot = runBtcHistoricalReplay(SHORT_STOP, [], opts('BINANCE_SPOT'));
    expect(spot.trades).toHaveLength(0);
  });

  it('SPOT caps risk at the 1x-notional loss (bot x stop distance / entry)', () => {
    const spot = runBtcHistoricalReplay(LONG_FIRST_RATCHET_STOP, [], opts('BINANCE_SPOT'));
    expect(spot.trades).toHaveLength(1);
    // R = (-250 - (50,150 + 49,900)/2 * 0.002)/400 = -0.875125
    // risk = min(1% x 10,000 = 100, 10,000 x 400 / 50,150 = 79.7607...) -> PnL = -69.80 (uncapped would be -87.51)
    expect(spot.trades[0]).toMatchObject({ rMultiple: -0.88, costR: 0.25, netPnlThb: -69.8 });
  });

  it('D1 macro blocks LONG in a BEAR regime (precondition: allowed in BULL)', () => {
    const bull = runBtcHistoricalReplay(LONG_FIRST_RATCHET_STOP, d1Trend(1), opts('BINANCE_PERP', { macroGuardEnabled: true }));
    expect(bull.trades).toHaveLength(1);
    const bear = runBtcHistoricalReplay(LONG_FIRST_RATCHET_STOP, d1Trend(-1), opts('BINANCE_PERP', { macroGuardEnabled: true }));
    expect(bear.trades).toHaveLength(0);
  });
});

describe('runBtcHistoricalReplay slippage parameters (reviews#65)', () => {
  it('defaults to 0 bps and then equals an explicit 0/0 run exactly', () => {
    const implicit = runBtcHistoricalReplay(longTrailing(50_400), [], opts('BINANCE_SPOT'));
    const explicit = runBtcHistoricalReplay(
      longTrailing(50_400),
      [],
      opts('BINANCE_SPOT', { entrySlippageBps: 0, stopSlippageBps: 0 }),
    );
    expect(implicit).toEqual(explicit);
    expect(implicit.fillModel.slippageBps).toEqual({ entry: 0, stop: 0 });
    expect(implicit.fillModel.cost).toContain('zero slippage');
  });

  it('moves entry and stop fills against the trade and anchors the stop to the slipped entry', () => {
    const r = runBtcHistoricalReplay(
      LONG_FIRST_RATCHET_STOP,
      [],
      opts('BINANCE_PERP', { entrySlippageBps: 10, stopSlippageBps: 20 }),
    );
    expect(r.trades).toHaveLength(1);
    // entry 50,150 x 1.001 = 50,200.15 -> SL 49,800.15, ratcheted to 49,900; exit 49,900 x 0.998 = 49,800.20
    // cost (50,200.15 + 49,800.20)/2 * 0.001 = 50.000175; R = (-399.95 - 50.000175)/400 = -1.1248754375
    const t = r.trades[0];
    expect(t.entryPrice).toBeCloseTo(50_200.15, 2);
    expect(t.initialSl).toBeCloseTo(49_800.15, 2);
    expect(t.finalSl).toBe(49_900);
    expect(t.exitPrice).toBeCloseTo(49_800.2, 2);
    expect(t.rMultiple).toBe(-1.12);
    expect(t.netPnlThb).toBe(-112.49);
    expect(r.fillModel.slippageBps).toEqual({ entry: 10, stop: 20 });
    expect(r.fillModel.cost).toContain('10 bps entry / 20 bps stop');
  });

  it('rejects negative or non-finite slippage', () => {
    expect(() => runBtcHistoricalReplay(LONG_GAP_STOP, [], opts('BINANCE_PERP', { stopSlippageBps: -1 }))).toThrow(RangeError);
    expect(() => runBtcHistoricalReplay(LONG_GAP_STOP, [], opts('BINANCE_PERP', { entrySlippageBps: NaN }))).toThrow(RangeError);
  });
});

import { CostModel, Side } from '@prisma/client';
import { CandleBar } from '../market/indicators';
import {
  computeD1MacroRegime,
  computeRatchetedTrailingStop,
  computeTurtleH4Snapshot,
  COST_MODEL_ROUND_TRIP_RATE,
  TURTLE_SL_ATR_MULT,
} from './quant.util';
import { runBtcHistoricalReplay } from './replay.util';

/**
 * Replay <-> live parity (reviews#76). The oracle below walks the bars one close at a time the way
 * BotService/TradingService do it live, using only the live pure functions:
 *  - at each H4 close: computeD1MacroRegime + computeTurtleH4Snapshot on the same windows the bot
 *    fetches (80 H4 klines and 250 D1 klines, forming bar included and dropped by the closed-bar filter);
 *  - first ratchet every open position with computeRatchetedTrailingStop (2-dp, like the DB), then
 *    evaluate a new entry, which fills at the next bar's open with SL = entry -/+ round2(2 x ATR14);
 *  - intrabar, the stop fills at the stop price, or at the open when the bar gaps through it.
 * It re-implements only the bar walk. The indicator math (computeWilderATR / computeEMA inside the
 * snapshot and macro helpers) and the COST / TURTLE constants are shared with replay.util.ts, so this
 * catches drift in replay's walk (entry timing, ratchet order, gap fills, close labels, final stop) but
 * not a bug inside those shared functions; the reference-value specs (indicators.spec, quant.util.spec)
 * pin those.
 */
const H4 = 4 * 3600;
const D1 = 86_400;
const T0 = 1_767_225_600; // 2026-01-01T00:00:00Z
const DAYS = 230; // D1 history stays under the bot's 250-kline window, so both engines see the same EMA

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 4_294_967_296;
  };
}

/** Trending random walk with occasional gaps, integer prices. */
function syntheticH4(seed: number): CandleBar[] {
  const rnd = lcg(seed);
  const out: CandleBar[] = [];
  let close = 60_000;
  let drift = 0.002;
  for (let k = 0; k < DAYS * 6; k++) {
    if (k % 150 === 0) drift = rnd() < 0.5 ? 0.002 : -0.002;
    const open = rnd() < 0.04 ? Math.round(close * (1 + (rnd() - 0.5) * 0.012)) : close;
    const next = Math.round(open * (1 + drift + (rnd() - 0.5) * 0.024));
    const high = Math.max(open, next) + Math.round(rnd() * 0.006 * open);
    const low = Math.min(open, next) - Math.round(rnd() * 0.006 * open);
    out.push({ time: T0 + k * H4, open, high, low, close: next, volume: 1 });
    close = next;
  }
  return out;
}

function aggregateD1(h4: CandleBar[]): CandleBar[] {
  const out: CandleBar[] = [];
  for (let d = 0; d * 6 < h4.length; d++) {
    const day = h4.slice(d * 6, d * 6 + 6);
    out.push({
      time: T0 + d * D1,
      open: day[0].open,
      high: Math.max(...day.map((b) => b.high)),
      low: Math.min(...day.map((b) => b.low)),
      close: day[day.length - 1].close,
      volume: 1,
    });
  }
  return out;
}

interface OracleTrade {
  side: Side;
  openedAt: number;
  closedAt: number;
  closeReason: 'STOP_LOSS' | 'TRAILING_EXIT';
  finalSl: number;
  r: number;
}

function liveStepOracle(h4: CandleBar[], d1: CandleBar[], startIdx: number, costModel: CostModel): OracleTrade[] {
  const allowShort = costModel !== 'BINANCE_SPOT';
  const rate = COST_MODEL_ROUND_TRIP_RATE[costModel];
  const trades: OracleTrade[] = [];
  let pos: { side: Side; entry: number; sl: number; slDist: number; openedAt: number; trailLocked: boolean } | null =
    null;
  let pending: { side: Side; slDist: number } | null = null;

  for (let k = startIdx - 1; k < h4.length; k++) {
    const bar = h4[k];
    if (pending) {
      const entry = bar.open;
      const sl = pending.side === 'LONG' ? entry - pending.slDist : entry + pending.slDist;
      pos = {
        side: pending.side,
        entry,
        sl: Number(sl.toFixed(2)),
        slDist: pending.slDist,
        openedAt: bar.time,
        trailLocked: false,
      };
      pending = null;
    }
    if (pos) {
      let exit: number | null = null;
      if (pos.side === 'LONG') {
        if (bar.open <= pos.sl) exit = bar.open;
        else if (bar.low <= pos.sl) exit = pos.sl;
      } else if (bar.open >= pos.sl) exit = bar.open;
      else if (bar.high >= pos.sl) exit = pos.sl;
      if (exit !== null) {
        const gross = pos.side === 'LONG' ? exit - pos.entry : pos.entry - exit;
        const cost = ((pos.entry + exit) / 2) * rate;
        // live closePosition: STOP_LOSS is relabelled TRAILING_EXIT once the ratchet locked profit
        trades.push({
          side: pos.side,
          openedAt: pos.openedAt,
          closedAt: bar.time,
          r: (gross - cost) / pos.slDist,
          closeReason: pos.trailLocked ? 'TRAILING_EXIT' : 'STOP_LOSS',
          finalSl: pos.sl,
        });
        pos = null;
      }
    }

    // Bar k closes: the bot refreshes 80 H4 / 250 D1 klines (forming bar included) and evaluates
    const nowSec = bar.time + H4;
    const tfWindow = h4.slice(Math.max(0, k - 78), k + 2);
    const d1Window = d1.filter((b) => b.time <= nowSec).slice(-250);
    const macro = computeD1MacroRegime(d1Window, nowSec * 1000);
    const snap = computeTurtleH4Snapshot(tfWindow, macro, true, nowSec * 1000, H4, allowShort);

    if (pos && snap.donchianHigh10 !== null && snap.donchianLow10 !== null) {
      const next = computeRatchetedTrailingStop(
        pos.side,
        pos.sl.toFixed(2),
        pos.entry.toFixed(2),
        snap.donchianHigh10,
        snap.donchianLow10,
      );
      pos.sl = Number(next.newStopLoss.toFixed(2));
      pos.trailLocked = pos.trailLocked || next.lockedInProfit; // same update as the live tick ratchet
    }
    if (!pos && snap.signal && snap.atr14 && k + 1 < h4.length) {
      pending = { side: snap.signal, slDist: Number((TURTLE_SL_ATR_MULT * snap.atr14).toFixed(2)) };
    }
  }
  return trades;
}

describe.each([
  ['BINANCE_PERP', 20261214],
  ['BINANCE_SPOT', 20261214],
  ['BINANCE_PERP', 7],
] as Array<[CostModel, number]>)('replay vs live-step oracle (%s, seed %d)', (costModel, seed) => {
  const h4 = syntheticH4(seed);
  const d1 = aggregateD1(h4);
  const replay = runBtcHistoricalReplay(h4, d1, {
    days: DAYS - 60, // start after 60 D1 bars of EMA50 warm-up in both engines
    initialVaultThb: 0,
    initialBotThb: 100_000,
    riskPerTradePct: 1,
    skimTriggerPct: 50,
    skimMode: 'COMPOUND',
    maxDrawdownPct: 100,
    costModel,
    macroGuardEnabled: true,
    usdThb: 34,
  });
  const startIdx = h4.findIndex((b) => new Date(b.time * 1000).toISOString() === replay.periodStart);
  const oracle = liveStepOracle(h4, d1, startIdx, costModel);

  it('takes the same trades (side, entry bar, exit bar)', () => {
    expect(oracle.length).toBeGreaterThanOrEqual(5); // precondition: the fixture actually trades
    if (costModel === 'BINANCE_PERP') expect(oracle.some((t) => t.side === 'SHORT')).toBe(true);
    const toIso = (s: number) => new Date(s * 1000).toISOString();
    expect(replay.trades.map((t) => [t.side, t.openedAt, t.closedAt])).toEqual(
      oracle.map((t) => [t.side, toIso(t.openedAt), toIso(t.closedAt)]),
    );
  });

  it('agrees on R per trade within 0.02R (ATR seeding window and 2-dp rounding differ)', () => {
    oracle.forEach((t, i) => {
      expect(Math.abs(replay.trades[i].rMultiple - t.r)).toBeLessThan(0.02);
    });
  });

  it('has no systematic R bias: signed mean dR within 0.003R (a hidden ~1 bps stop slip shows here)', () => {
    const meanDr = oracle.reduce((a, t, i) => a + (replay.trades[i].rMultiple - t.r), 0) / oracle.length;
    expect(Math.abs(meanDr)).toBeLessThan(0.003);
  });

  it('agrees on the close label and the final stop of every trade', () => {
    expect(replay.trades.map((t) => t.closeReason)).toEqual(oracle.map((t) => t.closeReason));
    oracle.forEach((t, i) => {
      // ratcheted stops are Donchian values (identical); an unratcheted stop differs only by the ATR seed
      expect(Math.abs(replay.trades[i].finalSl - t.finalSl) / t.finalSl).toBeLessThan(0.002);
    });
  });
});

import { CloseReason, CostModel, Side, SkimMode } from '@prisma/client';
import Decimal from 'decimal.js';
import { CandleBar, computeEMA, computeWilderATR } from '../market/indicators';
import {
  computeQuantStats,
  COST_MODEL_ROUND_TRIP_RATE,
  D1_MACRO_EMA_PERIOD,
  evaluateProfitSkim,
  QuantStatsSummary,
  TURTLE_ENTRY_LOOKBACK,
  TURTLE_EXIT_LOOKBACK,
  TURTLE_SL_ATR_MULT,
} from './quant.util';

export interface ReplayOptions {
  timeframe?: '1h' | '4h';
  days: number;
  initialVaultThb: number;
  initialBotThb: number;
  riskPerTradePct: number;
  skimTriggerPct: number;
  skimMode: SkimMode;
  maxDrawdownPct: number;
  costModel: CostModel;
  macroGuardEnabled: boolean;
  usdThb: number;
  /**
   * Adverse entry slippage in basis points of the bar open (default 0). LONG buys at
   * open x (1 + bps/10,000), SHORT sells at open x (1 - bps/10,000); the initial stop is anchored to
   * that fill, as live anchors it to the actual fill. reviews#65
   */
  entrySlippageBps?: number;
  /**
   * Adverse exit slippage in basis points of the trigger price (default 0). Every replay exit is a
   * stop exit (initial SL, trailing SL, or a gap through the stop), so it applies to all of them.
   * reviews#65
   */
  stopSlippageBps?: number;
}

/** Default 0 bps keeps replay output identical to the commission-only model; negative values are rejected. */
function resolveSlippageBps(value: number | undefined, name: string): number {
  if (value === undefined) return 0;
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite number >= 0 (got ${value})`);
  }
  return value;
}

export interface ReplayTrade {
  index: number;
  side: Side;
  openedAt: string;
  closedAt: string;
  entryPrice: number;
  exitPrice: number;
  initialSl: number;
  finalSl: number;
  rMultiple: number;
  netPnlThb: number;
  costR: number;
  closeReason: CloseReason;
}

export interface ReplayEquityPoint {
  time: number;
  vaultThb: number;
  botThb: number;
  totalThb: number;
}

export interface ShadowMonteCarloSummary {
  samples: number;
  seed: number;
  botTotalR: number;
  randomMedianR: number;
  randomP05R: number;
  randomP95R: number;
  pValue: number;
  verdict: 'SIGNIFICANT' | 'BORDERLINE' | 'NOISE';
}

export interface BtcReplayResult {
  symbol: string;
  timeframe: '1h' | '4h';
  days: number;
  periodStart: string;
  periodEnd: string;
  barsEvaluated: number;
  costModel: CostModel;
  roundTripCostPct: number;
  macroGuardEnabled: boolean;
  buyAndHoldPct: number;
  totalTrades: number;
  botQuant: QuantStatsSummary;
  /** Secondary null: same entry bars, random LONG vs SHORT (tests D1 directional alignment only). */
  shadowMonteCarlo: ShadowMonteCarloSummary;
  /** Primary null (P0-2): preserves D1 macro direction, randomizes non-overlapping entry timing (2,000 runs). */
  regimeTimingNull: ShadowMonteCarloSummary;
  walletSummary: {
    initialTotalThb: number;
    finalVaultThb: number;
    finalBotThb: number;
    finalTotalThb: number;
    netReturnPct: number;
    totalSkimmedToVaultThb: number;
    skimCount: number;
    maxBotDrawdownPct: number;
    circuitBreakerTripped: boolean;
  };
  fillModel: {
    entry: string;
    exit: string;
    cost: string;
    slippageBps: { entry: number; stop: number };
    knownLimitations: string[];
    /** Same list in plain Thai for the owner-facing replay page (keep in sync with knownLimitations). */
    knownLimitationsTh: string[];
  };
  equityCurve: ReplayEquityPoint[];
  trades: ReplayTrade[];
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function donchianHigh(bars: CandleBar[], idx: number, lookback: number): number {
  let hi = -Infinity;
  for (let j = idx - lookback; j < idx; j++) {
    if (bars[j].high > hi) hi = bars[j].high;
  }
  return hi;
}

function donchianLow(bars: CandleBar[], idx: number, lookback: number): number {
  let lo = Infinity;
  for (let j = idx - lookback; j < idx; j++) {
    if (bars[j].low < lo) lo = bars[j].low;
  }
  return lo;
}

/**
 * Pure, strictly causal H4 + D1 BTC Turtle (20/10) Historical Replay engine.
 * - Signal evaluated ONLY on closed H4 bar i-1; fills at H4 bar i open (zero intrabar entry ambiguity).
 * - Trailing stop updates ONLY after bar closes, protecting subsequent bars. Like live, the first
 *   ratchet happens at the close of the entry bar itself (reviews#40, first-ratchet parity).
 * - Includes 10,000-run seeded Direction Randomisation test (same entry bars, coin-flip side).
 * - Costs: commission from COST_MODEL_ROUND_TRIP_RATE plus optional entry/stop slippage (default 0 bps).
 */
export function runBtcHistoricalReplay(
  h4Bars: CandleBar[],
  d1Bars: CandleBar[],
  opts: ReplayOptions,
): BtcReplayResult {
  const tf: '1h' | '4h' = opts.timeframe === '1h' ? '1h' : '4h';
  const tfLabel = tf === '1h' ? '1H' : '4H';
  const costRate = COST_MODEL_ROUND_TRIP_RATE[opts.costModel] ?? 0.001;
  const entrySlipBps = resolveSlippageBps(opts.entrySlippageBps, 'entrySlippageBps');
  const stopSlipBps = resolveSlippageBps(opts.stopSlippageBps, 'stopSlippageBps');
  const entrySlip = entrySlipBps / 10_000;
  const stopSlip = stopSlipBps / 10_000;
  // Both move the fill against the trade. With 0 bps these multiply by exactly 1 (bit-identical output).
  const entryFill = (side: Side, open: number) => (side === 'LONG' ? open * (1 + entrySlip) : open * (1 - entrySlip));
  const exitFill = (side: Side, trigger: number) =>
    side === 'LONG' ? trigger * (1 - stopSlip) : trigger * (1 + stopSlip);
  const costLabel =
    `${(costRate * 100).toFixed(2)}% round-trip commission (${opts.costModel}); ` +
    (entrySlipBps === 0 && stopSlipBps === 0
      ? 'zero slippage'
      : `slippage ${entrySlipBps} bps entry / ${stopSlipBps} bps stop exit`);
  const slippageLimitation =
    entrySlipBps === 0 && stopSlipBps === 0
      ? 'Fills assume zero slippage (entrySlippageBps = stopSlippageBps = 0); costs are exchange commission only'
      : `Fills include ${entrySlipBps} bps adverse entry and ${stopSlipBps} bps adverse stop-exit slippage on top of commission`;
  const emptyResult = (): BtcReplayResult => ({
    symbol: 'BTCUSDT',
    timeframe: tf,
    days: opts.days,
    periodStart: '',
    periodEnd: '',
    barsEvaluated: 0,
    costModel: opts.costModel,
    roundTripCostPct: Number((costRate * 100).toFixed(2)),
    macroGuardEnabled: opts.macroGuardEnabled,
    buyAndHoldPct: 0,
    totalTrades: 0,
    botQuant: computeQuantStats([]),
    shadowMonteCarlo: {
      samples: 10000,
      seed: 20261204,
      botTotalR: 0,
      randomMedianR: 0,
      randomP05R: 0,
      randomP95R: 0,
      pValue: 1,
      verdict: 'NOISE',
    },
    regimeTimingNull: {
      samples: 2000,
      seed: 20261207,
      botTotalR: 0,
      randomMedianR: 0,
      randomP05R: 0,
      randomP95R: 0,
      pValue: 1,
      verdict: 'NOISE',
    },
    walletSummary: {
      initialTotalThb: opts.initialVaultThb + opts.initialBotThb,
      finalVaultThb: opts.initialVaultThb,
      finalBotThb: opts.initialBotThb,
      finalTotalThb: opts.initialVaultThb + opts.initialBotThb,
      netReturnPct: 0,
      totalSkimmedToVaultThb: 0,
      skimCount: 0,
      maxBotDrawdownPct: 0,
      circuitBreakerTripped: false,
    },
    fillModel: {
      entry: 'Closed H4 breakout fills at next H4 bar open (zero intrabar entry ambiguity)',
      exit: '2x Wilder ATR(14) initial SL ratcheted via closed H4 Donchian 10 channel; gap-open honored',
      cost: costLabel,
      slippageBps: { entry: entrySlipBps, stop: stopSlipBps },
      knownLimitations: [
        'Funding rate (8h perp funding) is not modelled',
        slippageLimitation,
        'No partial fills or API latency modelled',
        'Past performance does not guarantee future live results',
      ],
      knownLimitationsTh: [
        'ไม่ได้คิดค่า funding 8 ชม. (Futures)',
        'ไม่ได้จำลองการจับคู่บางส่วนหรือความหน่วงของ API',
        'ผลในอดีตไม่รับประกันผลจริงในอนาคต',
      ],
    },
    equityCurve: [],
    trades: [],
  });

  if (h4Bars.length < 40) return emptyResult();

  const atrPoints = computeWilderATR(h4Bars, 14);
  const atrByTime = new Map<number, number>();
  for (const p of atrPoints) atrByTime.set(p.time, p.value);

  const d1Ema50Points = computeEMA(d1Bars, D1_MACRO_EMA_PERIOD);
  const d1EmaByTime = new Map<number, number>();
  for (const p of d1Ema50Points) d1EmaByTime.set(p.time, p.value);

  // Determine exact evaluation window (last `opts.days` days)
  const lastTime = h4Bars[h4Bars.length - 1].time;
  const targetStart = lastTime - opts.days * 86_400;
  let startIdx = Math.max(TURTLE_ENTRY_LOOKBACK + 2, 22);
  while (startIdx < h4Bars.length - 1 && h4Bars[startIdx].time < targetStart) {
    startIdx++;
  }

  // Pre-map each H4 bar to latest strictly closed D1 bar (d1.time + 86400 <= h4.time)
  const h4ToD1 = new Array<number>(h4Bars.length).fill(-1);
  {
    let dIdx = -1;
    for (let i = 0; i < h4Bars.length; i++) {
      while (dIdx + 1 < d1Bars.length && d1Bars[dIdx + 1].time + 86_400 <= h4Bars[i].time) {
        dIdx++;
      }
      h4ToD1[i] = dIdx;
    }
  }

  let vault = new Decimal(opts.initialVaultThb);
  let bot = new Decimal(opts.initialBotThb);
  let hwm = new Decimal(opts.initialBotThb);
  let peakBot = new Decimal(opts.initialBotThb);
  let maxBotDdPct = 0;
  let totalSkimmed = new Decimal(0);
  let skimCount = 0;
  let cbTripped = false;

  const trades: ReplayTrade[] = [];
  const rawTradeMeta: Array<{ entryIdx: number; side: Side; riskUsd: number; netR: number }> = [];
  const rList: number[] = [];
  const costRList: number[] = [];
  let realizedEqR = 0;
  let peakMtmEqR = 0;
  let mtmMaxDdR = 0;
  const equityCurve: ReplayEquityPoint[] = [
    {
      time: h4Bars[startIdx].time,
      vaultThb: Number(vault.toFixed(2)),
      botThb: Number(bot.toFixed(2)),
      totalThb: Number(vault.plus(bot).toFixed(2)),
    },
  ];

  interface OpenSimPos {
    entryIdx: number;
    openedAt: number;
    side: Side;
    entry: number;
    initialSl: number;
    sl: number;
    riskUsd: number;
    riskThb: Decimal;
    /** Same meaning as live Position.trailLocked: the stop was ratcheted to (or beyond) the entry. */
    trailLocked: boolean;
  }

  let pos: OpenSimPos | null = null;

  /** Donchian 10 ratchet after bar `i` closes, mirroring live ratchetTrailingStops on each closed bar. */
  const ratchetAfterClose = (p: OpenSimPos, i: number) => {
    if (i < TURTLE_EXIT_LOOKBACK) return;
    if (p.side === 'LONG') {
      const dLo = donchianLow(h4Bars, i + 1, TURTLE_EXIT_LOOKBACK);
      if (dLo > p.sl) {
        p.sl = dLo;
        if (p.sl >= p.entry) p.trailLocked = true;
      }
    } else {
      const dHi = donchianHigh(h4Bars, i + 1, TURTLE_EXIT_LOOKBACK);
      if (dHi < p.sl) {
        p.sl = dHi;
        if (p.sl <= p.entry) p.trailLocked = true;
      }
    }
  };

  /** `triggerPrice` is the stop level (or the gap-open through it); stop slippage is applied here. */
  const closeSim = (p: OpenSimPos, bar: CandleBar, triggerPrice: number, reason: CloseReason) => {
    const exitPrice = exitFill(p.side, triggerPrice);
    const rawPnlUsdPerBtc = p.side === 'LONG' ? exitPrice - p.entry : p.entry - exitPrice;
    const costUsdPerBtc = ((p.entry + exitPrice) / 2) * costRate;
    const costR = costUsdPerBtc / p.riskUsd;
    const netR = (rawPnlUsdPerBtc - costUsdPerBtc) / p.riskUsd;
    const netPnlThb = p.riskThb.mul(netR);

    bot = Decimal.max(new Decimal(0), bot.plus(netPnlThb));
    if (bot.gt(peakBot)) peakBot = bot;
    const ddPct = peakBot.gt(0) ? Number(peakBot.minus(bot).div(peakBot).mul(100).toFixed(2)) : 0;
    if (ddPct > maxBotDdPct) maxBotDdPct = ddPct;
    if (ddPct >= opts.maxDrawdownPct) cbTripped = true;

    const skim = evaluateProfitSkim(
      bot,
      hwm,
      new Decimal(opts.skimTriggerPct),
      opts.skimMode,
    );
    if (opts.skimMode === 'COMPOUND') {
      hwm = skim.newHighWaterMarkThb;
    }
    if (skim.triggered) {
      bot = bot.minus(skim.skimToVaultThb);
      vault = vault.plus(skim.skimToVaultThb);
      totalSkimmed = totalSkimmed.plus(skim.skimToVaultThb);
      hwm = skim.newHighWaterMarkThb;
      skimCount++;
      // Adjust peak by the skimmed amount so moving profit to Safe Vault never registers as drawdown
      peakBot = Decimal.max(bot, peakBot.minus(skim.skimToVaultThb));
    }

    realizedEqR += netR;
    if (realizedEqR > peakMtmEqR) peakMtmEqR = realizedEqR;
    if (peakMtmEqR - realizedEqR > mtmMaxDdR) mtmMaxDdR = peakMtmEqR - realizedEqR;

    trades.push({
      index: trades.length + 1,
      side: p.side,
      openedAt: new Date(p.openedAt * 1000).toISOString(),
      closedAt: new Date(bar.time * 1000).toISOString(),
      entryPrice: Number(p.entry.toFixed(2)),
      exitPrice: Number(exitPrice.toFixed(2)),
      initialSl: Number(p.initialSl.toFixed(2)),
      finalSl: Number(p.sl.toFixed(2)),
      rMultiple: Number(netR.toFixed(2)),
      netPnlThb: Number(netPnlThb.toFixed(2)),
      costR: Number(costR.toFixed(3)),
      closeReason: reason,
    });
    rawTradeMeta.push({ entryIdx: p.entryIdx, side: p.side, riskUsd: p.riskUsd, netR });
    rList.push(netR);
    costRList.push(costR);
    equityCurve.push({
      time: bar.time,
      vaultThb: Number(vault.toFixed(2)),
      botThb: Number(bot.toFixed(2)),
      totalThb: Number(vault.plus(bot).toFixed(2)),
    });
  };

  for (let i = startIdx; i < h4Bars.length; i++) {
    const bar = h4Bars[i];

    if (pos) {
      let exitPrice: number | null = null;
      if (pos.side === 'LONG') {
        if (bar.open <= pos.sl) exitPrice = bar.open;
        else if (bar.low <= pos.sl) exitPrice = pos.sl;
      } else {
        if (bar.open >= pos.sl) exitPrice = bar.open;
        else if (bar.high >= pos.sl) exitPrice = pos.sl;
      }

      if (exitPrice !== null) {
        // Same label rule as live closePosition: STOP_LOSS becomes TRAILING_EXIT once profit was locked
        const reason: CloseReason = pos.trailLocked ? 'TRAILING_EXIT' : 'STOP_LOSS';
        closeSim(pos, bar, exitPrice, reason);
        pos = null;
      } else {
        const worstPrice = pos.side === 'LONG' ? bar.low : bar.high;
        const bestPrice = pos.side === 'LONG' ? bar.high : bar.low;
        const worstFloatR =
          ((pos.side === 'LONG' ? worstPrice - pos.entry : pos.entry - worstPrice) -
            ((pos.entry + worstPrice) / 2) * costRate) /
          pos.riskUsd;
        const bestFloatR =
          ((pos.side === 'LONG' ? bestPrice - pos.entry : pos.entry - bestPrice) -
            ((pos.entry + bestPrice) / 2) * costRate) /
          pos.riskUsd;
        if (realizedEqR + bestFloatR > peakMtmEqR) peakMtmEqR = realizedEqR + bestFloatR;
        if (peakMtmEqR - (realizedEqR + worstFloatR) > mtmMaxDdR) {
          mtmMaxDdR = peakMtmEqR - (realizedEqR + worstFloatR);
        }

        ratchetAfterClose(pos, i);
      }
      continue;
    }

    if (cbTripped || bot.lte(0)) continue;

    // Evaluate signal strictly on closed bar i - 1
    const sigIdx = i - 1;
    const atr = atrByTime.get(h4Bars[sigIdx].time);
    if (!atr || atr <= 0) continue;

    const hi20 = donchianHigh(h4Bars, sigIdx, TURTLE_ENTRY_LOOKBACK);
    const lo20 = donchianLow(h4Bars, sigIdx, TURTLE_ENTRY_LOOKBACK);
    let side: Side | null = null;
    if (h4Bars[sigIdx].close > hi20) side = 'LONG';
    else if (h4Bars[sigIdx].close < lo20) side = 'SHORT';
    if (!side) continue;
    if (side === 'SHORT' && opts.costModel === 'BINANCE_SPOT') continue;

    if (opts.macroGuardEnabled) {
      const dIdx = h4ToD1[i];
      if (dIdx < D1_MACRO_EMA_PERIOD) continue;
      const d1Bar = d1Bars[dIdx];
      const d1Ema = d1EmaByTime.get(d1Bar.time);
      if (d1Ema === undefined) continue;
      const isBull = d1Bar.close > d1Ema;
      if (side === 'LONG' && !isBull) continue;
      if (side === 'SHORT' && isBull) continue;
    }

    const entry = entryFill(side, bar.open);
    const riskUsd = TURTLE_SL_ATR_MULT * atr;
    const initialSl = side === 'LONG' ? entry - riskUsd : entry + riskUsd;
    const baseRiskThb = bot.mul(opts.riskPerTradePct).div(100);
    const maxSpotRiskThb = bot.mul(riskUsd).div(entry);
    const riskThb = opts.costModel === 'BINANCE_SPOT' ? Decimal.min(baseRiskThb, maxSpotRiskThb) : baseRiskThb;

    pos = {
      entryIdx: i,
      openedAt: bar.time,
      side,
      entry,
      initialSl,
      sl: initialSl,
      riskUsd,
      riskThb,
      trailLocked: false,
    };

    // Check entry bar immediately (entered at bar.open)
    if (pos.side === 'LONG' && bar.low <= pos.sl) {
      closeSim(pos, bar, bar.open <= pos.sl ? bar.open : pos.sl, 'STOP_LOSS');
      pos = null;
    } else if (pos.side === 'SHORT' && bar.high >= pos.sl) {
      closeSim(pos, bar, bar.open >= pos.sl ? bar.open : pos.sl, 'STOP_LOSS');
      pos = null;
    } else {
      // Survived the entry bar: live ratchets at this bar's close too, so the next bar already
      // sees the Donchian 10 stop (reviews#40 first-ratchet / entry-bar trail parity)
      ratchetAfterClose(pos, i);
    }
  }

  // 10,000-run Seeded Random-Direction Test (same entry bars, coin-flip LONG vs SHORT).
  // Null samples pay the same commission and slippage as the bot so the comparison stays like-for-like.
  const simWithExit = (entryIdx: number, side: Side, riskUsd: number): { netR: number; exitIdx: number } => {
    const entry = entryFill(side, h4Bars[entryIdx].open);
    let sl = side === 'LONG' ? entry - riskUsd : entry + riskUsd;
    for (let i = entryIdx; i < h4Bars.length; i++) {
      const bar = h4Bars[i];
      if (side === 'LONG') {
        if (bar.open <= sl) {
          const fill = exitFill(side, bar.open);
          const cost = ((entry + fill) / 2) * costRate;
          return { netR: (fill - entry - cost) / riskUsd, exitIdx: i };
        }
        if (bar.low <= sl) {
          const fill = exitFill(side, sl);
          const cost = ((entry + fill) / 2) * costRate;
          return { netR: (fill - entry - cost) / riskUsd, exitIdx: i };
        }
        if (i >= TURTLE_EXIT_LOOKBACK) {
          sl = Math.max(sl, donchianLow(h4Bars, i + 1, TURTLE_EXIT_LOOKBACK));
        }
      } else {
        if (bar.open >= sl) {
          const fill = exitFill(side, bar.open);
          const cost = ((entry + fill) / 2) * costRate;
          return { netR: (entry - fill - cost) / riskUsd, exitIdx: i };
        }
        if (bar.high >= sl) {
          const fill = exitFill(side, sl);
          const cost = ((entry + fill) / 2) * costRate;
          return { netR: (entry - fill - cost) / riskUsd, exitIdx: i };
        }
        if (i >= TURTLE_EXIT_LOOKBACK) {
          sl = Math.min(sl, donchianHigh(h4Bars, i + 1, TURTLE_EXIT_LOOKBACK));
        }
      }
    }
    const lastClose = h4Bars[h4Bars.length - 1].close;
    const cost = ((entry + lastClose) / 2) * costRate;
    return { netR: ((side === 'LONG' ? lastClose - entry : entry - lastClose) - cost) / riskUsd, exitIdx: h4Bars.length - 1 };
  };

  const botQuant = {
    ...computeQuantStats(rList, costRList),
    mtmMaxDrawdownR: Number(mtmMaxDdR.toFixed(2)),
  };
  const SAMPLES = 10_000;
  const SEED = 20261204;
  let shadowMonteCarlo: ShadowMonteCarloSummary = {
    samples: SAMPLES,
    seed: SEED,
    botTotalR: botQuant.totalR,
    randomMedianR: 0,
    randomP05R: 0,
    randomP95R: 0,
    pValue: 1,
    verdict: 'NOISE',
  };

  if (rawTradeMeta.length > 0) {
    const pairs: Array<[number, number]> = rawTradeMeta.map((m) => [
      m.side === 'LONG' ? m.netR : simWithExit(m.entryIdx, 'LONG', m.riskUsd).netR,
      m.side === 'SHORT' ? m.netR : simWithExit(m.entryIdx, 'SHORT', m.riskUsd).netR,
    ]);
    const rng = mulberry32(SEED);
    const totals = new Float64Array(SAMPLES);
    let geCount = 0;
    for (let s = 0; s < SAMPLES; s++) {
      let sum = 0;
      for (let j = 0; j < pairs.length; j++) {
        sum += rng() < 0.5 ? pairs[j][0] : pairs[j][1];
      }
      totals[s] = sum;
      if (sum >= botQuant.totalR) geCount++;
    }
    totals.sort();
    const pValue = Number(((geCount + 1) / (SAMPLES + 1)).toFixed(4));
    shadowMonteCarlo = {
      samples: SAMPLES,
      seed: SEED,
      botTotalR: botQuant.totalR,
      randomMedianR: Number(totals[Math.floor(SAMPLES * 0.5)].toFixed(2)),
      randomP05R: Number(totals[Math.floor(SAMPLES * 0.05)].toFixed(2)),
      randomP95R: Number(totals[Math.floor(SAMPLES * 0.95)].toFixed(2)),
      pValue,
      verdict: pValue < 0.05 ? 'SIGNIFICANT' : pValue < 0.15 ? 'BORDERLINE' : 'NOISE',
    };
  }

  // Primary Null (P0-2): Regime-preserving random entry timing (2,000 runs, deterministic)
  const REGIME_SAMPLES = 2_000;
  const REGIME_SEED = 20261207;
  let regimeTimingNull: ShadowMonteCarloSummary = {
    samples: REGIME_SAMPLES,
    seed: REGIME_SEED,
    botTotalR: botQuant.totalR,
    randomMedianR: 0,
    randomP05R: 0,
    randomP95R: 0,
    pValue: 1,
    verdict: 'NOISE',
  };

  if (rawTradeMeta.length > 0) {
    interface CandidateSim {
      idx: number;
      netR: number;
      exitIdx: number;
    }
    const candidates: CandidateSim[] = [];
    const macroRng = mulberry32(REGIME_SEED + 99);
    for (let i = startIdx; i < h4Bars.length; i++) {
      const atr = atrByTime.get(h4Bars[i - 1].time);
      if (!atr || atr <= 0) continue;
      let side: Side | null = null;
      if (opts.macroGuardEnabled) {
        const dIdx = h4ToD1[i];
        if (dIdx < D1_MACRO_EMA_PERIOD) continue;
        const d1Bar = d1Bars[dIdx];
        const d1Ema = d1EmaByTime.get(d1Bar.time);
        if (d1Ema === undefined) continue;
        side = d1Bar.close > d1Ema ? 'LONG' : 'SHORT';
      } else {
        side = macroRng() < 0.5 ? 'LONG' : 'SHORT';
      }
      if (side === 'SHORT' && opts.costModel === 'BINANCE_SPOT') continue;
      const out = simWithExit(i, side, TURTLE_SL_ATR_MULT * atr);
      candidates.push({ idx: i, netR: out.netR, exitIdx: out.exitIdx });
    }

    if (candidates.length > 0) {
      const rng = mulberry32(REGIME_SEED);
      const totals = new Float64Array(REGIME_SAMPLES);
      const targetTrades = rawTradeMeta.length;
      let geCount = 0;

      for (let s = 0; s < REGIME_SAMPLES; s++) {
        let sumR = 0;
        let picked = 0;
        let nextFreeBar = -1;
        for (let c = 0; c < candidates.length && picked < targetTrades; c++) {
          const cand = candidates[c];
          if (cand.idx <= nextFreeBar) continue;
          const remainingEligible = candidates.length - c;
          const need = targetTrades - picked;
          const pTake = Math.min(0.95, need / Math.max(1, remainingEligible));
          if (rng() < pTake) {
            sumR += cand.netR;
            picked++;
            nextFreeBar = cand.exitIdx;
          }
        }
        totals[s] = sumR;
        if (sumR >= botQuant.totalR) geCount++;
      }

      totals.sort();
      const pValue = Number(((geCount + 1) / (REGIME_SAMPLES + 1)).toFixed(4));
      regimeTimingNull = {
        samples: REGIME_SAMPLES,
        seed: REGIME_SEED,
        botTotalR: botQuant.totalR,
        randomMedianR: Number(totals[Math.floor(REGIME_SAMPLES * 0.5)].toFixed(2)),
        randomP05R: Number(totals[Math.floor(REGIME_SAMPLES * 0.05)].toFixed(2)),
        randomP95R: Number(totals[Math.floor(REGIME_SAMPLES * 0.95)].toFixed(2)),
        pValue,
        verdict: pValue < 0.05 ? 'SIGNIFICANT' : pValue < 0.15 ? 'BORDERLINE' : 'NOISE',
      };
    }
  }

  const startPrice = h4Bars[startIdx].open;
  const endPrice = h4Bars[h4Bars.length - 1].close;
  const buyAndHoldPct = startPrice > 0 ? Number((((endPrice - startPrice) / startPrice) * 100).toFixed(2)) : 0;
  const initialTotalThb = opts.initialVaultThb + opts.initialBotThb;
  const finalTotalThb = Number(vault.plus(bot).toFixed(2));
  const netReturnPct =
    initialTotalThb > 0 ? Number((((finalTotalThb - initialTotalThb) / initialTotalThb) * 100).toFixed(2)) : 0;

  return {
    symbol: 'BTCUSDT',
    timeframe: tf,
    days: opts.days,
    periodStart: new Date(h4Bars[startIdx].time * 1000).toISOString(),
    periodEnd: new Date(h4Bars[h4Bars.length - 1].time * 1000).toISOString(),
    barsEvaluated: h4Bars.length - startIdx,
    costModel: opts.costModel,
    roundTripCostPct: Number((costRate * 100).toFixed(2)),
    macroGuardEnabled: opts.macroGuardEnabled,
    buyAndHoldPct,
    totalTrades: trades.length,
    botQuant,
    shadowMonteCarlo,
    regimeTimingNull,
    walletSummary: {
      initialTotalThb,
      finalVaultThb: Number(vault.toFixed(2)),
      finalBotThb: Number(bot.toFixed(2)),
      finalTotalThb,
      netReturnPct,
      totalSkimmedToVaultThb: Number(totalSkimmed.toFixed(2)),
      skimCount,
      maxBotDrawdownPct: maxBotDdPct,
      circuitBreakerTripped: cbTripped,
    },
    fillModel: {
      entry: `Closed ${tfLabel} Donchian 20 breakout fills at next ${tfLabel} bar open (zero intrabar entry ambiguity)`,
      exit: `2.0x Wilder ATR(14) initial SL ratcheted via closed ${tfLabel} Donchian 10 channel; gap-open honored`,
      cost: costLabel,
      slippageBps: { entry: entrySlipBps, stop: stopSlipBps },
      knownLimitations: [
        'All replay results are in-sample simulations; 8h perpetual funding rate and lot/min-notional filters are excluded here',
        slippageLimitation,
        'Mark-to-market drawdown is pessimistic inside a bar: the bar extreme in favour updates the peak before the adverse extreme is measured',
        'A position still open when the window ends is left out of trades and stats; null-model samples that never exit are marked at the last close',
        'Top-5 trades typically contribute more than total net R (tail concentration)',
        'Use pre-registered forward-testing (FORWARD_TEST.md, >=50-100 live trades) rather than short 14-day snapshots',
      ],
      knownLimitationsTh: [
        'เป็นการจำลองบนข้อมูลชุดเดียวกับที่ใช้เลือกสูตร (in-sample) และยังไม่รวมค่า funding 8 ชม. (Futures), ราคาไหลตอนโดน SL และขั้นต่ำ lot/min-notional',
        'กำไรส่วนใหญ่มักมาจากไม่กี่ไม้ใหญ่ (Top-5 มักมากกว่ากำไรรวมทั้งหมด)',
        'ใช้ผล forward test ตามแผน (FORWARD_TEST.md, ≥ 50–100 ไม้จริง) ตัดสินสูตร ไม่ใช่ภาพสั้นๆ 14 วัน',
      ],
    },
    equityCurve,
    trades,
  };
}

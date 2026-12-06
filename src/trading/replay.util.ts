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
  shadowMonteCarlo: ShadowMonteCarloSummary;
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
    knownLimitations: string[];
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
 * - Trailing stop updates ONLY after bar closes, protecting subsequent bars.
 * - Includes 10,000-run seeded Direction Randomisation test (same entry bars, coin-flip side).
 */
export function runBtcHistoricalReplay(
  h4Bars: CandleBar[],
  d1Bars: CandleBar[],
  opts: ReplayOptions,
): BtcReplayResult {
  const tf: '1h' | '4h' = opts.timeframe === '1h' ? '1h' : '4h';
  const tfLabel = tf === '1h' ? '1H' : '4H';
  const costRate = COST_MODEL_ROUND_TRIP_RATE[opts.costModel] ?? 0.001;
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
      cost: `${(costRate * 100).toFixed(2)}% round-trip (${opts.costModel})`,
      knownLimitations: [
        'Funding rate (8h perp funding) is not modelled',
        'No partial fills or API latency modelled',
        'Past performance does not guarantee future live results',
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
    trailed: boolean;
  }

  let pos: OpenSimPos | null = null;

  const closeSim = (p: OpenSimPos, bar: CandleBar, exitPrice: number, reason: CloseReason) => {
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
    if (skim.triggered) {
      bot = bot.minus(skim.skimToVaultThb);
      vault = vault.plus(skim.skimToVaultThb);
      totalSkimmed = totalSkimmed.plus(skim.skimToVaultThb);
      hwm = skim.newHighWaterMarkThb;
      skimCount++;
      // Adjust peak by the skimmed amount so moving profit to Safe Vault never registers as drawdown
      peakBot = Decimal.max(bot, peakBot.minus(skim.skimToVaultThb));
    }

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
        const reason: CloseReason = pos.trailed ? 'TRAILING_EXIT' : 'STOP_LOSS';
        closeSim(pos, bar, exitPrice, reason);
        pos = null;
      } else if (i >= TURTLE_EXIT_LOOKBACK) {
        if (pos.side === 'LONG') {
          const dLo = donchianLow(h4Bars, i + 1, TURTLE_EXIT_LOOKBACK);
          if (dLo > pos.sl) {
            pos.sl = dLo;
            pos.trailed = true;
          }
        } else {
          const dHi = donchianHigh(h4Bars, i + 1, TURTLE_EXIT_LOOKBACK);
          if (dHi < pos.sl) {
            pos.sl = dHi;
            pos.trailed = true;
          }
        }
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

    const entry = bar.open;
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
      trailed: false,
    };

    // Check entry bar immediately (entered at bar.open)
    if (pos.side === 'LONG' && bar.low <= pos.sl) {
      closeSim(pos, bar, bar.open <= pos.sl ? bar.open : pos.sl, 'STOP_LOSS');
      pos = null;
    } else if (pos.side === 'SHORT' && bar.high >= pos.sl) {
      closeSim(pos, bar, bar.open >= pos.sl ? bar.open : pos.sl, 'STOP_LOSS');
      pos = null;
    }
  }

  // 10,000-run Seeded Random-Direction Test (same entry bars, coin-flip LONG vs SHORT)
  const simOpposite = (entryIdx: number, side: Side, riskUsd: number): number => {
    const entry = h4Bars[entryIdx].open;
    let sl = side === 'LONG' ? entry - riskUsd : entry + riskUsd;
    for (let i = entryIdx; i < h4Bars.length; i++) {
      const bar = h4Bars[i];
      if (side === 'LONG') {
        if (bar.open <= sl) {
          const cost = ((entry + bar.open) / 2) * costRate;
          return (bar.open - entry - cost) / riskUsd;
        }
        if (bar.low <= sl) {
          const cost = ((entry + sl) / 2) * costRate;
          return (sl - entry - cost) / riskUsd;
        }
        if (i >= TURTLE_EXIT_LOOKBACK) {
          sl = Math.max(sl, donchianLow(h4Bars, i + 1, TURTLE_EXIT_LOOKBACK));
        }
      } else {
        if (bar.open >= sl) {
          const cost = ((entry + bar.open) / 2) * costRate;
          return (entry - bar.open - cost) / riskUsd;
        }
        if (bar.high >= sl) {
          const cost = ((entry + sl) / 2) * costRate;
          return (entry - sl - cost) / riskUsd;
        }
        if (i >= TURTLE_EXIT_LOOKBACK) {
          sl = Math.min(sl, donchianHigh(h4Bars, i + 1, TURTLE_EXIT_LOOKBACK));
        }
      }
    }
    const lastClose = h4Bars[h4Bars.length - 1].close;
    const cost = ((entry + lastClose) / 2) * costRate;
    return ((side === 'LONG' ? lastClose - entry : entry - lastClose) - cost) / riskUsd;
  };

  const botQuant = computeQuantStats(rList, costRList);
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
      m.side === 'LONG' ? m.netR : simOpposite(m.entryIdx, 'LONG', m.riskUsd),
      m.side === 'SHORT' ? m.netR : simOpposite(m.entryIdx, 'SHORT', m.riskUsd),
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
      cost: `${(costRate * 100).toFixed(2)}% round-trip (${opts.costModel})`,
      knownLimitations: [
        '8h perpetual funding rate is not modelled',
        'No partial fills, liquidation engine, or API latency modelled',
        'Historical replay verifies strategy mechanics — validate with 2+ weeks live Paper Forward-Test',
      ],
    },
    equityCurve,
    trades,
  };
}

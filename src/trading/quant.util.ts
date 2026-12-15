import { CostModel, Side, SkimMode } from '@prisma/client';
import Decimal from 'decimal.js';
import { CandleBar, computeEMA, computeWilderATR } from '../market/indicators';

export const TURTLE_ENTRY_LOOKBACK = 20; // 20 x 4H = 80 hours breakout channel
export const TURTLE_EXIT_LOOKBACK = 10; // 10 x 4H = 40 hours trailing exit channel
export const TURTLE_SL_ATR_MULT = 2.0; // Initial stop-loss = 2.0 x Wilder ATR(14)
export const MAX_CONCURRENT_TURTLE = 1; // Single focused BTC trend position at a time

export const D1_MACRO_EMA_PERIOD = 50;

/**
 * Round-trip exchange commission (taker fee on both legs) as a fraction of notional.
 * Slippage is NOT part of this rate: the replay models it separately through
 * ReplayOptions.entrySlippageBps / stopSlippageBps (default 0 bps), and live R already uses the
 * actual average fill prices. reviews#65
 */
export const COST_MODEL_ROUND_TRIP_RATE: Record<CostModel, number> = {
  BINANCE_PERP: 0.001, // 0.10% round-trip (0.05% taker fee each side)
  BINANCE_SPOT: 0.002, // 0.20% round-trip (0.10% VIP0 Spot taker fee each side)
};

export const VENUE_ORDER_FILTERS: Record<
  CostModel,
  { stepSize: number; minQty: number; minNotionalUsd: number; precision: number }
> = {
  BINANCE_PERP: { stepSize: 0.001, minQty: 0.001, minNotionalUsd: 50, precision: 3 },
  BINANCE_SPOT: { stepSize: 0.00001, minQty: 0.00001, minNotionalUsd: 5, precision: 5 },
};

export interface VenueFilterResult {
  executable: boolean;
  qty: Decimal;
  notionalUsd: Decimal;
  reasonTh?: string;
}

/**
 * Floors BTC quantity down to exchange stepSize and verifies minQty & MIN_NOTIONAL.
 * Never rounds up (prevents hidden risk blowup on micro bankrolls).
 */
export function applyVenueOrderFilters(
  rawQtyBtc: Decimal,
  entryPriceUsd: Decimal,
  costModel: CostModel,
): VenueFilterResult {
  const filter = VENUE_ORDER_FILTERS[costModel] ?? VENUE_ORDER_FILTERS.BINANCE_PERP;
  const zero = new Decimal(0);
  if (rawQtyBtc.lte(0) || entryPriceUsd.lte(0)) {
    return { executable: false, qty: zero, notionalUsd: zero, reasonTh: 'ขนาดไม้เป็นศูนย์' };
  }

  const step = new Decimal(filter.stepSize);
  const qty = rawQtyBtc.div(step).toDecimalPlaces(0, Decimal.ROUND_DOWN).mul(step);
  const notionalUsd = qty.mul(entryPriceUsd);

  if (qty.lt(filter.minQty) || notionalUsd.lt(filter.minNotionalUsd)) {
    return {
      executable: false,
      qty: zero,
      notionalUsd,
      reasonTh: `ขนาดไม้หลังปัดลง (${qty.toFixed(filter.precision)} BTC ≈ $${notionalUsd.toFixed(2)}) ต่ำกว่าขั้นต่ำ ${costModel} (${filter.minQty} BTC / $${filter.minNotionalUsd}) — ข้ามเพื่อคุมความเสี่ยง`,
    };
  }

  return { executable: true, qty, notionalUsd };
}

export interface D1MacroState {
  regime: 'BULL' | 'BEAR' | 'INSUFFICIENT_DATA';
  lastClosedClose: number | null;
  ema50: number | null;
  aboveEma50: boolean | null;
}

export interface TurtleH4Snapshot {
  closedBarTime: number | null;
  closedBarClose: number | null;
  donchianHigh20: number | null;
  donchianLow20: number | null;
  donchianHigh10: number | null;
  donchianLow10: number | null;
  atr14: number | null;
  signal: Side | null;
  blockedByMacro: boolean;
  reasonTh: string;
}

export interface ProfitSkimOutcome {
  triggered: boolean;
  profitAboveHwmThb: Decimal;
  skimToVaultThb: Decimal;
  retainedInBotThb: Decimal;
  newHighWaterMarkThb: Decimal;
}

export interface QuantStatsSummary {
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  totalR: number;
  expectancyR: number;
  profitFactor: number | null;
  avgWinR: number;
  avgLossR: number;
  maxDrawdownR: number;
  currentStreak: number;
  maxWinStreak: number;
  maxLossStreak: number;
  avgCostR: number;
  mtmMaxDrawdownR: number;
  totalRWithoutTop5: number;
}

/**
 * Evaluates BTC Daily Macro Trend strictly from CLOSED D1 candles (drops forming bar).
 * EMA50 was chosen in-sample on ~3 years of BTCUSDT data after comparing several variants (not out-of-sample
 * validated). On BINANCE_SPOT (LONG only) with the macro guard on, the bot opens no trades while D1 is BEAR.
 */
export function computeD1MacroRegime(d1Bars: CandleBar[], nowMs = Date.now()): D1MacroState {
  const closed = filterClosedBars(d1Bars, 86_400, nowMs);
  if (closed.length < D1_MACRO_EMA_PERIOD) {
    return { regime: 'INSUFFICIENT_DATA', lastClosedClose: null, ema50: null, aboveEma50: null };
  }

  const emaSeries = computeEMA(closed, D1_MACRO_EMA_PERIOD);
  if (emaSeries.length === 0) {
    return { regime: 'INSUFFICIENT_DATA', lastClosedClose: null, ema50: null, aboveEma50: null };
  }

  const lastClosedClose = closed[closed.length - 1].close;
  const ema50 = emaSeries[emaSeries.length - 1].value;
  const aboveEma50 = lastClosedClose > ema50;

  return {
    regime: aboveEma50 ? 'BULL' : 'BEAR',
    lastClosedClose: Number(lastClosedClose.toFixed(2)),
    ema50: Number(ema50.toFixed(2)),
    aboveEma50,
  };
}

/**
 * Keeps only CLOSED candles. A bar (time = open time, seconds) is closed once its end time
 * `time + intervalSeconds` is <= now (Binance: closeTime = openTime + interval - 1 ms), so a bar
 * ending exactly at now is kept and any still-forming bar (end time > now) is dropped.
 * `nowMs` is floored to whole seconds before the comparison.
 */
export function filterClosedBars(bars: CandleBar[], intervalSeconds: number, nowMs = Date.now()): CandleBar[] {
  const nowSec = Math.floor(nowMs / 1000);
  return bars.filter((b) => b.time + intervalSeconds <= nowSec);
}

/**
 * Pure, strictly causal BTC Turtle H4 (20/10) + D1 EMA50 Macro signal evaluator.
 * - Entry breakout compares the latest CLOSED H4 bar's close against the prior 20 closed H4 bars.
 * - Trailing exit channel uses the latest 10 closed H4 bars (inclusive of latest closed bar).
 */
export function computeTurtleH4Snapshot(
  bars: CandleBar[],
  d1Macro: D1MacroState,
  macroGuardEnabled: boolean,
  nowMs = Date.now(),
  intervalSeconds = 4 * 3600,
  allowShort = true,
): TurtleH4Snapshot {
  const tfLabel = intervalSeconds === 3600 ? '1 ชม.' : '4 ชม.';
  const closed = filterClosedBars(bars, intervalSeconds, nowMs);
  if (closed.length < TURTLE_ENTRY_LOOKBACK + 2) {
    return {
      closedBarTime: null,
      closedBarClose: null,
      donchianHigh20: null,
      donchianLow20: null,
      donchianHigh10: null,
      donchianLow10: null,
      atr14: null,
      signal: null,
      blockedByMacro: false,
      reasonTh: `กำลังโหลดแท่งเทียน ${tfLabel} ย้อนหลังสำหรับ Donchian 20/10`,
    };
  }

  const lastIdx = closed.length - 1;
  const lastBar = closed[lastIdx];

  // Prior 20 bars strictly BEFORE lastBar (zero lookahead!)
  let hi20 = -Infinity;
  let lo20 = Infinity;
  for (let i = lastIdx - TURTLE_ENTRY_LOOKBACK; i < lastIdx; i++) {
    if (closed[i].high > hi20) hi20 = closed[i].high;
    if (closed[i].low < lo20) lo20 = closed[i].low;
  }

  // Trailing exit channel: latest 10 closed bars (including lastBar) to protect the next open bar
  let hi10 = -Infinity;
  let lo10 = Infinity;
  for (let i = lastIdx - TURTLE_EXIT_LOOKBACK + 1; i <= lastIdx; i++) {
    if (closed[i].high > hi10) hi10 = closed[i].high;
    if (closed[i].low < lo10) lo10 = closed[i].low;
  }

  const atrSeries = computeWilderATR(closed, 14);
  const atr14 = atrSeries.length > 0 ? atrSeries[atrSeries.length - 1].value : null;

  let rawSignal: Side | null = null;
  if (lastBar.close > hi20) rawSignal = 'LONG';
  else if (lastBar.close < lo20) rawSignal = 'SHORT';

  let signal: Side | null = rawSignal;
  let blockedByMacro = false;
  let reasonTh = `ราคาอยู่ในกรอบ Donchian 20 (รอปิดแท่ง ${tfLabel} ทะลุกรอบ)`;

  if (rawSignal === 'SHORT' && !allowShort) {
    signal = null;
    blockedByMacro = false;
    reasonTh = 'โหมด Spot ไม่รองรับการเปิดขาย (SHORT) — ข้ามสัญญาณตามแผน';
  } else if (rawSignal) {
    if (macroGuardEnabled) {
      if (d1Macro.regime === 'INSUFFICIENT_DATA') {
        signal = null;
        blockedByMacro = true;
        reasonTh = 'พบ Breakout แต่ข้อมูล D1 EMA50 ยังไม่ครบ — รอข้อมูลก่อน';
      } else if (rawSignal === 'LONG' && d1Macro.regime !== 'BULL') {
        signal = null;
        blockedByMacro = true;
        reasonTh = 'ทะลุกรอบบนแต่ D1 ต่ำกว่า EMA50 (ขาลง) — บล็อกฝั่งซื้อตามแผน';
      } else if (rawSignal === 'SHORT' && d1Macro.regime !== 'BEAR') {
        signal = null;
        blockedByMacro = true;
        reasonTh = 'ทะลุกรอบล่างแต่ D1 เหนือ EMA50 (ขาขึ้น) — บล็อกฝั่งขายตามแผน';
      } else {
        reasonTh =
          rawSignal === 'LONG'
            ? `ยืนยันสัญญาณซื้อ: ปิดแท่ง ${tfLabel} ($${lastBar.close.toFixed(0)}) เหนือ High 20 ($${hi20.toFixed(0)}) + เทรนด์ใหญ่ขาขึ้น`
            : `ยืนยันสัญญาณขาย: ปิดแท่ง ${tfLabel} ($${lastBar.close.toFixed(0)}) ต่ำกว่า Low 20 ($${lo20.toFixed(0)}) + เทรนด์ใหญ่ขาลง`;
      }
    } else {
      reasonTh =
        rawSignal === 'LONG'
          ? `ยืนยันสัญญาณซื้อ: ปิดแท่ง ${tfLabel} ($${lastBar.close.toFixed(0)}) เหนือ High 20 ($${hi20.toFixed(0)})`
          : `ยืนยันสัญญาณขาย: ปิดแท่ง ${tfLabel} ($${lastBar.close.toFixed(0)}) ต่ำกว่า Low 20 ($${lo20.toFixed(0)})`;
    }
  }

  return {
    closedBarTime: lastBar.time,
    closedBarClose: Number(lastBar.close.toFixed(2)),
    donchianHigh20: Number(hi20.toFixed(2)),
    donchianLow20: Number(lo20.toFixed(2)),
    donchianHigh10: Number(hi10.toFixed(2)),
    donchianLow10: Number(lo10.toFixed(2)),
    atr14: atr14 !== null ? Number(atr14.toFixed(2)) : null,
    signal,
    blockedByMacro,
    reasonTh,
  };
}

/**
 * Computes the new Donchian 10 trailing stop level for an open TURTLE_H4 position.
 * Only ratchets in the favorable direction (never widens risk).
 */
export function computeRatchetedTrailingStop(
  side: Side,
  currentStopLoss: string | null,
  entryPrice: string,
  donchianHigh10: number,
  donchianLow10: number,
): { newStopLoss: Decimal; moved: boolean; lockedInProfit: boolean } {
  const entry = new Decimal(entryPrice);
  const current = currentStopLoss ? new Decimal(currentStopLoss) : null;

  if (side === 'LONG') {
    const candidate = new Decimal(donchianLow10).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (!current || candidate.gt(current)) {
      return {
        newStopLoss: candidate,
        moved: true,
        lockedInProfit: candidate.gte(entry),
      };
    }
    return {
      newStopLoss: current,
      moved: false,
      lockedInProfit: current.gte(entry),
    };
  } else {
    const candidate = new Decimal(donchianHigh10).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (!current || candidate.lt(current)) {
      return {
        newStopLoss: candidate,
        moved: true,
        lockedInProfit: candidate.lte(entry),
      };
    }
    return {
      newStopLoss: current,
      moved: false,
      lockedInProfit: current.lte(entry),
    };
  }
}

/**
 * Computes round-trip BTC commission in USD (fees only, no slippage term; see
 * COST_MODEL_ROUND_TRIP_RATE). reviews#65
 */
export function computeBtcTradeCostsUsd(
  entryPrice: Decimal | string | number,
  exitPrice: Decimal | string | number,
  quantityBtc: Decimal | string | number,
  costModel: CostModel,
): Decimal {
  const entry = new Decimal(entryPrice);
  const exit = new Decimal(exitPrice);
  const qty = new Decimal(quantityBtc);
  const avgNotional = entry.plus(exit).div(2).mul(qty);
  const rate = COST_MODEL_ROUND_TRIP_RATE[costModel] ?? 0.001;
  return avgNotional.mul(rate);
}

/**
 * Evaluates whether the Bot Wallet crossed the +X% High-Water Mark threshold for automatic Profit Skimming.
 */
export function evaluateProfitSkim(
  botEquityThb: Decimal,
  highWaterMarkThb: Decimal,
  skimTriggerPct: Decimal,
  skimMode: SkimMode,
): ProfitSkimOutcome {
  const zero = new Decimal(0);
  if (skimMode === 'COMPOUND' || highWaterMarkThb.lte(0)) {
    return {
      triggered: false,
      profitAboveHwmThb: zero,
      skimToVaultThb: zero,
      retainedInBotThb: zero,
      newHighWaterMarkThb: Decimal.max(highWaterMarkThb, botEquityThb),
    };
  }

  const threshold = highWaterMarkThb.mul(new Decimal(1).plus(skimTriggerPct.div(100)));
  if (botEquityThb.lt(threshold)) {
    return {
      triggered: false,
      profitAboveHwmThb: zero,
      skimToVaultThb: zero,
      retainedInBotThb: zero,
      newHighWaterMarkThb: highWaterMarkThb,
    };
  }

  const profitAboveHwm = botEquityThb.minus(highWaterMarkThb);
  const skimRatio = skimMode === 'SKIM_100' ? new Decimal(1) : new Decimal('0.5');
  const skimToVault = profitAboveHwm.mul(skimRatio).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const retained = profitAboveHwm.minus(skimToVault).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const newHwm = botEquityThb.minus(skimToVault).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  return {
    triggered: skimToVault.gt(0),
    profitAboveHwmThb: profitAboveHwm.toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
    skimToVaultThb: skimToVault,
    retainedInBotThb: retained,
    newHighWaterMarkThb: newHwm,
  };
}

export function computeQuantStats(rMultiples: number[], costRs: number[] = []): QuantStatsSummary {
  const totalTrades = rMultiples.length;
  if (totalTrades === 0) {
    return {
      totalTrades: 0,
      wins: 0,
      losses: 0,
      winRatePct: 0,
      totalR: 0,
      expectancyR: 0,
      profitFactor: null,
      avgWinR: 0,
      avgLossR: 0,
      maxDrawdownR: 0,
      currentStreak: 0,
      maxWinStreak: 0,
      maxLossStreak: 0,
      avgCostR: 0,
      mtmMaxDrawdownR: 0,
      totalRWithoutTop5: 0,
    };
  }

  let wins = 0;
  let losses = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let totalR = 0;
  let eqR = 0;
  let peakR = 0;
  let maxDdR = 0;
  let currentStreak = 0;
  let maxWinStreak = 0;
  let maxLossStreak = 0;

  for (const r of rMultiples) {
    totalR += r;
    eqR += r;
    if (eqR > peakR) peakR = eqR;
    if (peakR - eqR > maxDdR) maxDdR = peakR - eqR;

    if (r > 0) {
      wins++;
      grossWinR += r;
      currentStreak = currentStreak > 0 ? currentStreak + 1 : 1;
      if (currentStreak > maxWinStreak) maxWinStreak = currentStreak;
    } else if (r < 0) {
      losses++;
      grossLossR += Math.abs(r);
      currentStreak = currentStreak < 0 ? currentStreak - 1 : -1;
      if (Math.abs(currentStreak) > maxLossStreak) maxLossStreak = Math.abs(currentStreak);
    } else {
      // A scratch (exactly 0R) trade is not counted in losses or gross loss, but it extends a losing
      // streak: FORWARD_TEST.md (pre-registered) counts any trade with R <= 0 as a streak loss, and so
      // does the band in research/forward-test-band.ts. reviews#40
      currentStreak = currentStreak < 0 ? currentStreak - 1 : -1;
      if (Math.abs(currentStreak) > maxLossStreak) maxLossStreak = Math.abs(currentStreak);
    }
  }

  const avgCostR =
    costRs.length > 0 ? costRs.reduce((a, b) => a + b, 0) / costRs.length : 0;
  const sortedDesc = [...rMultiples].sort((a, b) => b - a);
  const totalRWithoutTop5 = sortedDesc.slice(5).reduce((a, b) => a + b, 0);

  return {
    totalTrades,
    wins,
    losses,
    winRatePct: Number(((wins / totalTrades) * 100).toFixed(1)),
    totalR: Number(totalR.toFixed(2)),
    expectancyR: Number((totalR / totalTrades).toFixed(3)),
    profitFactor: grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : null,
    avgWinR: wins > 0 ? Number((grossWinR / wins).toFixed(2)) : 0,
    avgLossR: losses > 0 ? Number((grossLossR / losses).toFixed(2)) : 0,
    maxDrawdownR: Number(maxDdR.toFixed(2)),
    currentStreak,
    maxWinStreak,
    maxLossStreak,
    avgCostR: Number(avgCostR.toFixed(3)),
    mtmMaxDrawdownR: Number(maxDdR.toFixed(2)),
    totalRWithoutTop5: Number(totalRWithoutTop5.toFixed(2)),
  };
}

export interface LinePoint {
  time: number;
  value: number;
}

export interface CandleBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface DonchianSeries {
  upper: LinePoint[];
  lower: LinePoint[];
}

export function computeSMA(bars: CandleBar[], period: number): LinePoint[] {
  if (bars.length < period || period <= 0) return [];
  const out: LinePoint[] = [];
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    sum += bars[i].close;
    if (i >= period) sum -= bars[i - period].close;
    if (i >= period - 1) {
      out.push({ time: bars[i].time, value: Number((sum / period).toFixed(2)) });
    }
  }
  return out;
}

export function computeEMA(bars: CandleBar[], period: number): LinePoint[] {
  if (bars.length < period || period <= 0) return [];
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += bars[i].close;
  let ema = sum / period;
  const result: LinePoint[] = [{ time: bars[period - 1].time, value: Number(ema.toFixed(2)) }];

  for (let i = period; i < bars.length; i++) {
    ema = bars[i].close * k + ema * (1 - k);
    result.push({ time: bars[i].time, value: Number(ema.toFixed(2)) });
  }
  return result;
}

export function computeWilderATR(bars: CandleBar[], period = 14): LinePoint[] {
  if (bars.length <= period || period <= 0) return [];
  const trueRanges: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const high = bars[i].high;
    const low = bars[i].low;
    const prevClose = bars[i - 1].close;
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    trueRanges.push(tr);
  }

  let atr = 0;
  for (let i = 0; i < period; i++) atr += trueRanges[i];
  atr /= period;

  const out: LinePoint[] = [{ time: bars[period].time, value: Number(atr.toFixed(2)) }];
  for (let i = period; i < trueRanges.length; i++) {
    atr = (atr * (period - 1) + trueRanges[i]) / period;
    out.push({ time: bars[i + 1].time, value: Number(atr.toFixed(2)) });
  }
  return out;
}

export function computeRSI(bars: CandleBar[], period = 14): LinePoint[] {
  if (bars.length <= period) return [];
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = bars[i].close - bars[i - 1].close;
    if (diff >= 0) gainSum += diff;
    else lossSum += Math.abs(diff);
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  const toRsi = (g: number, l: number) => (l === 0 ? 100 : 100 - 100 / (1 + g / l));
  const out: LinePoint[] = [{ time: bars[period].time, value: Number(toRsi(avgGain, avgLoss).toFixed(2)) }];

  for (let i = period + 1; i < bars.length; i++) {
    const diff = bars[i].close - bars[i - 1].close;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out.push({ time: bars[i].time, value: Number(toRsi(avgGain, avgLoss).toFixed(2)) });
  }
  return out;
}

/**
 * Strictly causal Donchian channel: at bar i, upper/lower reflect the prior `period` bars
 * [i - period .. i - 1], so a close above upper[i] is a genuine breakout with zero lookahead.
 */
export function computeDonchianChannel(bars: CandleBar[], period: number): DonchianSeries {
  if (bars.length <= period || period <= 0) return { upper: [], lower: [] };
  const upper: LinePoint[] = [];
  const lower: LinePoint[] = [];
  for (let i = period; i < bars.length; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - period; j < i; j++) {
      if (bars[j].high > hi) hi = bars[j].high;
      if (bars[j].low < lo) lo = bars[j].low;
    }
    upper.push({ time: bars[i].time, value: Number(hi.toFixed(2)) });
    lower.push({ time: bars[i].time, value: Number(lo.toFixed(2)) });
  }
  return { upper, lower };
}

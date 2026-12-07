// Offline BTCUSDT Strategy Bake-off (365d real Binance H1 + D1 data)
// Strictly causal: signals evaluated on closed bar i-1, filled at bar i open + cost.
// Conservative exits: if SL and TP both reachable in a bar, SL always wins.
import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.resolve('btc-quant-terminal', 'research', 'data');
const h1 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'btcusdt_1h.json'), 'utf8'));
const d1 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'btcusdt_1d.json'), 'utf8'));

// ---------- Indicators (strictly causal) ----------
function calcEMA(values, period) {
  const out = new Array(values.length).fill(null);
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    if (i < period) {
      sum += values[i];
      if (i === period - 1) out[i] = sum / period;
    } else {
      out[i] = values[i] * k + out[i - 1] * (1 - k);
    }
  }
  return out;
}

function calcSMA(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function calcWilderATR(bars, period = 14) {
  const out = new Array(bars.length).fill(null);
  const tr = new Array(bars.length).fill(0);
  for (let i = 0; i < bars.length; i++) {
    if (i === 0) {
      tr[i] = bars[i].high - bars[i].low;
    } else {
      const pc = bars[i - 1].close;
      tr[i] = Math.max(
        bars[i].high - bars[i].low,
        Math.abs(bars[i].high - pc),
        Math.abs(bars[i].low - pc),
      );
    }
    if (i === period - 1) {
      let s = 0;
      for (let j = 0; j < period; j++) s += tr[j];
      out[i] = s / period;
    } else if (i >= period) {
      out[i] = (out[i - 1] * (period - 1) + tr[i]) / period;
    }
  }
  return out;
}

function calcRSI(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    if (i <= period) {
      avgGain += gain;
      avgLoss += loss;
      if (i === period) {
        avgGain /= period;
        avgLoss /= period;
        out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
      }
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
      out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }
  return out;
}

function calcBB(closes, period = 20, mult = 2) {
  const mid = calcSMA(closes, period);
  const upper = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i++) {
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const d = closes[j] - mid[i];
      sq += d * d;
    }
    const sd = Math.sqrt(sq / period);
    upper[i] = mid[i] + mult * sd;
    lower[i] = mid[i] - mult * sd;
  }
  return { mid, upper, lower };
}

// Precompute H1 & D1 indicators
const h1Closes = h1.map((b) => b.close);
const h1Ema20 = calcEMA(h1Closes, 20);
const h1Ema50 = calcEMA(h1Closes, 50);
const h1Atr14 = calcWilderATR(h1, 14);
const h1Rsi14 = calcRSI(h1Closes, 14);
const h1BB = calcBB(h1Closes, 20, 2);

const d1Closes = d1.map((b) => b.close);
const d1Ema50 = calcEMA(d1Closes, 50);
const d1Sma200 = calcSMA(d1Closes, 200);

// Map each H1 bar index to the latest strictly-closed D1 bar index (d1.closeTime < h1.openTime)
const h1ToD1 = new Array(h1.length).fill(-1);
{
  let dIdx = -1;
  for (let i = 0; i < h1.length; i++) {
    while (dIdx + 1 < d1.length && d1[dIdx + 1].closeTime < h1[i].openTime) {
      dIdx++;
    }
    h1ToD1[i] = dIdx;
  }
}

function donchianHigh(idx, lookback) {
  let hi = -Infinity;
  for (let j = idx - lookback; j < idx; j++) {
    if (h1[j].high > hi) hi = h1[j].high;
  }
  return hi;
}
function donchianLow(idx, lookback) {
  let lo = Infinity;
  for (let j = idx - lookback; j < idx; j++) {
    if (h1[j].low < lo) lo = h1[j].low;
  }
  return lo;
}

// Seeded PRNG (mulberry32) for reproducible 10,000-run direction randomisation test
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- Generic Trade Simulator ----------
// Each strategy returns null or { side: 'LONG'|'SHORT', slDist, tpDist, trailAtrMult?, trailDonchian?, maxHoldBars? }
// Evaluated using data strictly <= signalIdx (i - 1); filled at h1[i].open.
function runStrategy({ name, signalFn, roundTripCostPct = 0.001, startIdx = 100, endIdx = h1.length }) {
  const trades = [];
  let pos = null;

  const evalTradeExit = (bar, p) => {
    // Check gap open beyond SL
    if (p.side === 'LONG') {
      if (bar.open <= p.sl) return { exitPrice: bar.open, reason: 'SL_GAP' };
      if (p.tp && bar.open >= p.tp) return { exitPrice: bar.open, reason: 'TP_GAP' };
      const hitSl = bar.low <= p.sl;
      const hitTp = p.tp ? bar.high >= p.tp : false;
      if (hitSl && hitTp) return { exitPrice: p.sl, reason: 'SL_BOTH' };
      if (hitSl) return { exitPrice: p.sl, reason: 'SL' };
      if (hitTp) return { exitPrice: p.tp, reason: 'TP' };
    } else {
      if (bar.open >= p.sl) return { exitPrice: bar.open, reason: 'SL_GAP' };
      if (p.tp && bar.open <= p.tp) return { exitPrice: bar.open, reason: 'TP_GAP' };
      const hitSl = bar.high >= p.sl;
      const hitTp = p.tp ? bar.low <= p.tp : false;
      if (hitSl && hitTp) return { exitPrice: p.sl, reason: 'SL_BOTH' };
      if (hitSl) return { exitPrice: p.sl, reason: 'SL' };
      if (hitTp) return { exitPrice: p.tp, reason: 'TP' };
    }
    return null;
  };

  for (let i = startIdx; i < endIdx; i++) {
    const bar = h1[i];

    if (pos) {
      // 1. Check stop / target on current bar
      const ex = evalTradeExit(bar, pos);
      if (ex) {
        const rawPnl = pos.side === 'LONG' ? ex.exitPrice - pos.entry : pos.entry - ex.exitPrice;
        const costUsd = pos.entry * roundTripCostPct;
        const netR = (rawPnl - costUsd) / pos.riskUsd;
        trades.push({ ...pos, exitIdx: i, exitPrice: ex.exitPrice, reason: ex.reason, netR });
        pos = null;
      } else {
        // 2. Time exit or trailing stop update at bar close (applies from next bar)
        pos.barsHeld++;
        if (pos.maxHoldBars && pos.barsHeld >= pos.maxHoldBars) {
          const exPrice = bar.close;
          const rawPnl = pos.side === 'LONG' ? exPrice - pos.entry : pos.entry - exPrice;
          const costUsd = pos.entry * roundTripCostPct;
          const netR = (rawPnl - costUsd) / pos.riskUsd;
          trades.push({ ...pos, exitIdx: i, exitPrice: exPrice, reason: 'TIME', netR });
          pos = null;
        } else {
          // Update trailing stop strictly AFTER bar closes (so it protects next bar)
          if (pos.trailAtrMult && h1Atr14[i]) {
            if (pos.side === 'LONG') {
              pos.peak = Math.max(pos.peak, bar.high);
              pos.sl = Math.max(pos.sl, pos.peak - pos.trailAtrMult * h1Atr14[i]);
            } else {
              pos.trough = Math.min(pos.trough, bar.low);
              pos.sl = Math.min(pos.sl, pos.trough + pos.trailAtrMult * h1Atr14[i]);
            }
          }
          if (pos.trailDonchian && i >= pos.trailDonchian) {
            if (pos.side === 'LONG') {
              const dLo = donchianLow(i + 1, pos.trailDonchian);
              pos.sl = Math.max(pos.sl, dLo);
            } else {
              const dHi = donchianHigh(i + 1, pos.trailDonchian);
              pos.sl = Math.min(pos.sl, dHi);
            }
          }
        }
      }
      continue;
    }

    // No open position: check signal strictly on bar i - 1
    const sig = signalFn(i - 1, i);
    if (!sig) continue;
    const entry = bar.open;
    const riskUsd = sig.slDist;
    if (!riskUsd || riskUsd <= 0) continue;

    pos = {
      entryIdx: i,
      entryTime: bar.openTime,
      side: sig.side,
      entry,
      riskUsd,
      sl: sig.side === 'LONG' ? entry - sig.slDist : entry + sig.slDist,
      tp: sig.tpDist ? (sig.side === 'LONG' ? entry + sig.tpDist : entry - sig.tpDist) : null,
      trailAtrMult: sig.trailAtrMult ?? null,
      trailDonchian: sig.trailDonchian ?? null,
      maxHoldBars: sig.maxHoldBars ?? null,
      peak: entry,
      trough: entry,
      barsHeld: 0,
    };

    // Immediately evaluate entry bar itself (we entered at bar.open, so whole bar counts!)
    const exSame = evalTradeExit(bar, pos);
    if (exSame) {
      const rawPnl = pos.side === 'LONG' ? exSame.exitPrice - pos.entry : pos.entry - exSame.exitPrice;
      const costUsd = pos.entry * roundTripCostPct;
      const netR = (rawPnl - costUsd) / pos.riskUsd;
      trades.push({ ...pos, exitIdx: i, exitPrice: exSame.exitPrice, reason: exSame.reason, netR });
      pos = null;
    } else {
      pos.barsHeld = 1;
      pos.peak = Math.max(pos.peak, bar.high);
      pos.trough = Math.min(pos.trough, bar.low);
    }
  }

  return { name, trades };
}

// Replay a single entry with opposite side for Monte Carlo direction test
function simulateOneSide(entryIdx, side, riskUsd, tpDist, trailAtrMult, trailDonchian, maxHoldBars, roundTripCostPct, endIdx) {
  const entry = h1[entryIdx].open;
  let sl = side === 'LONG' ? entry - riskUsd : entry + riskUsd;
  const tp = tpDist ? (side === 'LONG' ? entry + tpDist : entry - tpDist) : null;
  let peak = entry;
  let trough = entry;
  let barsHeld = 0;

  for (let i = entryIdx; i < endIdx; i++) {
    const bar = h1[i];
    if (side === 'LONG') {
      if (bar.open <= sl) return ((bar.open - entry) - entry * roundTripCostPct) / riskUsd;
      if (tp && bar.open >= tp) return ((bar.open - entry) - entry * roundTripCostPct) / riskUsd;
      const hitSl = bar.low <= sl;
      const hitTp = tp ? bar.high >= tp : false;
      if (hitSl) return ((sl - entry) - entry * roundTripCostPct) / riskUsd;
      if (hitTp) return ((tp - entry) - entry * roundTripCostPct) / riskUsd;
    } else {
      if (bar.open >= sl) return ((entry - bar.open) - entry * roundTripCostPct) / riskUsd;
      if (tp && bar.open <= tp) return ((entry - bar.open) - entry * roundTripCostPct) / riskUsd;
      const hitSl = bar.high >= sl;
      const hitTp = tp ? bar.low <= tp : false;
      if (hitSl) return ((entry - sl) - entry * roundTripCostPct) / riskUsd;
      if (hitTp) return ((entry - tp) - entry * roundTripCostPct) / riskUsd;
    }
    barsHeld++;
    if (maxHoldBars && barsHeld >= maxHoldBars) {
      const raw = side === 'LONG' ? bar.close - entry : entry - bar.close;
      return (raw - entry * roundTripCostPct) / riskUsd;
    }
    if (trailAtrMult && h1Atr14[i]) {
      if (side === 'LONG') {
        peak = Math.max(peak, bar.high);
        sl = Math.max(sl, peak - trailAtrMult * h1Atr14[i]);
      } else {
        trough = Math.min(trough, bar.low);
        sl = Math.min(sl, trough + trailAtrMult * h1Atr14[i]);
      }
    }
    if (trailDonchian && i >= trailDonchian) {
      if (side === 'LONG') sl = Math.max(sl, donchianLow(i + 1, trailDonchian));
      else sl = Math.min(sl, donchianHigh(i + 1, trailDonchian));
    }
  }
  const last = h1[endIdx - 1].close;
  const raw = side === 'LONG' ? last - entry : entry - last;
  return (raw - entry * roundTripCostPct) / riskUsd;
}

function summarize(trades, roundTripCostPct, endIdx) {
  const n = trades.length;
  if (n === 0) return { n: 0, winRate: 0, totalR: 0, pf: 0, maxDdR: 0, avgR: 0, pVal: 1 };
  let wins = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let eq = 0;
  let peak = 0;
  let maxDd = 0;
  for (const t of trades) {
    eq += t.netR;
    if (eq > peak) peak = eq;
    if (peak - eq > maxDd) maxDd = peak - eq;
    if (t.netR > 0) {
      wins++;
      grossWin += t.netR;
    } else {
      grossLoss += Math.abs(t.netR);
    }
  }
  // 10,000-run seeded direction randomisation test
  const pairR = trades.map((t) => {
    const tpDist = t.tp ? Math.abs(t.tp - t.entry) : null;
    const longR = t.side === 'LONG'
      ? t.netR
      : simulateOneSide(t.entryIdx, 'LONG', t.riskUsd, tpDist, t.trailAtrMult, t.trailDonchian, t.maxHoldBars, roundTripCostPct, endIdx);
    const shortR = t.side === 'SHORT'
      ? t.netR
      : simulateOneSide(t.entryIdx, 'SHORT', t.riskUsd, tpDist, t.trailAtrMult, t.trailDonchian, t.maxHoldBars, roundTripCostPct, endIdx);
    return [longR, shortR];
  });
  const rng = mulberry32(20261204);
  const SAMPLES = 10000;
  let geCount = 0;
  for (let s = 0; s < SAMPLES; s++) {
    let r = 0;
    for (let j = 0; j < pairR.length; j++) {
      r += rng() < 0.5 ? pairR[j][0] : pairR[j][1];
    }
    if (r >= eq) geCount++;
  }
  const pVal = (geCount + 1) / (SAMPLES + 1);
  return {
    n,
    winRate: (wins / n) * 100,
    totalR: eq,
    avgR: eq / n,
    pf: grossLoss > 0 ? grossWin / grossLoss : Infinity,
    maxDdR: maxDd,
    pVal,
  };
}

// ---------- Define 5 Clean Classic BTC Strategies ----------
const strategies = [
  {
    name: 'S1a: Donchian 48H Breakout + D1 EMA50 + Fixed 2R (Long+Short)',
    signalFn: (sIdx, entryIdx) => {
      if (sIdx < 50) return null;
      const atr = h1Atr14[sIdx];
      const dIdx = h1ToD1[entryIdx];
      if (!atr || dIdx < 50 || d1Ema50[dIdx] === null) return null;
      const dBull = d1[dIdx].close > d1Ema50[dIdx];
      const hi48 = donchianHigh(sIdx, 48);
      const lo48 = donchianLow(sIdx, 48);
      if (dBull && h1[sIdx].close > hi48) {
        return { side: 'LONG', slDist: 2.0 * atr, tpDist: 4.0 * atr, maxHoldBars: 168 };
      }
      if (!dBull && h1[sIdx].close < lo48) {
        return { side: 'SHORT', slDist: 2.0 * atr, tpDist: 4.0 * atr, maxHoldBars: 168 };
      }
      return null;
    },
  },
  {
    name: 'S1b: Turtle Donchian 72H Breakout + D1 EMA50 + 24H Trail (L+S)',
    signalFn: (sIdx, entryIdx) => {
      if (sIdx < 75) return null;
      const atr = h1Atr14[sIdx];
      const dIdx = h1ToD1[entryIdx];
      if (!atr || dIdx < 50 || d1Ema50[dIdx] === null) return null;
      const dBull = d1[dIdx].close > d1Ema50[dIdx];
      const hi72 = donchianHigh(sIdx, 72);
      const lo72 = donchianLow(sIdx, 72);
      if (dBull && h1[sIdx].close > hi72) {
        return { side: 'LONG', slDist: 2.5 * atr, tpDist: null, trailDonchian: 24 };
      }
      if (!dBull && h1[sIdx].close < lo72) {
        return { side: 'SHORT', slDist: 2.5 * atr, tpDist: null, trailDonchian: 24 };
      }
      return null;
    },
  },
  {
    name: 'S1c: Donchian 48H Breakout + Chandelier 3xATR Trail (No D1 filter)',
    signalFn: (sIdx) => {
      if (sIdx < 50) return null;
      const atr = h1Atr14[sIdx];
      if (!atr) return null;
      const hi48 = donchianHigh(sIdx, 48);
      const lo48 = donchianLow(sIdx, 48);
      if (h1[sIdx].close > hi48) {
        return { side: 'LONG', slDist: 2.5 * atr, tpDist: null, trailAtrMult: 3.0 };
      }
      if (h1[sIdx].close < lo48) {
        return { side: 'SHORT', slDist: 2.5 * atr, tpDist: null, trailAtrMult: 3.0 };
      }
      return null;
    },
  },
  {
    name: 'S2: EMA20/50 Trend Pullback (RSI Cross 45/55) + D1 EMA50 + 2R',
    signalFn: (sIdx, entryIdx) => {
      if (sIdx < 55) return null;
      const atr = h1Atr14[sIdx];
      const dIdx = h1ToD1[entryIdx];
      if (!atr || !h1Ema50[sIdx] || !h1Rsi14[sIdx - 1] || dIdx < 50 || d1Ema50[dIdx] === null) return null;
      const dBull = d1[dIdx].close > d1Ema50[dIdx];
      const hBull = h1Ema20[sIdx] > h1Ema50[sIdx];
      if (dBull && hBull && h1Rsi14[sIdx - 1] < 45 && h1Rsi14[sIdx] >= 45 && h1[sIdx].close > h1[sIdx].open) {
        return { side: 'LONG', slDist: 1.5 * atr, tpDist: 3.0 * atr, maxHoldBars: 72 };
      }
      if (!dBull && !hBull && h1Rsi14[sIdx - 1] > 55 && h1Rsi14[sIdx] <= 55 && h1[sIdx].close < h1[sIdx].open) {
        return { side: 'SHORT', slDist: 1.5 * atr, tpDist: 3.0 * atr, maxHoldBars: 72 };
      }
      return null;
    },
  },
  {
    name: 'S3: Bollinger(20,2) + RSI(30/70) Mean Reversion (1.5R / 24H)',
    signalFn: (sIdx) => {
      if (sIdx < 25) return null;
      const atr = h1Atr14[sIdx];
      if (!atr || !h1BB.lower[sIdx] || !h1Rsi14[sIdx]) return null;
      if (h1[sIdx].close < h1BB.lower[sIdx] && h1Rsi14[sIdx] < 30) {
        return { side: 'LONG', slDist: 1.5 * atr, tpDist: 2.25 * atr, maxHoldBars: 24 };
      }
      if (h1[sIdx].close > h1BB.upper[sIdx] && h1Rsi14[sIdx] > 70) {
        return { side: 'SHORT', slDist: 1.5 * atr, tpDist: 2.25 * atr, maxHoldBars: 24 };
      }
      return null;
    },
  },
];

const midIdx = Math.floor(h1.length / 2);
const bhFull = ((h1[h1.length - 1].close / h1[100].close - 1) * 100).toFixed(1);
const bhH1 = ((h1[midIdx - 1].close / h1[100].close - 1) * 100).toFixed(1);
const bhH2 = ((h1[h1.length - 1].close / h1[midIdx].close - 1) * 100).toFixed(1);

console.log(`BTCUSDT Dataset: ${new Date(h1[100].openTime).toISOString().slice(0,10)} -> ${new Date(h1[h1.length-1].openTime).toISOString().slice(0,10)} (${h1.length - 100} H1 bars)`);
console.log(`Buy & Hold BTC: Full=${bhFull}% | First 180d=${bhH1}% | Last 180d=${bhH2}%`);
console.log('Cost Model: 0.10% round-trip (Binance Perp/VIP Taker + slippage) [and 0.20% Spot check]\n');

for (const st of strategies) {
  const full10 = runStrategy({ ...st, roundTripCostPct: 0.001, startIdx: 100, endIdx: h1.length });
  const h1Res = runStrategy({ ...st, roundTripCostPct: 0.001, startIdx: 100, endIdx: midIdx });
  const h2Res = runStrategy({ ...st, roundTripCostPct: 0.001, startIdx: midIdx, endIdx: h1.length });
  const full20 = runStrategy({ ...st, roundTripCostPct: 0.002, startIdx: 100, endIdx: h1.length });

  const sFull = summarize(full10.trades, 0.001, h1.length);
  const sH1 = summarize(h1Res.trades, 0.001, midIdx);
  const sH2 = summarize(h2Res.trades, 0.001, h1.length);
  const s20 = summarize(full20.trades, 0.002, h1.length);

  console.log(`=== ${st.name} ===`);
  console.log(
    `  Full 365d (0.10%): Trades=${sFull.n}, WR=${sFull.winRate.toFixed(1)}%, NetR=${sFull.totalR.toFixed(2)}R, PF=${sFull.pf.toFixed(2)}, MaxDD=${sFull.maxDdR.toFixed(2)}R, p=${sFull.pVal.toFixed(4)}`,
  );
  console.log(
    `  Half 1 (180d)    : Trades=${sH1.n}, WR=${sH1.winRate.toFixed(1)}%, NetR=${sH1.totalR.toFixed(2)}R, PF=${sH1.pf.toFixed(2)} | Half 2 (180d): Trades=${sH2.n}, WR=${sH2.winRate.toFixed(1)}%, NetR=${sH2.totalR.toFixed(2)}R, PF=${sH2.pf.toFixed(2)}`,
  );
  console.log(
    `  Harsh 0.20% Spot : NetR=${s20.totalR.toFixed(2)}R, PF=${s20.pf.toFixed(2)}, p=${s20.pVal.toFixed(4)}\n`,
  );
}

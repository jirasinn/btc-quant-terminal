// 3-Year Multi-Regime BTCUSDT H4 Validation (Bull + Chop + Bear)
// Strictly causal: closed H4 bars, entry at next bar open, SL-first intrabar, 10,000-run Monte Carlo.
import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.resolve('btc-quant-terminal', 'research', 'data');
const h4 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'btcusdt_4h_3y.json'), 'utf8'));
const d1 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'btcusdt_1d_3y.json'), 'utf8'));

function calcEMA(vals, p) {
  const out = new Array(vals.length).fill(null);
  const k = 2 / (p + 1);
  let s = 0;
  for (let i = 0; i < vals.length; i++) {
    if (i < p) { s += vals[i]; if (i === p - 1) out[i] = s / p; }
    else out[i] = vals[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}
function calcSMA(vals, p) {
  const out = new Array(vals.length).fill(null);
  let s = 0;
  for (let i = 0; i < vals.length; i++) {
    s += vals[i];
    if (i >= p) s -= vals[i - p];
    if (i >= p - 1) out[i] = s / p;
  }
  return out;
}
function calcATR(bars, p = 14) {
  const out = new Array(bars.length).fill(null);
  const tr = new Array(bars.length).fill(0);
  for (let i = 0; i < bars.length; i++) {
    if (i === 0) tr[i] = bars[i].high - bars[i].low;
    else {
      const pc = bars[i - 1].close;
      tr[i] = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - pc), Math.abs(bars[i].low - pc));
    }
    if (i === p - 1) {
      let s = 0; for (let j = 0; j < p; j++) s += tr[j];
      out[i] = s / p;
    } else if (i >= p) out[i] = (out[i - 1] * (p - 1) + tr[i]) / p;
  }
  return out;
}

const closes = h4.map((b) => b.close);
const ema20 = calcEMA(closes, 20);
const ema50 = calcEMA(closes, 50);
const atr14 = calcATR(h4, 14);
const d1Ema50 = calcEMA(d1.map((b) => b.close), 50);
const d1Sma200 = calcSMA(d1.map((b) => b.close), 200);

const h4ToD1 = new Array(h4.length).fill(-1);
{
  let dIdx = -1;
  for (let i = 0; i < h4.length; i++) {
    while (dIdx + 1 < d1.length && d1[dIdx + 1].closeTime < h4[i].openTime) dIdx++;
    h4ToD1[i] = dIdx;
  }
}

function donHi(idx, lb) { let hi = -Infinity; for (let j = idx - lb; j < idx; j++) if (h4[j].high > hi) hi = h4[j].high; return hi; }
function donLo(idx, lb) { let lo = Infinity; for (let j = idx - lb; j < idx; j++) if (h4[j].low < lo) lo = h4[j].low; return lo; }

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function simOne(entryIdx, side, riskUsd, trailAtrMult, trailDon, costPct, endIdx) {
  const entry = h4[entryIdx].open;
  let sl = side === 'LONG' ? entry - riskUsd : entry + riskUsd;
  let peak = entry, trough = entry;
  for (let i = entryIdx; i < endIdx; i++) {
    const bar = h4[i];
    if (side === 'LONG') {
      if (bar.open <= sl) return ((bar.open - entry) - entry * costPct) / riskUsd;
      if (bar.low <= sl) return ((sl - entry) - entry * costPct) / riskUsd;
    } else {
      if (bar.open >= sl) return ((entry - bar.open) - entry * costPct) / riskUsd;
      if (bar.high >= sl) return ((entry - sl) - entry * costPct) / riskUsd;
    }
    if (trailAtrMult && atr14[i]) {
      if (side === 'LONG') { peak = Math.max(peak, bar.high); sl = Math.max(sl, peak - trailAtrMult * atr14[i]); }
      else { trough = Math.min(trough, bar.low); sl = Math.min(sl, trough + trailAtrMult * atr14[i]); }
    }
    if (trailDon && i >= trailDon) {
      if (side === 'LONG') sl = Math.max(sl, donLo(i + 1, trailDon));
      else sl = Math.min(sl, donHi(i + 1, trailDon));
    }
  }
  const last = h4[endIdx - 1].close;
  return ((side === 'LONG' ? last - entry : entry - last) - entry * costPct) / riskUsd;
}

function runAll(signalFn, costPct = 0.001) {
  const trades = [];
  let pos = null;
  for (let i = 60; i < h4.length; i++) {
    const bar = h4[i];
    if (pos) {
      let exitPrice = null;
      if (pos.side === 'LONG') {
        if (bar.open <= pos.sl) exitPrice = bar.open;
        else if (bar.low <= pos.sl) exitPrice = pos.sl;
      } else {
        if (bar.open >= pos.sl) exitPrice = bar.open;
        else if (bar.high >= pos.sl) exitPrice = pos.sl;
      }
      if (exitPrice !== null) {
        const raw = pos.side === 'LONG' ? exitPrice - pos.entry : pos.entry - exitPrice;
        trades.push({ ...pos, exitIdx: i, exitTime: bar.openTime, netR: (raw - pos.entry * costPct) / pos.riskUsd });
        pos = null;
      } else {
        if (pos.trailAtrMult && atr14[i]) {
          if (pos.side === 'LONG') { pos.peak = Math.max(pos.peak, bar.high); pos.sl = Math.max(pos.sl, pos.peak - pos.trailAtrMult * atr14[i]); }
          else { pos.trough = Math.min(pos.trough, bar.low); pos.sl = Math.min(pos.sl, pos.trough + pos.trailAtrMult * atr14[i]); }
        }
        if (pos.trailDon && i >= pos.trailDon) {
          if (pos.side === 'LONG') pos.sl = Math.max(pos.sl, donLo(i + 1, pos.trailDon));
          else pos.sl = Math.min(pos.sl, donHi(i + 1, pos.trailDon));
        }
      }
      continue;
    }
    const sig = signalFn(i - 1, i);
    if (!sig) continue;
    const entry = bar.open;
    pos = {
      entryIdx: i, entryTime: bar.openTime, side: sig.side, entry, riskUsd: sig.slDist,
      sl: sig.side === 'LONG' ? entry - sig.slDist : entry + sig.slDist,
      trailAtrMult: sig.trailAtrMult ?? null, trailDon: sig.trailDon ?? null,
      peak: entry, trough: entry,
    };
    let ex = null;
    if (pos.side === 'LONG' && bar.low <= pos.sl) ex = bar.open <= pos.sl ? bar.open : pos.sl;
    if (pos.side === 'SHORT' && bar.high >= pos.sl) ex = bar.open >= pos.sl ? bar.open : pos.sl;
    if (ex !== null) {
      const raw = pos.side === 'LONG' ? ex - pos.entry : pos.entry - ex;
      trades.push({ ...pos, exitIdx: i, exitTime: bar.openTime, netR: (raw - pos.entry * costPct) / pos.riskUsd });
      pos = null;
    } else {
      pos.peak = Math.max(pos.peak, bar.high);
      pos.trough = Math.min(pos.trough, bar.low);
    }
  }
  return trades;
}

function summarize(trades, costPct) {
  const n = trades.length;
  let w = 0, gw = 0, gl = 0, eq = 0, pk = 0, dd = 0;
  const byYear = {};
  for (const t of trades) {
    eq += t.netR;
    if (eq > pk) pk = eq;
    if (pk - eq > dd) dd = pk - eq;
    if (t.netR > 0) { w++; gw += t.netR; } else gl += Math.abs(t.netR);
    const yr = new Date(t.entryTime).getUTCFullYear();
    byYear[yr] = (byYear[yr] ?? 0) + t.netR;
  }
  const pairs = trades.map((t) => [
    t.side === 'LONG' ? t.netR : simOne(t.entryIdx, 'LONG', t.riskUsd, t.trailAtrMult, t.trailDon, costPct, h4.length),
    t.side === 'SHORT' ? t.netR : simOne(t.entryIdx, 'SHORT', t.riskUsd, t.trailAtrMult, t.trailDon, costPct, h4.length),
  ]);
  const rng = mulberry32(20261204);
  let ge = 0;
  for (let k = 0; k < 10000; k++) {
    let r = 0;
    for (let j = 0; j < pairs.length; j++) r += rng() < 0.5 ? pairs[j][0] : pairs[j][1];
    if (r >= eq) ge++;
  }
  return { n, wr: n ? (w / n) * 100 : 0, netR: eq, pf: gl > 0 ? gw / gl : Infinity, dd, p: (ge + 1) / 10001, byYear };
}

const cands = [
  {
    name: 'H4-A: Classic Turtle (Donchian 20 / Exit 10 + 2xATR SL)',
    signalFn: (s) => {
      if (s < 25 || !atr14[s]) return null;
      if (h4[s].close > donHi(s, 20)) return { side: 'LONG', slDist: 2.0 * atr14[s], trailDon: 10 };
      if (h4[s].close < donLo(s, 20)) return { side: 'SHORT', slDist: 2.0 * atr14[s], trailDon: 10 };
      return null;
    },
  },
  {
    name: 'H4-C: EMA20/50 Crossover + Chandelier 3xATR Trail',
    signalFn: (s) => {
      if (s < 55 || !atr14[s] || !ema50[s - 1]) return null;
      if (ema20[s - 1] <= ema50[s - 1] && ema20[s] > ema50[s]) return { side: 'LONG', slDist: 2.0 * atr14[s], trailAtrMult: 3.0 };
      if (ema20[s - 1] >= ema50[s - 1] && ema20[s] < ema50[s]) return { side: 'SHORT', slDist: 2.0 * atr14[s], trailAtrMult: 3.0 };
      return null;
    },
  },
  {
    name: 'H4-D: Donchian 20 + D1 EMA50 Macro + Chandelier 3xATR Trail',
    signalFn: (s, e) => {
      const d = h4ToD1[e];
      if (s < 25 || !atr14[s] || d < 50 || d1Ema50[d] === null) return null;
      const bull = d1[d].close > d1Ema50[d];
      if (bull && h4[s].close > donHi(s, 20)) return { side: 'LONG', slDist: 2.0 * atr14[s], trailAtrMult: 3.0 };
      if (!bull && h4[s].close < donLo(s, 20)) return { side: 'SHORT', slDist: 2.0 * atr14[s], trailAtrMult: 3.0 };
      return null;
    },
  },
  {
    name: 'H4-E: Donchian 20 + D1 EMA50 Macro + Turtle Exit 10',
    signalFn: (s, e) => {
      const d = h4ToD1[e];
      if (s < 25 || !atr14[s] || d < 50 || d1Ema50[d] === null) return null;
      const bull = d1[d].close > d1Ema50[d];
      if (bull && h4[s].close > donHi(s, 20)) return { side: 'LONG', slDist: 2.0 * atr14[s], trailDon: 10 };
      if (!bull && h4[s].close < donLo(s, 20)) return { side: 'SHORT', slDist: 2.0 * atr14[s], trailDon: 10 };
      return null;
    },
  },
  {
    name: 'H4-F: Donchian 20 + D1 SMA200 Macro + Chandelier 3xATR Trail',
    signalFn: (s, e) => {
      const d = h4ToD1[e];
      if (s < 25 || !atr14[s] || d < 200 || d1Sma200[d] === null) return null;
      const bull = d1[d].close > d1Sma200[d];
      if (bull && h4[s].close > donHi(s, 20)) return { side: 'LONG', slDist: 2.0 * atr14[s], trailAtrMult: 3.0 };
      if (!bull && h4[s].close < donLo(s, 20)) return { side: 'SHORT', slDist: 2.0 * atr14[s], trailAtrMult: 3.0 };
      return null;
    },
  },
];

console.log(`3-Year BTCUSDT H4 Window: ${new Date(h4[60].openTime).toISOString().slice(0,10)} -> ${new Date(h4[h4.length-1].openTime).toISOString().slice(0,10)}\n`);
for (const c of cands) {
  const s10 = summarize(runAll(c.signalFn, 0.001), 0.001);
  const s20 = summarize(runAll(c.signalFn, 0.002), 0.002);
  const yrs = Object.entries(s10.byYear).map(([y, r]) => `${y}:${r >= 0 ? '+' : ''}${r.toFixed(1)}R`).join(' | ');
  console.log(`=== ${c.name} ===`);
  console.log(`  3Y (0.10%): Trades=${s10.n}, WR=${s10.wr.toFixed(1)}%, NetR=${s10.netR.toFixed(2)}R, PF=${s10.pf.toFixed(2)}, MaxDD=${s10.dd.toFixed(2)}R, p=${s10.p.toFixed(4)}`);
  console.log(`  By Year   : ${yrs}`);
  console.log(`  0.20% Spot: NetR=${s20.netR.toFixed(2)}R, PF=${s20.pf.toFixed(2)}, p=${s20.p.toFixed(4)}\n`);
}

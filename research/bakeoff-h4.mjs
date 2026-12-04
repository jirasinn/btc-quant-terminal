// Offline H4 Trend-Following & Volatility Breakout Check on the same 365d BTCUSDT dataset
// Strictly causal: closed H4 bars aggregated from our saved H1 bars, filled at next H4 open.
import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.resolve('btc-quant-terminal', 'research', 'data');
const h1 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'btcusdt_1h.json'), 'utf8'));
const d1 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'btcusdt_1d.json'), 'utf8'));

// Aggregate H1 into aligned 4H UTC bars (00, 04, 08, 12, 16, 20 UTC)
const h4 = [];
{
  let cur = null;
  for (const b of h1) {
    const bucket = Math.floor(b.openTime / (4 * 3600 * 1000)) * (4 * 3600 * 1000);
    if (!cur || cur.openTime !== bucket) {
      if (cur && cur.count === 4) h4.push(cur);
      cur = {
        openTime: bucket,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
        closeTime: b.closeTime,
        count: 1,
      };
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
      cur.closeTime = b.closeTime;
      cur.count++;
    }
  }
  if (cur && cur.count === 4) h4.push(cur);
}

function calcEMA(vals, p) {
  const out = new Array(vals.length).fill(null);
  const k = 2 / (p + 1);
  let s = 0;
  for (let i = 0; i < vals.length; i++) {
    if (i < p) {
      s += vals[i];
      if (i === p - 1) out[i] = s / p;
    } else out[i] = vals[i] * k + out[i - 1] * (1 - k);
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
      let s = 0;
      for (let j = 0; j < p; j++) s += tr[j];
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

const h4ToD1 = new Array(h4.length).fill(-1);
{
  let dIdx = -1;
  for (let i = 0; i < h4.length; i++) {
    while (dIdx + 1 < d1.length && d1[dIdx + 1].closeTime < h4[i].openTime) dIdx++;
    h4ToD1[i] = dIdx;
  }
}

function donHi(idx, lb) {
  let hi = -Infinity;
  for (let j = idx - lb; j < idx; j++) if (h4[j].high > hi) hi = h4[j].high;
  return hi;
}
function donLo(idx, lb) {
  let lo = Infinity;
  for (let j = idx - lb; j < idx; j++) if (h4[j].low < lo) lo = h4[j].low;
  return lo;
}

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

function simOne(entryIdx, side, riskUsd, tpDist, trailAtrMult, trailDon, costPct, endIdx) {
  const entry = h4[entryIdx].open;
  let sl = side === 'LONG' ? entry - riskUsd : entry + riskUsd;
  const tp = tpDist ? (side === 'LONG' ? entry + tpDist : entry - tpDist) : null;
  let peak = entry;
  let trough = entry;
  for (let i = entryIdx; i < endIdx; i++) {
    const bar = h4[i];
    if (side === 'LONG') {
      if (bar.open <= sl) return ((bar.open - entry) - entry * costPct) / riskUsd;
      if (tp && bar.open >= tp) return ((bar.open - entry) - entry * costPct) / riskUsd;
      if (bar.low <= sl) return ((sl - entry) - entry * costPct) / riskUsd;
      if (tp && bar.high >= tp) return ((tp - entry) - entry * costPct) / riskUsd;
    } else {
      if (bar.open >= sl) return ((entry - bar.open) - entry * costPct) / riskUsd;
      if (tp && bar.open <= tp) return ((entry - bar.open) - entry * costPct) / riskUsd;
      if (bar.high >= sl) return ((entry - sl) - entry * costPct) / riskUsd;
      if (tp && bar.low <= tp) return ((entry - tp) - entry * costPct) / riskUsd;
    }
    if (trailAtrMult && atr14[i]) {
      if (side === 'LONG') {
        peak = Math.max(peak, bar.high);
        sl = Math.max(sl, peak - trailAtrMult * atr14[i]);
      } else {
        trough = Math.min(trough, bar.low);
        sl = Math.min(sl, trough + trailAtrMult * atr14[i]);
      }
    }
    if (trailDon && i >= trailDon) {
      if (side === 'LONG') sl = Math.max(sl, donLo(i + 1, trailDon));
      else sl = Math.min(sl, donHi(i + 1, trailDon));
    }
  }
  const last = h4[endIdx - 1].close;
  return ((side === 'LONG' ? last - entry : entry - last) - entry * costPct) / riskUsd;
}

function runH4({ name, signalFn, costPct = 0.001, startIdx = 60, endIdx = h4.length }) {
  const trades = [];
  let pos = null;
  const evalExit = (bar, p) => {
    if (p.side === 'LONG') {
      if (bar.open <= p.sl) return { exitPrice: bar.open, reason: 'SL_GAP' };
      if (p.tp && bar.open >= p.tp) return { exitPrice: bar.open, reason: 'TP_GAP' };
      if (bar.low <= p.sl) return { exitPrice: p.sl, reason: 'SL' };
      if (p.tp && bar.high >= p.tp) return { exitPrice: p.tp, reason: 'TP' };
    } else {
      if (bar.open >= p.sl) return { exitPrice: bar.open, reason: 'SL_GAP' };
      if (p.tp && bar.open <= p.tp) return { exitPrice: bar.open, reason: 'TP_GAP' };
      if (bar.high >= p.sl) return { exitPrice: p.sl, reason: 'SL' };
      if (p.tp && bar.low <= p.tp) return { exitPrice: p.tp, reason: 'TP' };
    }
    return null;
  };

  for (let i = startIdx; i < endIdx; i++) {
    const bar = h4[i];
    if (pos) {
      const ex = evalExit(bar, pos);
      if (ex) {
        const raw = pos.side === 'LONG' ? ex.exitPrice - pos.entry : pos.entry - ex.exitPrice;
        trades.push({ ...pos, exitIdx: i, netR: (raw - pos.entry * costPct) / pos.riskUsd });
        pos = null;
      } else {
        if (pos.trailAtrMult && atr14[i]) {
          if (pos.side === 'LONG') {
            pos.peak = Math.max(pos.peak, bar.high);
            pos.sl = Math.max(pos.sl, pos.peak - pos.trailAtrMult * atr14[i]);
          } else {
            pos.trough = Math.min(pos.trough, bar.low);
            pos.sl = Math.min(pos.sl, pos.trough + pos.trailAtrMult * atr14[i]);
          }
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
      entryIdx: i,
      side: sig.side,
      entry,
      riskUsd: sig.slDist,
      sl: sig.side === 'LONG' ? entry - sig.slDist : entry + sig.slDist,
      tp: sig.tpDist ? (sig.side === 'LONG' ? entry + sig.tpDist : entry - sig.tpDist) : null,
      trailAtrMult: sig.trailAtrMult ?? null,
      trailDon: sig.trailDon ?? null,
      peak: entry,
      trough: entry,
    };
    const ex = evalExit(bar, pos);
    if (ex) {
      const raw = pos.side === 'LONG' ? ex.exitPrice - pos.entry : pos.entry - ex.exitPrice;
      trades.push({ ...pos, exitIdx: i, netR: (raw - pos.entry * costPct) / pos.riskUsd });
      pos = null;
    } else {
      pos.peak = Math.max(pos.peak, bar.high);
      pos.trough = Math.min(pos.trough, bar.low);
    }
  }
  return trades;
}

function stats(trades, costPct, endIdx) {
  const n = trades.length;
  if (!n) return { n: 0, wr: 0, netR: 0, pf: 0, dd: 0, p: 1 };
  let w = 0, gw = 0, gl = 0, eq = 0, pk = 0, dd = 0;
  for (const t of trades) {
    eq += t.netR;
    if (eq > pk) pk = eq;
    if (pk - eq > dd) dd = pk - eq;
    if (t.netR > 0) { w++; gw += t.netR; } else gl += Math.abs(t.netR);
  }
  const pairs = trades.map((t) => {
    const tpD = t.tp ? Math.abs(t.tp - t.entry) : null;
    const lR = t.side === 'LONG' ? t.netR : simOne(t.entryIdx, 'LONG', t.riskUsd, tpD, t.trailAtrMult, t.trailDon, costPct, endIdx);
    const sR = t.side === 'SHORT' ? t.netR : simOne(t.entryIdx, 'SHORT', t.riskUsd, tpD, t.trailAtrMult, t.trailDon, costPct, endIdx);
    return [lR, sR];
  });
  const rng = mulberry32(20261204);
  let ge = 0;
  for (let k = 0; k < 10000; k++) {
    let r = 0;
    for (let j = 0; j < pairs.length; j++) r += rng() < 0.5 ? pairs[j][0] : pairs[j][1];
    if (r >= eq) ge++;
  }
  return { n, wr: (w / n) * 100, netR: eq, pf: gl > 0 ? gw / gl : Infinity, dd, p: (ge + 1) / 10001 };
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
    name: 'H4-B: Donchian 20 Breakout + Chandelier 3xATR Trail',
    signalFn: (s) => {
      if (s < 25 || !atr14[s]) return null;
      if (h4[s].close > donHi(s, 20)) return { side: 'LONG', slDist: 2.0 * atr14[s], trailAtrMult: 3.0 };
      if (h4[s].close < donLo(s, 20)) return { side: 'SHORT', slDist: 2.0 * atr14[s], trailAtrMult: 3.0 };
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
];

const mid = Math.floor(h4.length / 2);
console.log(`H4 Bars: ${h4.length} (365d)\n`);
for (const c of cands) {
  const f10 = stats(runH4({ ...c, costPct: 0.001, startIdx: 60, endIdx: h4.length }), 0.001, h4.length);
  const h1s = stats(runH4({ ...c, costPct: 0.001, startIdx: 60, endIdx: mid }), 0.001, mid);
  const h2s = stats(runH4({ ...c, costPct: 0.001, startIdx: mid, endIdx: h4.length }), 0.001, h4.length);
  const f20 = stats(runH4({ ...c, costPct: 0.002, startIdx: 60, endIdx: h4.length }), 0.002, h4.length);
  console.log(`=== ${c.name} ===`);
  console.log(`  Full 365d (0.10%): Trades=${f10.n}, WR=${f10.wr.toFixed(1)}%, NetR=${f10.netR.toFixed(2)}R, PF=${f10.pf.toFixed(2)}, MaxDD=${f10.dd.toFixed(2)}R, p=${f10.p.toFixed(4)}`);
  console.log(`  Half 1: NetR=${h1s.netR.toFixed(2)}R (n=${h1s.n}, PF=${h1s.pf.toFixed(2)}) | Half 2: NetR=${h2s.netR.toFixed(2)}R (n=${h2s.n}, PF=${h2s.pf.toFixed(2)})`);
  console.log(`  Harsh 0.20% Spot : NetR=${f20.netR.toFixed(2)}R, PF=${f20.pf.toFixed(2)}, p=${f20.p.toFixed(4)}\n`);
}

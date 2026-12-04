// Offline Short-Term / Intraday BTCUSDT Strategy Bake-off (15m 180d + 1H 365d)
// Strictly causal: signal on closed bar i-1, fill at bar i open, SL-first, 0.10% round-trip cost, 10,000-run MC.
import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.resolve('btc-quant-terminal', 'research', 'data');
const m15 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'btcusdt_15m_180d.json'), 'utf8'));
const h1 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'btcusdt_1h.json'), 'utf8'));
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
function calcATR(bars, p = 14) {
  const out = new Array(bars.length).fill(null);
  const tr = new Array(bars.length).fill(0);
  for (let i = 0; i < bars.length; i++) {
    if (i === 0) tr[i] = bars[i].high - bars[i].low;
    else {
      const pc = bars[i - 1].close;
      tr[i] = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - pc), Math.abs(bars[i].low - pc));
    }
    if (i === p - 1) { let s = 0; for (let j = 0; j < p; j++) s += tr[j]; out[i] = s / p; }
    else if (i >= p) out[i] = (out[i - 1] * (p - 1) + tr[i]) / p;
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
function donHi(bars, idx, lb) { let hi = -Infinity; for (let j = idx - lb; j < idx; j++) if (bars[j].high > hi) hi = bars[j].high; return hi; }
function donLo(bars, idx, lb) { let lo = Infinity; for (let j = idx - lb; j < idx; j++) if (bars[j].low < lo) lo = bars[j].low; return lo; }

const d1Ema50 = calcEMA(d1.map((b) => b.close), 50);
function mapToD1(bars) {
  const map = new Array(bars.length).fill(-1);
  let dIdx = -1;
  for (let i = 0; i < bars.length; i++) {
    while (dIdx + 1 < d1.length && d1[dIdx + 1].closeTime < bars[i].openTime) dIdx++;
    map[i] = dIdx;
  }
  return map;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function simGeneric(bars, atrArr, signalFn, costPct = 0.001, startIdx = 60) {
  const trades = [];
  let pos = null;

  const evalExit = (bar, p) => {
    if (p.side === 'LONG') {
      if (bar.open <= p.sl) return bar.open;
      if (p.tp && bar.open >= p.tp) return bar.open;
      if (bar.low <= p.sl) return p.sl;
      if (p.tp && bar.high >= p.tp) return p.tp;
    } else {
      if (bar.open >= p.sl) return bar.open;
      if (p.tp && bar.open <= p.tp) return bar.open;
      if (bar.high >= p.sl) return p.sl;
      if (p.tp && bar.low <= p.tp) return p.tp;
    }
    return null;
  };

  for (let i = startIdx; i < bars.length; i++) {
    const bar = bars[i];
    if (pos) {
      const ex = evalExit(bar, pos);
      if (ex !== null) {
        const raw = pos.side === 'LONG' ? ex - pos.entry : pos.entry - ex;
        const cost = ((pos.entry + ex) / 2) * costPct;
        trades.push({ ...pos, exitIdx: i, netR: (raw - cost) / pos.riskUsd, costR: cost / pos.riskUsd });
        pos = null;
      } else {
        pos.barsHeld++;
        if (pos.maxHold && pos.barsHeld >= pos.maxHold) {
          const exP = bar.close;
          const raw = pos.side === 'LONG' ? exP - pos.entry : pos.entry - exP;
          const cost = ((pos.entry + exP) / 2) * costPct;
          trades.push({ ...pos, exitIdx: i, netR: (raw - cost) / pos.riskUsd, costR: cost / pos.riskUsd });
          pos = null;
        } else {
          if (pos.trailDon && i >= pos.trailDon) {
            if (pos.side === 'LONG') pos.sl = Math.max(pos.sl, donLo(bars, i + 1, pos.trailDon));
            else pos.sl = Math.min(pos.sl, donHi(bars, i + 1, pos.trailDon));
          }
          if (pos.trailAtr && atrArr[i]) {
            if (pos.side === 'LONG') {
              pos.peak = Math.max(pos.peak, bar.high);
              pos.sl = Math.max(pos.sl, pos.peak - pos.trailAtr * atrArr[i]);
            } else {
              pos.trough = Math.min(pos.trough, bar.low);
              pos.sl = Math.min(pos.sl, pos.trough + pos.trailAtr * atrArr[i]);
            }
          }
        }
      }
      continue;
    }

    const sig = signalFn(i - 1, i);
    if (!sig || sig.slDist <= 0) continue;
    const entry = bar.open;
    pos = {
      entryIdx: i,
      entryTime: bar.openTime,
      side: sig.side,
      entry,
      riskUsd: sig.slDist,
      sl: sig.side === 'LONG' ? entry - sig.slDist : entry + sig.slDist,
      tp: sig.tpDist ? (sig.side === 'LONG' ? entry + sig.tpDist : entry - sig.tpDist) : null,
      trailDon: sig.trailDon ?? null,
      trailAtr: sig.trailAtr ?? null,
      maxHold: sig.maxHold ?? null,
      peak: entry,
      trough: entry,
      barsHeld: 0,
    };
    const ex = evalExit(bar, pos);
    if (ex !== null) {
      const raw = pos.side === 'LONG' ? ex - pos.entry : pos.entry - ex;
      const cost = ((pos.entry + ex) / 2) * costPct;
      trades.push({ ...pos, exitIdx: i, netR: (raw - cost) / pos.riskUsd, costR: cost / pos.riskUsd });
      pos = null;
    } else {
      pos.barsHeld = 1;
      pos.peak = Math.max(pos.peak, bar.high);
      pos.trough = Math.min(pos.trough, bar.low);
    }
  }
  return trades;
}

function simOne(bars, atrArr, t, side, costPct) {
  const entry = bars[t.entryIdx].open;
  let sl = side === 'LONG' ? entry - t.riskUsd : entry + t.riskUsd;
  const tp = t.tp ? (side === 'LONG' ? entry + Math.abs(t.tp - t.entry) : entry - Math.abs(t.tp - t.entry)) : null;
  let peak = entry, trough = entry, held = 0;
  for (let i = t.entryIdx; i < bars.length; i++) {
    const bar = bars[i];
    let ex = null;
    if (side === 'LONG') {
      if (bar.open <= sl) ex = bar.open;
      else if (tp && bar.open >= tp) ex = bar.open;
      else if (bar.low <= sl) ex = sl;
      else if (tp && bar.high >= tp) ex = tp;
    } else {
      if (bar.open >= sl) ex = bar.open;
      else if (tp && bar.open <= tp) ex = bar.open;
      else if (bar.high >= sl) ex = sl;
      else if (tp && bar.low <= tp) ex = tp;
    }
    if (ex !== null) {
      const raw = side === 'LONG' ? ex - entry : entry - ex;
      return (raw - ((entry + ex) / 2) * costPct) / t.riskUsd;
    }
    held++;
    if (t.maxHold && held >= t.maxHold) {
      const raw = side === 'LONG' ? bar.close - entry : entry - bar.close;
      return (raw - ((entry + bar.close) / 2) * costPct) / t.riskUsd;
    }
    if (t.trailDon && i >= t.trailDon) {
      if (side === 'LONG') sl = Math.max(sl, donLo(bars, i + 1, t.trailDon));
      else sl = Math.min(sl, donHi(bars, i + 1, t.trailDon));
    }
    if (t.trailAtr && atrArr[i]) {
      if (side === 'LONG') { peak = Math.max(peak, bar.high); sl = Math.max(sl, peak - t.trailAtr * atrArr[i]); }
      else { trough = Math.min(trough, bar.low); sl = Math.min(sl, trough + t.trailAtr * atrArr[i]); }
    }
  }
  const last = bars[bars.length - 1].close;
  const raw = side === 'LONG' ? last - entry : entry - last;
  return (raw - ((entry + last) / 2) * costPct) / t.riskUsd;
}

function report(name, bars, atrArr, trades, daysSpan, costPct = 0.001) {
  const n = trades.length;
  if (!n) { console.log(`=== ${name} === NO TRADES\n`); return; }
  let w = 0, gw = 0, gl = 0, eq = 0, pk = 0, dd = 0, totalCostR = 0;
  const midTime = bars[Math.floor(bars.length / 2)].openTime;
  let r1 = 0, n1 = 0, r2 = 0, n2 = 0;
  for (const t of trades) {
    eq += t.netR;
    totalCostR += t.costR;
    if (eq > pk) pk = eq;
    if (pk - eq > dd) dd = pk - eq;
    if (t.netR > 0) { w++; gw += t.netR; } else gl += Math.abs(t.netR);
    if (t.entryTime < midTime) { r1 += t.netR; n1++; } else { r2 += t.netR; n2++; }
  }
  const pairs = trades.map((t) => [
    t.side === 'LONG' ? t.netR : simOne(bars, atrArr, t, 'LONG', costPct),
    t.side === 'SHORT' ? t.netR : simOne(bars, atrArr, t, 'SHORT', costPct),
  ]);
  const rng = mulberry32(20261204);
  let ge = 0;
  for (let k = 0; k < 10000; k++) {
    let r = 0;
    for (let j = 0; j < pairs.length; j++) r += rng() < 0.5 ? pairs[j][0] : pairs[j][1];
    if (r >= eq) ge++;
  }
  const pVal = (ge + 1) / 10001;
  const months = daysSpan / 30;
  console.log(`=== ${name} (${daysSpan}d) ===`);
  console.log(
    `  Trades=${n} (${(n / months).toFixed(1)}/mo) | WR=${((w / n) * 100).toFixed(1)}% | NetR=${eq >= 0 ? '+' : ''}${eq.toFixed(2)}R (${(eq / months).toFixed(2)}R/mo) | PF=${gl > 0 ? (gw / gl).toFixed(2) : 'Inf'} | MaxDD=${dd.toFixed(2)}R | p=${pVal.toFixed(4)}`,
  );
  console.log(
    `  Half1=${r1 >= 0 ? '+' : ''}${r1.toFixed(2)}R (${n1}) | Half2=${r2 >= 0 ? '+' : ''}${r2.toFixed(2)}R (${n2}) | TotalFeeDrag=-${totalCostR.toFixed(1)}R\n`,
  );
}

// --- Prepare 15m indicators ---
const m15Atr = calcATR(m15, 14);
const m15VolSma = calcSMA(m15.map((b) => b.volume), 20);
const m15ToD1 = mapToD1(m15);

// Daily UTC VWAP for 15m
const m15Vwap = new Array(m15.length).fill(null);
{
  let dayKey = -1, pv = 0, vv = 0;
  for (let i = 0; i < m15.length; i++) {
    const dk = Math.floor(m15[i].openTime / 86_400_000);
    if (dk !== dayKey) { dayKey = dk; pv = 0; vv = 0; }
    const typ = (m15[i].high + m15[i].low + m15[i].close) / 3;
    pv += typ * m15[i].volume;
    vv += m15[i].volume;
    m15Vwap[i] = vv > 0 ? pv / vv : m15[i].close;
  }
}

// Precompute daily US Session Opening Range (13:00-14:00 UTC = 4 bars)
const orByDay = new Map();
for (const b of m15) {
  const dt = new Date(b.openTime);
  if (dt.getUTCHours() === 13) {
    const dk = Math.floor(b.openTime / 86_400_000);
    const cur = orByDay.get(dk) ?? { hi: -Infinity, lo: Infinity, count: 0 };
    cur.hi = Math.max(cur.hi, b.high);
    cur.lo = Math.min(cur.lo, b.low);
    cur.count++;
    orByDay.set(dk, cur);
  }
}

// ST1: 15m US Opening Range Breakout (Intraday, closes by 21:00 UTC = max 28 bars)
const orUsedDay = new Set();
report(
  'ST1: 15m US Session ORB (14:00-17:00 UTC) + D1 EMA50 + 2.5R / Same-Day Exit',
  m15, m15Atr,
  simGeneric(m15, m15Atr, (s, e) => {
    const dt = new Date(m15[s].openTime);
    const hr = dt.getUTCHours();
    if (hr < 14 || hr >= 17) return null;
    const dk = Math.floor(m15[s].openTime / 86_400_000);
    if (orUsedDay.has(dk)) return null;
    const or = orByDay.get(dk);
    const atr = m15Atr[s];
    const dIdx = m15ToD1[e];
    if (!or || or.count < 4 || !atr || dIdx < 50 || d1Ema50[dIdx] === null) return null;
    const bull = d1[dIdx].close > d1Ema50[dIdx];
    const slDist = Math.max(1.5 * atr, Math.min(2.5 * atr, or.hi - or.lo));
    if (bull && m15[s].close > or.hi) {
      orUsedDay.add(dk);
      return { side: 'LONG', slDist, tpDist: 2.5 * slDist, maxHold: 28 };
    }
    if (!bull && m15[s].close < or.lo) {
      orUsedDay.add(dk);
      return { side: 'SHORT', slDist, tpDist: 2.5 * slDist, maxHold: 28 };
    }
    return null;
  }),
  180,
);

// ST2: 15m Donchian 32 (8H) + Volume Spike (>1.5x) + D1 EMA50 + Donchian 16 Trail
report(
  'ST2: 15m Donchian 32 (8H) + Vol>1.5x + D1 EMA50 + 16-bar Trail',
  m15, m15Atr,
  simGeneric(m15, m15Atr, (s, e) => {
    if (s < 35 || !m15Atr[s] || !m15VolSma[s]) return null;
    const dIdx = m15ToD1[e];
    if (dIdx < 50 || d1Ema50[dIdx] === null) return null;
    if (m15[s].volume < 1.5 * m15VolSma[s]) return null;
    const bull = d1[dIdx].close > d1Ema50[dIdx];
    if (bull && m15[s].close > donHi(m15, s, 32)) return { side: 'LONG', slDist: 2.0 * m15Atr[s], trailDon: 16 };
    if (!bull && m15[s].close < donLo(m15, s, 32)) return { side: 'SHORT', slDist: 2.0 * m15Atr[s], trailDon: 16 };
    return null;
  }),
  180,
);

// ST3: 15m VWAP Breakout + D1 EMA50 + 3xATR Chandelier Trail
report(
  'ST3: 15m Daily VWAP Breakout + D1 EMA50 + 3xATR Trail',
  m15, m15Atr,
  simGeneric(m15, m15Atr, (s, e) => {
    if (s < 25 || !m15Atr[s] || !m15Vwap[s] || !m15Vwap[s - 1]) return null;
    const dIdx = m15ToD1[e];
    if (dIdx < 50 || d1Ema50[dIdx] === null) return null;
    const bull = d1[dIdx].close > d1Ema50[dIdx];
    const th = 0.5 * m15Atr[s];
    if (bull && m15[s - 1].close <= m15Vwap[s - 1] + th && m15[s].close > m15Vwap[s] + th) {
      return { side: 'LONG', slDist: 2.0 * m15Atr[s], trailAtr: 3.0, maxHold: 48 };
    }
    if (!bull && m15[s - 1].close >= m15Vwap[s - 1] - th && m15[s].close < m15Vwap[s] - th) {
      return { side: 'SHORT', slDist: 2.0 * m15Atr[s], trailAtr: 3.0, maxHold: 48 };
    }
    return null;
  }),
  180,
);

// --- Prepare 1H indicators (365d) ---
const h1Atr = calcATR(h1, 14);
const h1ToD1 = mapToD1(h1);

// ST4: 1H Fast Turtle (Donchian 20/10 + D1 EMA50)
report(
  'ST4: 1H Fast Turtle (Donchian 20/10 + D1 EMA50 + 2xATR SL)',
  h1, h1Atr,
  simGeneric(h1, h1Atr, (s, e) => {
    if (s < 25 || !h1Atr[s]) return null;
    const dIdx = h1ToD1[e];
    if (dIdx < 50 || d1Ema50[dIdx] === null) return null;
    const bull = d1[dIdx].close > d1Ema50[dIdx];
    if (bull && h1[s].close > donHi(h1, s, 20)) return { side: 'LONG', slDist: 2.0 * h1Atr[s], trailDon: 10 };
    if (!bull && h1[s].close < donLo(h1, s, 20)) return { side: 'SHORT', slDist: 2.0 * h1Atr[s], trailDon: 10 };
    return null;
  }),
  365,
);

// ST5: 1H Fast Turtle (Donchian 24/12 + D1 EMA50 + 2.5xATR SL)
report(
  'ST5: 1H Fast Turtle (Donchian 24/12 + D1 EMA50 + 2.5xATR SL)',
  h1, h1Atr,
  simGeneric(h1, h1Atr, (s, e) => {
    if (s < 28 || !h1Atr[s]) return null;
    const dIdx = h1ToD1[e];
    if (dIdx < 50 || d1Ema50[dIdx] === null) return null;
    const bull = d1[dIdx].close > d1Ema50[dIdx];
    if (bull && h1[s].close > donHi(h1, s, 24)) return { side: 'LONG', slDist: 2.5 * h1Atr[s], trailDon: 12 };
    if (!bull && h1[s].close < donLo(h1, s, 24)) return { side: 'SHORT', slDist: 2.5 * h1Atr[s], trailDon: 12 };
    return null;
  }),
  365,
);

// ST6: 1H Turtle (Donchian 36/18 + D1 EMA50 + 2.5xATR SL)
report(
  'ST6: 1H Medium Turtle (Donchian 36/18 + D1 EMA50 + 2.5xATR SL)',
  h1, h1Atr,
  simGeneric(h1, h1Atr, (s, e) => {
    if (s < 40 || !h1Atr[s]) return null;
    const dIdx = h1ToD1[e];
    if (dIdx < 50 || d1Ema50[dIdx] === null) return null;
    const bull = d1[dIdx].close > d1Ema50[dIdx];
    if (bull && h1[s].close > donHi(h1, s, 36)) return { side: 'LONG', slDist: 2.5 * h1Atr[s], trailDon: 18 };
    if (!bull && h1[s].close < donLo(h1, s, 36)) return { side: 'SHORT', slDist: 2.5 * h1Atr[s], trailDon: 18 };
    return null;
  }),
  365,
);

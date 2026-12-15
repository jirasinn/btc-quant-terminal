// Frozen-Rule In-Sample Audits + Out-of-Sample (2019-2023 BTC, ETH, SOL) + Binance Perp & Funding
// Run from btc-quant-terminal root: node research/oos-validate.mjs
// ZERO parameter tuning: H4 Donchian(20/10) + D1 EMA(50) + 2.0*ATR(14) SL frozen throughout.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.resolve(import.meta.dirname, 'data');
const OUT_FILE = path.resolve(import.meta.dirname, 'results.json');
await fs.mkdir(DATA_DIR, { recursive: true });

// Pinned timestamps (ms) so dataset never drifts with wall-clock time
const IS_START = Date.UTC(2023, 11, 15, 0, 0, 0); // 2023-12-15
const IS_END = Date.UTC(2026, 11, 4, 20, 0, 0);   // 2026-12-04 20:00 UTC
const OOS_START = Date.UTC(2019, 0, 1, 0, 0, 0);  // 2019-01-01
const OOS_END = Date.UTC(2023, 10, 30, 23, 59, 59); // 2023-11-30

// reviews#49: every dataset is trimmed to its exact window and checked against a pinned SHA-256 of the
// full rows (OHLCV / funding), so a rerun either reproduces results.json exactly or refuses to run.
// Caches use an `oos-` prefix so other research scripts' files with similar names are never reused.
// After an intentional data/window change, run with --repin and update PINNED_SHA from the printout.
const REPIN = process.argv.includes('--repin');
const INTERVAL_MS = { '4h': 4 * 3600_000, '1d': 86400_000 };
const PINNED_SHA = {
  'btcusdt_4h_3y.json': 'c300cc3c1c20b4c11f4b4afe9bfa605b2b70afb371f566996cf9c681ccb33f8b',
  'btcusdt_1d_3y.json': 'ac03c8d366f75bf8a83307abd0330e05531b6db409fd3cee68cb6baac69de4a0',
  'btcusdt_perp_4h_3y.json': 'e2dc791a214cf174be12fb4a8245cfafeb5a1d32068f588cec719827b5cfd52e',
  'btcusdt_perp_1d_3y.json': '799a25fe4f2008aceb10a46143bac21650245e5049885a70d0f7f077eae4b696',
  'btcusdt_perp_funding_3y.json': '1b176f7132d5a580c3b5e2e3db4a89835a988e45e8090cfa1a1e5986a8520418',
  'btcusdt_4h_2019_2023_oos.json': 'afee5c8b6729c1c9b551c7d0c03a7182a7fb7c01d8d184c6405b30c2d5663b05',
  'btcusdt_1d_2019_2023_oos.json': 'cff74608e9ee341d75cfae6a938d70e6833fde845d045ebd21b1825024d22cfd',
  'ethusdt_4h_3y.json': '3fe30c5546c320da50203ef4c68202b96e1d5aef54519244e05b473fb95c57ad',
  'ethusdt_1d_3y.json': '3ac426632387a71fcfa0385232af31d4878a61909ff2f8e98e80361feec238d5',
  'solusdt_4h_3y.json': '99191173961aad324f2ae05ddad4e19addd7cfe5e48d67c45b9e3c1d130993ef',
  'solusdt_1d_3y.json': 'c956a6f45a8bd2f8e1af9be1a9d499e722880a0208af7cf72422ae1a3992344d',
};
const DATASET_SHA = {};
function verifyPinned(name, rows) {
  const got = crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  DATASET_SHA[name] = got;
  if (PINNED_SHA[name] === got) return;
  if (REPIN) {
    console.error(`[repin] ${name}: ${got}`);
    return;
  }
  throw new Error(`${name}: dataset sha256 ${got} != pinned ${PINNED_SHA[name] ?? '(none)'}; delete research/data/oos-${name} to refetch, or --repin after an intentional change`);
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function loadOrFetchKlines(filename, baseUrl, symbol, interval, startMs, endMs) {
  const file = path.join(DATA_DIR, `oos-${filename}`);
  const iv = INTERVAL_MS[interval];
  const inWindow = (rows) => rows.filter((b) => b.openTime >= startMs && b.openTime <= endMs);
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    const covers =
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed[0].openTime <= startMs + iv &&
      parsed[parsed.length - 1].openTime >= endMs - iv;
    if (covers) {
      const rows = inWindow(parsed);
      verifyPinned(filename, rows);
      return rows;
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes('dataset sha256')) throw e;
    // fetch from Binance
  }

  const out = [];
  let cursor = startMs;
  while (cursor <= endMs) {
    const qs = new URLSearchParams({
      symbol,
      interval,
      startTime: String(cursor),
      endTime: String(endMs),
      limit: '1000',
    });
    const rows = await fetchJson(`${baseUrl}?${qs.toString()}`);
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const r of rows) {
      out.push({
        openTime: Number(r[0]),
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5]),
        closeTime: Number(r[6]),
      });
    }
    const lastOpen = Number(rows[rows.length - 1][0]);
    if (lastOpen <= cursor || rows.length < 1000) break;
    cursor = lastOpen + 1;
    await new Promise((r) => setTimeout(r, 80));
  }

  const map = new Map();
  for (const b of out) map.set(b.openTime, b);
  const sorted = inWindow(Array.from(map.values()).sort((a, b) => a.openTime - b.openTime));
  await fs.writeFile(file, JSON.stringify(sorted));
  verifyPinned(filename, sorted);
  return sorted;
}

async function loadOrFetchFunding(filename, symbol, startMs, endMs) {
  const file = path.join(DATA_DIR, `oos-${filename}`);
  const inWindow = (rows) => rows.filter((x) => x.fundingTime >= startMs && x.fundingTime <= endMs);
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    const covers =
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed[0].fundingTime <= startMs + 8 * 3600_000 &&
      parsed[parsed.length - 1].fundingTime >= endMs - 8 * 3600_000;
    if (covers) {
      const rows = inWindow(parsed);
      verifyPinned(filename, rows);
      return rows;
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes('dataset sha256')) throw e;
    // fetch from Binance fapi
  }

  const out = [];
  let cursor = startMs;
  while (cursor <= endMs) {
    const qs = new URLSearchParams({
      symbol,
      startTime: String(cursor),
      endTime: String(endMs),
      limit: '1000',
    });
    const rows = await fetchJson(`https://fapi.binance.com/fapi/v1/fundingRate?${qs.toString()}`);
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const r of rows) {
      out.push({
        fundingTime: Number(r.fundingTime),
        fundingRate: Number(r.fundingRate),
      });
    }
    const lastTs = Number(rows[rows.length - 1].fundingTime);
    if (lastTs <= cursor || rows.length < 1000) break;
    cursor = lastTs + 1;
    await new Promise((r) => setTimeout(r, 80));
  }

  const map = new Map();
  for (const x of out) map.set(x.fundingTime, x);
  const sorted = inWindow(Array.from(map.values()).sort((a, b) => a.fundingTime - b.fundingTime));
  await fs.writeFile(file, JSON.stringify(sorted));
  verifyPinned(filename, sorted);
  return sorted;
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

function donHi(bars, idx, lb) {
  let hi = -Infinity;
  for (let j = idx - lb; j < idx; j++) if (bars[j].high > hi) hi = bars[j].high;
  return hi;
}
function donLo(bars, idx, lb) {
  let lo = Infinity;
  for (let j = idx - lb; j < idx; j++) if (bars[j].low < lo) lo = bars[j].low;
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

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex').slice(0, 16);
}

// Known differences from the dashboard engine src/trading/replay.util.ts (reviews#76). They are kept
// on purpose so results.json and the README stay reproducible; there is no parity test between the two:
//  - no stop check on the entry bar and no Donchian-10 ratchet at the entry bar's close (replay does both, like live)
//  - costRate 0.001 is used for the "Spot feed" rows, while replay BINANCE_SPOT charges 0.002 round trip
//  - stop slippage is stopSlipRate here; replay uses stopSlippageBps / entrySlippageBps (default 0)
//  - dataset checksums hash only [openTime, close] and are not verified when cached data is loaded
function runFrozenTurtle({
  h4Bars,
  d1Bars,
  evalStartMs,
  evalEndMs,
  costRate = 0.001,
  stopSlipRate = 0,
  fundingRows = null,
  longOnly = false,
}) {
  const atr = calcATR(h4Bars, 14);
  const d1Ema50 = calcEMA(d1Bars.map((b) => b.close), 50);
  const toD1 = new Array(h4Bars.length).fill(-1);
  let di = -1;
  for (let i = 0; i < h4Bars.length; i++) {
    while (di + 1 < d1Bars.length && d1Bars[di + 1].closeTime < h4Bars[i].openTime) di++;
    toD1[i] = di;
  }

  let sIdx = 22;
  while (sIdx < h4Bars.length && h4Bars[sIdx].openTime < evalStartMs) sIdx++;
  let eIdx = h4Bars.length - 1;
  while (eIdx > sIdx && h4Bars[eIdx].openTime > evalEndMs) eIdx--;

  let pos = null;
  let eqR = 0;
  let peakClosedR = 0;
  let maxDdClosedR = 0;
  let peakMtmR = 0;
  let maxDdMtmR = 0;
  let wins = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let fundingTotalR = 0;
  let fundingCount = 0;
  const trades = [];
  const byYear = {};

  const fundingPaidR = (side, entry, riskUsd, openMs, closeMs) => {
    if (!fundingRows || fundingRows.length === 0) return { r: 0, n: 0 };
    let netUsd = 0;
    let n = 0;
    // binary search start
    let lo = 0;
    let hi = fundingRows.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (fundingRows[mid].fundingTime < openMs) lo = mid + 1;
      else hi = mid;
    }
    for (let k = lo; k < fundingRows.length && fundingRows[k].fundingTime <= closeMs; k++) {
      if (fundingRows[k].fundingTime < openMs) continue;
      // Positive fundingRate: LONG pays (+), SHORT receives (-)
      const pay = side === 'LONG' ? entry * fundingRows[k].fundingRate : -entry * fundingRows[k].fundingRate;
      netUsd += pay;
      n++;
    }
    return { r: netUsd / riskUsd, n };
  };

  const closePos = (p, bar, rawExitPrice, stopTriggered) => {
    const slippedExit = stopTriggered
      ? p.side === 'LONG'
        ? rawExitPrice * (1 - stopSlipRate)
        : rawExitPrice * (1 + stopSlipRate)
      : rawExitPrice;
    const rawR =
      (p.side === 'LONG' ? slippedExit - p.entry : p.entry - slippedExit) / p.riskUsd;
    const feeR = (((p.entry + slippedExit) / 2) * costRate) / p.riskUsd;
    const fund = fundingPaidR(p.side, p.entry, p.riskUsd, p.openTime, bar.openTime);
    fundingTotalR += fund.r;
    fundingCount += fund.n;
    const netR = rawR - feeR - fund.r;

    eqR += netR;
    if (eqR > peakClosedR) peakClosedR = eqR;
    if (peakClosedR - eqR > maxDdClosedR) maxDdClosedR = peakClosedR - eqR;
    if (eqR > peakMtmR) peakMtmR = eqR;
    if (peakMtmR - eqR > maxDdMtmR) maxDdMtmR = peakMtmR - eqR;

    if (netR > 0) {
      wins++;
      grossWinR += netR;
    } else if (netR < 0) {
      grossLossR += Math.abs(netR);
    }

    const yr = new Date(bar.openTime).toISOString().slice(0, 4);
    byYear[yr] = Number(((byYear[yr] || 0) + netR).toFixed(2));
    trades.push({ entryIdx: p.entryIdx, side: p.side, riskUsd: p.riskUsd, netR, year: yr });
  };

  for (let i = sIdx; i <= eIdx; i++) {
    const bar = h4Bars[i];
    if (pos) {
      let ex = null;
      if (pos.side === 'LONG') {
        if (bar.open <= pos.sl) ex = bar.open;
        else if (bar.low <= pos.sl) ex = pos.sl;
      } else {
        if (bar.open >= pos.sl) ex = bar.open;
        else if (bar.high >= pos.sl) ex = pos.sl;
      }
      if (ex !== null) {
        closePos(pos, bar, ex, true);
        pos = null;
      } else {
        const worstP = pos.side === 'LONG' ? bar.low : bar.high;
        const bestP = pos.side === 'LONG' ? bar.high : bar.low;
        const worstR = eqR + ((pos.side === 'LONG' ? worstP - pos.entry : pos.entry - worstP) - ((pos.entry + worstP) / 2) * costRate) / pos.riskUsd;
        const bestR = eqR + ((pos.side === 'LONG' ? bestP - pos.entry : pos.entry - bestP) - ((pos.entry + bestP) / 2) * costRate) / pos.riskUsd;
        if (bestR > peakMtmR) peakMtmR = bestR;
        if (peakMtmR - worstR > maxDdMtmR) maxDdMtmR = peakMtmR - worstR;
        if (i >= 10) {
          pos.sl = pos.side === 'LONG' ? Math.max(pos.sl, donLo(h4Bars, i + 1, 10)) : Math.min(pos.sl, donHi(h4Bars, i + 1, 10));
        }
      }
      continue;
    }

    const sig = i - 1;
    if (!atr[sig] || atr[sig] <= 0) continue;
    const hi20 = donHi(h4Bars, sig, 20);
    const lo20 = donLo(h4Bars, sig, 20);
    let side = null;
    if (h4Bars[sig].close > hi20) side = 'LONG';
    else if (h4Bars[sig].close < lo20) side = 'SHORT';
    if (!side || (longOnly && side === 'SHORT')) continue;

    const d = toD1[i];
    if (d < 50 || d1Ema50[d] === null) continue;
    const bull = d1Bars[d].close > d1Ema50[d];
    if (side === 'LONG' && !bull) continue;
    if (side === 'SHORT' && bull) continue;

    const entry = bar.open;
    const riskUsd = 2.0 * atr[sig];
    pos = {
      entryIdx: i,
      openTime: bar.openTime,
      side,
      entry,
      sl: side === 'LONG' ? entry - riskUsd : entry + riskUsd,
      riskUsd,
    };
  }

  // Bootstrap 95% CI on mean R/trade & total R (2,000 samples)
  const rVals = trades.map((t) => t.netR);
  const totalR = rVals.reduce((a, b) => a + b, 0);
  const top5ExclR = [...rVals].sort((a, b) => b - a).slice(5).reduce((a, b) => a + b, 0);
  const rngBoot = mulberry32(20261207);
  const bootTotals = [];
  if (rVals.length > 0) {
    for (let s = 0; s < 2000; s++) {
      let sum = 0;
      for (let k = 0; k < rVals.length; k++) {
        sum += rVals[Math.floor(rngBoot() * rVals.length)];
      }
      bootTotals.push(sum);
    }
    bootTotals.sort((a, b) => a - b);
  }

  // Regime-preserving timing null (2,000 runs)
  const simExitOnly = (idx, side, riskUsd) => {
    const entry = h4Bars[idx].open;
    let sl = side === 'LONG' ? entry - riskUsd : entry + riskUsd;
    for (let k = idx; k <= eIdx; k++) {
      const b = h4Bars[k];
      if (side === 'LONG') {
        if (b.open <= sl) return { r: (b.open - entry - ((entry + b.open) / 2) * costRate) / riskUsd, exitIdx: k };
        if (b.low <= sl) return { r: (sl - entry - ((entry + sl) / 2) * costRate) / riskUsd, exitIdx: k };
        if (k >= 10) sl = Math.max(sl, donLo(h4Bars, k + 1, 10));
      } else {
        if (b.open >= sl) return { r: (entry - b.open - ((entry + b.open) / 2) * costRate) / riskUsd, exitIdx: k };
        if (b.high >= sl) return { r: (entry - sl - ((entry + sl) / 2) * costRate) / riskUsd, exitIdx: k };
        if (k >= 10) sl = Math.min(sl, donHi(h4Bars, k + 1, 10));
      }
    }
    const lc = h4Bars[eIdx].close;
    return { r: ((side === 'LONG' ? lc - entry : entry - lc) - ((entry + lc) / 2) * costRate) / riskUsd, exitIdx: eIdx };
  };

  let regimeNullP = 1;
  let regimeNullMedianR = 0;
  let regimeNullP95R = 0;
  if (trades.length > 0) {
    const candidates = [];
    for (let i = sIdx; i <= eIdx; i++) {
      if (!atr[i - 1] || atr[i - 1] <= 0) continue;
      const d = toD1[i];
      if (d < 50 || d1Ema50[d] === null) continue;
      const side = d1Bars[d].close > d1Ema50[d] ? 'LONG' : 'SHORT';
      if (longOnly && side === 'SHORT') continue;
      const out = simExitOnly(i, side, 2.0 * atr[i - 1]);
      candidates.push({ idx: i, r: out.r, exitIdx: out.exitIdx });
    }
    const rngNull = mulberry32(20261207);
    const nullTotals = [];
    let ge = 0;
    for (let s = 0; s < 2000; s++) {
      let sum = 0;
      let picked = 0;
      let nextFree = -1;
      for (let c = 0; c < candidates.length && picked < trades.length; c++) {
        if (candidates[c].idx <= nextFree) continue;
        const pTake = Math.min(0.95, (trades.length - picked) / Math.max(1, candidates.length - c));
        if (rngNull() < pTake) {
          sum += candidates[c].r;
          picked++;
          nextFree = candidates[c].exitIdx;
        }
      }
      nullTotals.push(sum);
      if (sum >= totalR) ge++;
    }
    nullTotals.sort((a, b) => a - b);
    regimeNullP = Number(((ge + 1) / 2001).toFixed(4));
    regimeNullMedianR = Number(nullTotals[1000].toFixed(2));
    regimeNullP95R = Number(nullTotals[1900].toFixed(2));
  }

  return {
    barsEvaluated: eIdx - sIdx + 1,
    trades: trades.length,
    wins,
    winRatePct: trades.length ? Number(((wins / trades.length) * 100).toFixed(1)) : 0,
    totalR: Number(totalR.toFixed(2)),
    totalRWithoutTop5: Number(top5ExclR.toFixed(2)),
    expectancyR: trades.length ? Number((totalR / trades.length).toFixed(3)) : 0,
    profitFactor: grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : null,
    maxDdClosedR: Number(maxDdClosedR.toFixed(2)),
    maxDdMtmR: Number(maxDdMtmR.toFixed(2)),
    fundingCostR: Number(fundingTotalR.toFixed(2)),
    fundingIntervals: fundingCount,
    bootTotalR95CI: rVals.length
      ? [Number(bootTotals[50].toFixed(2)), Number(bootTotals[1950].toFixed(2))]
      : [0, 0],
    regimeTimingNull: { pValue: regimeNullP, medianR: regimeNullMedianR, p95R: regimeNullP95R },
    byYearR: byYear,
  };
}

// 1. Load datasets (reusing existing 3Y BTC local JSON where identical or fetching pinned windows)
const h4Is = await loadOrFetchKlines(
  'btcusdt_4h_3y.json',
  'https://api.binance.com/api/v3/klines',
  'BTCUSDT',
  '4h',
  IS_START - 30 * 86400_000,
  IS_END,
);
const d1Is = await loadOrFetchKlines(
  'btcusdt_1d_3y.json',
  'https://api.binance.com/api/v3/klines',
  'BTCUSDT',
  '1d',
  IS_START - 90 * 86400_000,
  IS_END,
);

// Buy & hold BTC reference metrics (Calendar 2026 vs Trailing 365d)
const d1Cal2026 = d1Is.filter((b) => b.openTime >= Date.UTC(2026, 0, 1) && b.openTime <= IS_END);
const cal2026RetPct =
  d1Cal2026.length >= 2
    ? Number((((d1Cal2026[d1Cal2026.length - 1].close - d1Cal2026[0].open) / d1Cal2026[0].open) * 100).toFixed(2))
    : null;
const d1Trail365 = d1Is.filter((b) => b.openTime >= IS_END - 365 * 86400_000 && b.openTime <= IS_END);
const trail365RetPct =
  d1Trail365.length >= 2
    ? Number((((d1Trail365[d1Trail365.length - 1].close - d1Trail365[0].open) / d1Trail365[0].open) * 100).toFixed(2))
    : null;

const isBase = runFrozenTurtle({ h4Bars: h4Is, d1Bars: d1Is, evalStartMs: IS_START, evalEndMs: IS_END, costRate: 0.001 });
const isRealisticSpotCost = runFrozenTurtle({ h4Bars: h4Is, d1Bars: d1Is, evalStartMs: IS_START, evalEndMs: IS_END, costRate: 0.002, stopSlipRate: 0.0005 });
// reviews#49: the deployed BINANCE_SPOT mode is LONG-only; report that exact config (Spot 0.20% round trip + 0.05% stop slip).
const isSpotLongOnly = runFrozenTurtle({ h4Bars: h4Is, d1Bars: d1Is, evalStartMs: IS_START, evalEndMs: IS_END, costRate: 0.002, stopSlipRate: 0.0005, longOnly: true });

// 2. Real Binance Futures Perp + Real Historical 8h Funding (2023-12-15 -> 2026-12-04)
const fapiH4 = await loadOrFetchKlines(
  'btcusdt_perp_4h_3y.json',
  'https://fapi.binance.com/fapi/v1/klines',
  'BTCUSDT',
  '4h',
  IS_START - 30 * 86400_000,
  IS_END,
);
const fapiD1 = await loadOrFetchKlines(
  'btcusdt_perp_1d_3y.json',
  'https://fapi.binance.com/fapi/v1/klines',
  'BTCUSDT',
  '1d',
  IS_START - 90 * 86400_000,
  IS_END,
);
const fapiFunding = await loadOrFetchFunding('btcusdt_perp_funding_3y.json', 'BTCUSDT', IS_START, IS_END);
const isPerpWithFunding = runFrozenTurtle({
  h4Bars: fapiH4,
  d1Bars: fapiD1,
  evalStartMs: IS_START,
  evalEndMs: IS_END,
  costRate: 0.001,
  stopSlipRate: 0.0005,
  fundingRows: fapiFunding,
});

// 3. Out-of-Sample BTCUSDT Spot (2019-01-01 -> 2023-11-30) — ZERO tuning!
const h4Oos = await loadOrFetchKlines(
  'btcusdt_4h_2019_2023_oos.json',
  'https://api.binance.com/api/v3/klines',
  'BTCUSDT',
  '4h',
  OOS_START - 30 * 86400_000,
  OOS_END,
);
const d1Oos = await loadOrFetchKlines(
  'btcusdt_1d_2019_2023_oos.json',
  'https://api.binance.com/api/v3/klines',
  'BTCUSDT',
  '1d',
  OOS_START - 90 * 86400_000,
  OOS_END,
);
const oosBtc2019_2023 = runFrozenTurtle({
  h4Bars: h4Oos,
  d1Bars: d1Oos,
  evalStartMs: OOS_START,
  evalEndMs: OOS_END,
  costRate: 0.001,
  stopSlipRate: 0.0005,
});
// reviews#49: deployed Spot LONG-only config on the 2019-2023 out-of-sample window.
const oosBtc2019_2023SpotLongOnly = runFrozenTurtle({
  h4Bars: h4Oos,
  d1Bars: d1Oos,
  evalStartMs: OOS_START,
  evalEndMs: OOS_END,
  costRate: 0.002,
  stopSlipRate: 0.0005,
  longOnly: true,
});

// 4. Cross-Asset ETHUSDT & SOLUSDT (2023-12-15 -> 2026-12-04) — ZERO tuning!
const ethH4 = await loadOrFetchKlines('ethusdt_4h_3y.json', 'https://api.binance.com/api/v3/klines', 'ETHUSDT', '4h', IS_START - 30 * 86400_000, IS_END);
const ethD1 = await loadOrFetchKlines('ethusdt_1d_3y.json', 'https://api.binance.com/api/v3/klines', 'ETHUSDT', '1d', IS_START - 90 * 86400_000, IS_END);
const oosEth = runFrozenTurtle({ h4Bars: ethH4, d1Bars: ethD1, evalStartMs: IS_START, evalEndMs: IS_END, costRate: 0.001, stopSlipRate: 0.0005 });

const solH4 = await loadOrFetchKlines('solusdt_4h_3y.json', 'https://api.binance.com/api/v3/klines', 'SOLUSDT', '4h', IS_START - 30 * 86400_000, IS_END);
const solD1 = await loadOrFetchKlines('solusdt_1d_3y.json', 'https://api.binance.com/api/v3/klines', 'SOLUSDT', '1d', IS_START - 90 * 86400_000, IS_END);
const oosSol = runFrozenTurtle({ h4Bars: solH4, d1Bars: solD1, evalStartMs: IS_START, evalEndMs: IS_END, costRate: 0.001, stopSlipRate: 0.0005 });

const results = {
  generatedAt: new Date().toISOString(),
  reproduceCommand: 'node research/oos-validate.mjs',
  frozenRule: 'H4 Donchian(20/10) + D1 EMA(50) Macro + 2.0*ATR(14) SL (ZERO tuning)',
  windows: {
    inSample: { start: new Date(IS_START).toISOString(), end: new Date(IS_END).toISOString(), calendar2026BtcPct: cal2026RetPct, trailing365dBtcPct: trail365RetPct },
    oos2019_2023: { start: new Date(OOS_START).toISOString(), end: new Date(OOS_END).toISOString() },
  },
  checksums: DATASET_SHA, // sha256 of the full rows of every dataset (see PINNED_SHA)

  inSample_BTC_010pct: isBase,
  inSample_BTC_020pct_stopSlip: isRealisticSpotCost,
  inSample_BTC_SpotLongOnly_020pct_stopSlip: isSpotLongOnly,
  inSample_BTC_Perp_RealFunding: isPerpWithFunding,
  oos_BTC_2019_2023: oosBtc2019_2023,
  oos_BTC_2019_2023_SpotLongOnly_020pct_stopSlip: oosBtc2019_2023SpotLongOnly,
  oos_ETH_3Y: oosEth,
  oos_SOL_3Y: oosSol,
};

await fs.writeFile(OUT_FILE, JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));

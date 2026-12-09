// Reproducible 1m post-stop-breach excursion & whipsaw analysis for BTCUSDT LONG (2023-12-15 -> 2026-12-04).
// Run from btc-quant-terminal root: node research/analyze-1m-stop-breach.mjs
// Uses public Binance Spot GET /api/v3/klines (no API key needed) and frozen H4 Donchian(20/10) + D1 EMA50 + 2xATR.
import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.resolve(import.meta.dirname, 'data');
const GUARD_BPS = 35;
const RESTORE_OFFSET = 0.005;

function parseBars(raw) {
  return raw.map((r) => ({
    time: Number(r[0]),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
  }));
}

function ema(values, period) {
  const k = 2 / (period + 1);
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i === period - 1) out[i] = sum / period;
    else if (i >= period) out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

function atr14(bars) {
  const out = new Array(bars.length).fill(null);
  const trs = bars.map((b, i) => {
    if (i === 0) return b.high - b.low;
    const pc = bars[i - 1].close;
    return Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  });
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    sum += trs[i];
    if (i === 13) out[i] = sum / 14;
    else if (i >= 14) out[i] = (out[i - 1] * 13 + trs[i]) / 14;
  }
  return out;
}

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return sorted[idx];
}

async function fetch1mWindow(startMs, limit = 120) {
  const qs = new URLSearchParams({
    symbol: 'BTCUSDT',
    interval: '1m',
    startTime: String(startMs),
    limit: String(limit),
  });
  const res = await fetch(`https://api.binance.com/api/v3/klines?${qs.toString()}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching 1m klines`);
  return parseBars(await res.json());
}

const [raw4h, raw1d] = await Promise.all([
  fs.readFile(path.join(DATA_DIR, 'btcusdt_4h_3y.json'), 'utf8').then(JSON.parse),
  fs.readFile(path.join(DATA_DIR, 'btcusdt_1d_3y.json'), 'utf8').then(JSON.parse),
]);

const h4 = parseBars(raw4h);
const d1 = parseBars(raw1d);
const d1Ema50 = ema(d1.map((b) => b.close), 50);
const h4Atr = atr14(h4);

function isBullMacro(tMs) {
  let idx = -1;
  for (let i = 0; i < d1.length; i++) {
    if (d1[i].time + 86_400_000 <= tMs) idx = i;
    else break;
  }
  return idx >= 49 && d1Ema50[idx] !== null && d1[idx].close > d1Ema50[idx];
}

const breaches = [];
let pos = null;

for (let i = 21; i < h4.length; i++) {
  const bar = h4[i];
  if (pos) {
    if (bar.low <= pos.sl) {
      breaches.push({ barStartMs: bar.time, sl: pos.sl, entry: pos.entry, slDist: pos.slDist });
      pos = null;
      continue;
    }
    const lo10 = Math.min(...h4.slice(i - 10, i).map((b) => b.low));
    if (lo10 > pos.sl) pos.sl = lo10;
    continue;
  }

  const prev20High = Math.max(...h4.slice(i - 20, i).map((b) => b.high));
  const a = h4Atr[i - 1];
  if (a && bar.close > prev20High && isBullMacro(bar.time + 4 * 3_600_000)) {
    const slDist = 2 * a;
    pos = { entry: bar.close, sl: bar.close - slDist, slDist };
  }
}

const guardFactor = 1 - GUARD_BPS / 10_000;
const mae5 = [];
const mae15 = [];
const mae60 = [];
let whipsaws = 0;

for (const br of breaches) {
  const bars1m = await fetch1mWindow(br.barStartMs, 300);
  const trigIdx = bars1m.findIndex((m) => m.low <= br.sl * guardFactor);
  if (trigIdx < 0) continue;

  const trigBar = bars1m[trigIdx];
  const restoreStop = trigBar.close * (1 - RESTORE_OFFSET);
  const w5 = bars1m.slice(trigIdx, trigIdx + 5);
  const w15 = bars1m.slice(trigIdx, trigIdx + 15);
  const w60 = bars1m.slice(trigIdx, trigIdx + 60);

  const low5 = Math.min(...w5.map((m) => m.low));
  const low15 = Math.min(...w15.map((m) => m.low));
  const low60 = Math.min(...w60.map((m) => m.low));

  mae5.push((low5 - br.sl) / br.slDist);
  mae15.push((low15 - br.sl) / br.slDist);
  mae60.push((low60 - br.sl) / br.slDist);

  const hitRestoreIdx = w60.findIndex((m) => m.low <= restoreStop);
  if (hitRestoreIdx >= 0 && w60.slice(hitRestoreIdx).some((m) => m.high >= br.sl)) {
    whipsaws++;
  }
}

mae5.sort((a, b) => a - b);
mae15.sort((a, b) => a - b);
mae60.sort((a, b) => a - b);

console.log(JSON.stringify({
  totalLongStopBreaches: breaches.length,
  breached35BpsGuardCount: mae60.length,
  mae5mR: { p50: quantile(mae5, 0.5), p90: quantile(mae5, 0.1), min: mae5[0] },
  mae15mR: { p50: quantile(mae15, 0.5), p90: quantile(mae15, 0.1), min: mae15[0] },
  mae60mR: { p50: quantile(mae60, 0.5), p90: quantile(mae60, 0.1), min: mae60[0] },
  whipsawRebound60m: `${whipsaws}/${mae60.length}`,
}, null, 2));

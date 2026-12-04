// 3-Year 1H vs 4H & ฿3,000 Real-Capital Falsification Research
// Strictly causal: closed bar i-1 signal, next bar open fill, 10,000-run seeded MC,
// plus realistic Binance min-notional constraints (Futures 50 USDT ≈ ฿1,700 vs Spot 5 USDT ≈ ฿170).
import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.resolve('btc-quant-terminal', 'research', 'data');
const h1 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'btcusdt_1h_3y.json'), 'utf8'));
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

function donHi(bars, idx, lb) { let hi = -Infinity; for (let j = idx - lb; j < idx; j++) if (bars[j].high > hi) hi = bars[j].high; return hi; }
function donLo(bars, idx, lb) { let lo = Infinity; for (let j = idx - lb; j < idx; j++) if (bars[j].low < lo) lo = bars[j].low; return lo; }

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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

function simOpposite(bars, entryIdx, side, riskUsd, costPct) {
  const entry = bars[entryIdx].open;
  let sl = side === 'LONG' ? entry - riskUsd : entry + riskUsd;
  for (let i = entryIdx; i < bars.length; i++) {
    const bar = bars[i];
    if (side === 'LONG') {
      if (bar.open <= sl) return ((bar.open - entry) - ((entry + bar.open) / 2) * costPct) / riskUsd;
      if (bar.low <= sl) return ((sl - entry) - ((entry + sl) / 2) * costPct) / riskUsd;
      if (i >= 10) sl = Math.max(sl, donLo(bars, i + 1, 10));
    } else {
      if (bar.open >= sl) return ((entry - bar.open) - ((entry + bar.open) / 2) * costPct) / riskUsd;
      if (bar.high >= sl) return ((entry - sl) - ((entry + sl) / 2) * costPct) / riskUsd;
      if (i >= 10) sl = Math.min(sl, donHi(bars, i + 1, 10));
    }
  }
  const last = bars[bars.length - 1].close;
  return ((side === 'LONG' ? last - entry : entry - last) - ((entry + last) / 2) * costPct) / riskUsd;
}

function runScenario({ label, bars, allowShort, costPct, initialBotThb, riskPct, minNotionalThb, startTimeMs }) {
  const atr = calcATR(bars, 14);
  const toD1 = mapToD1(bars);
  let bot = initialBotThb;
  let peak = initialBotThb;
  let maxDdPct = 0;
  let minBot = initialBotThb;
  let pos = null;
  const trades = [];
  let minNotionalOverrides = 0;
  let effRiskSum = 0;

  let startIdx = 60;
  while (startIdx < bars.length && bars[startIdx].openTime < startTimeMs) startIdx++;

  const closePos = (p, bar, exitPrice) => {
    const rawPerBtc = p.side === 'LONG' ? exitPrice - p.entry : p.entry - exitPrice;
    const costPerBtc = ((p.entry + exitPrice) / 2) * costPct;
    const netR = (rawPerBtc - costPerBtc) / p.riskUsd;
    const pnlThb = p.actualRiskThb * netR;
    bot = Math.max(0, bot + pnlThb);
    if (bot > peak) peak = bot;
    if (bot < minBot) minBot = bot;
    const ddPct = peak > 0 ? ((peak - bot) / peak) * 100 : 0;
    if (ddPct > maxDdPct) maxDdPct = ddPct;
    trades.push({ ...p, exitPrice, netR, pnlThb });
  };

  for (let i = startIdx; i < bars.length; i++) {
    const bar = bars[i];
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
        closePos(pos, bar, ex);
        pos = null;
      } else if (i >= 10) {
        if (pos.side === 'LONG') pos.sl = Math.max(pos.sl, donLo(bars, i + 1, 10));
        else pos.sl = Math.min(pos.sl, donHi(bars, i + 1, 10));
      }
      continue;
    }

    if (bot <= 50) continue; // effectively blown for live exchange orders
    const s = i - 1;
    const dIdx = toD1[i];
    if (!atr[s] || dIdx < 50 || d1Ema50[dIdx] === null) continue;
    const bull = d1[dIdx].close > d1Ema50[dIdx];
    let side = null;
    if (bull && bars[s].close > donHi(bars, s, 20)) side = 'LONG';
    else if (allowShort && !bull && bars[s].close < donLo(bars, s, 20)) side = 'SHORT';
    if (!side) continue;

    const entry = bar.open;
    const riskUsd = 2.0 * atr[s];
    const slPct = riskUsd / entry;
    const plannedRiskThb = bot * (riskPct / 100);
    const plannedNotionalThb = plannedRiskThb / slPct;
    let actualNotionalThb = plannedNotionalThb;
    let actualRiskThb = plannedRiskThb;
    if (plannedNotionalThb < minNotionalThb) {
      actualNotionalThb = minNotionalThb;
      actualRiskThb = minNotionalThb * slPct;
      minNotionalOverrides++;
    }
    effRiskSum += (actualRiskThb / bot) * 100;

    pos = {
      entryIdx: i,
      entryTime: bar.openTime,
      side,
      entry,
      riskUsd,
      actualRiskThb,
      sl: side === 'LONG' ? entry - riskUsd : entry + riskUsd,
    };
    if (pos.side === 'LONG' && bar.low <= pos.sl) {
      closePos(pos, bar, bar.open <= pos.sl ? bar.open : pos.sl);
      pos = null;
    } else if (pos.side === 'SHORT' && bar.high >= pos.sl) {
      closePos(pos, bar, bar.open >= pos.sl ? bar.open : pos.sl);
      pos = null;
    }
  }

  // Stats + 10,000-run Direction Randomisation
  let wins = 0, gw = 0, gl = 0, totalR = 0, eqR = 0, pkR = 0, ddR = 0;
  const byYear = {};
  for (const t of trades) {
    totalR += t.netR;
    eqR += t.netR;
    if (eqR > pkR) pkR = eqR;
    if (pkR - eqR > ddR) ddR = pkR - eqR;
    if (t.netR > 0) { wins++; gw += t.netR; } else gl += Math.abs(t.netR);
    const yr = new Date(t.entryTime).getUTCFullYear();
    byYear[yr] = (byYear[yr] ?? 0) + t.netR;
  }
  const pairs = trades.map((t) => [
    t.side === 'LONG' ? t.netR : simOpposite(bars, t.entryIdx, 'LONG', t.riskUsd, costPct),
    t.side === 'SHORT' ? t.netR : simOpposite(bars, t.entryIdx, 'SHORT', t.riskUsd, costPct),
  ]);
  const rng = mulberry32(20261204);
  let ge = 0;
  for (let k = 0; k < 10000; k++) {
    let r = 0;
    for (let j = 0; j < pairs.length; j++) r += rng() < 0.5 ? pairs[j][0] : pairs[j][1];
    if (r >= totalR) ge++;
  }
  const pVal = (ge + 1) / 10001;
  const yrs = Object.entries(byYear).map(([y, r]) => `${y}:${r >= 0 ? '+' : ''}${r.toFixed(1)}R`).join(' | ');
  const avgEffRisk = trades.length ? effRiskSum / trades.length : 0;

  console.log(`=== ${label} ===`);
  console.log(`  Trades=${trades.length} (${(trades.length / 36).toFixed(1)}/mo) | WR=${trades.length ? ((wins / trades.length) * 100).toFixed(1) : 0}% | TotalR=${totalR >= 0 ? '+' : ''}${totalR.toFixed(2)}R | PF=${gl > 0 ? (gw / gl).toFixed(2) : 'Inf'} | MaxDD_R=${ddR.toFixed(2)}R | p=${pVal.toFixed(4)}`);
  console.log(`  By Year: ${yrs}`);
  console.log(`  ฿${initialBotThb} Bot -> Final=฿${bot.toFixed(0)} (${(((bot / initialBotThb) - 1) * 100).toFixed(1)}%) | MinBot=฿${minBot.toFixed(0)} | MaxDD%=${maxDdPct.toFixed(1)}% | MinNotionalForced=${minNotionalOverrides}/${trades.length} (AvgEffRisk=${avgEffRisk.toFixed(2)}%/trade)\n`);
}

// Align exact 3-year window start from h4[60].openTime
const start3y = h4[60].openTime;
console.log(`Aligned 3Y Window: ${new Date(start3y).toISOString().slice(0,10)} -> ${new Date(h4[h4.length-1].openTime).toISOString().slice(0,10)}\n`);

// 1) 4H Futures L+S on ฿3,000 (฿2,000 Bot / ฿1,000 Vault) vs ฿3,000 Bot (100% in Bot)
runScenario({ label: '4H Futures (L+S, 0.10%) · ฿2,000 Bot @ 2% risk (Min ฿1,700)', bars: h4, allowShort: true, costPct: 0.001, initialBotThb: 2000, riskPct: 2, minNotionalThb: 1700, startTimeMs: start3y });
runScenario({ label: '4H Futures (L+S, 0.10%) · ฿3,000 Bot @ 2% risk (Min ฿1,700)', bars: h4, allowShort: true, costPct: 0.001, initialBotThb: 3000, riskPct: 2, minNotionalThb: 1700, startTimeMs: start3y });
runScenario({ label: '4H Futures (L+S, 0.10%) · ฿3,000 Bot @ 3% risk (Min ฿1,700)', bars: h4, allowShort: true, costPct: 0.001, initialBotThb: 3000, riskPct: 3, minNotionalThb: 1700, startTimeMs: start3y });

// 2) 1H Futures L+S over full 3 years!
runScenario({ label: '1H Futures (L+S, 0.10%) · ฿2,000 Bot @ 2% risk (Min ฿1,700)', bars: h1, allowShort: true, costPct: 0.001, initialBotThb: 2000, riskPct: 2, minNotionalThb: 1700, startTimeMs: start3y });
runScenario({ label: '1H Futures (L+S, 0.10%) · ฿3,000 Bot @ 2% risk (Min ฿1,700)', bars: h1, allowShort: true, costPct: 0.001, initialBotThb: 3000, riskPct: 2, minNotionalThb: 1700, startTimeMs: start3y });
runScenario({ label: '1H Futures (L+S, 0.10%) · ฿3,000 Bot @ 3% risk (Min ฿1,700)', bars: h1, allowShort: true, costPct: 0.001, initialBotThb: 3000, riskPct: 3, minNotionalThb: 1700, startTimeMs: start3y });

// 3) Spot Long-Only (0.20%, Min ฿170) on ฿2,000 / ฿3,000
runScenario({ label: '4H Spot (LONG-only, 0.20%) · ฿3,000 Bot @ 2% risk (Min ฿170)', bars: h4, allowShort: false, costPct: 0.002, initialBotThb: 3000, riskPct: 2, minNotionalThb: 170, startTimeMs: start3y });
runScenario({ label: '1H Spot (LONG-only, 0.20%) · ฿3,000 Bot @ 2% risk (Min ฿170)', bars: h1, allowShort: false, costPct: 0.002, initialBotThb: 3000, riskPct: 2, minNotionalThb: 170, startTimeMs: start3y });

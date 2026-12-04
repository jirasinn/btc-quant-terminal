// Fetches 3 years (1095 days) of BTCUSDT 4h + 1300 days of 1d candles for multi-regime validation
import fs from 'node:fs/promises';
import path from 'node:path';

const OUT_DIR = path.resolve('btc-quant-terminal', 'research', 'data');

async function fetchKlines(interval, days) {
  const endTime = Date.now();
  let cursor = endTime - days * 24 * 3600 * 1000;
  const rows = [];
  while (cursor < endTime) {
    const url = `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=${interval}&startTime=${cursor}&endTime=${endTime}&limit=1000`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const batch = await res.json();
    if (!batch.length) break;
    for (const k of batch) {
      rows.push({
        openTime: k[0], open: Number(k[1]), high: Number(k[2]),
        low: Number(k[3]), close: Number(k[4]), volume: Number(k[5]), closeTime: k[6],
      });
    }
    const last = batch[batch.length - 1][0];
    if (last <= cursor || batch.length < 1000) break;
    cursor = last + 1;
  }
  const now = Date.now();
  return rows.filter((r) => r.closeTime < now);
}

await fs.mkdir(OUT_DIR, { recursive: true });
const h4 = await fetchKlines('4h', 1095);
const d1 = await fetchKlines('1d', 1300);
await fs.writeFile(path.join(OUT_DIR, 'btcusdt_4h_3y.json'), JSON.stringify(h4));
await fs.writeFile(path.join(OUT_DIR, 'btcusdt_1d_3y.json'), JSON.stringify(d1));
console.log(`Saved ${h4.length} H4 bars (3y) and ${d1.length} D1 bars.`);

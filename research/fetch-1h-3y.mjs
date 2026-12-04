// Fetches 3 years (1095 days) of BTCUSDT 1h closed candles from Binance public REST API
import fs from 'node:fs/promises';
import path from 'node:path';

const OUT_DIR = path.resolve('btc-quant-terminal', 'research', 'data');
const outFile = path.join(OUT_DIR, 'btcusdt_1h_3y.json');

const endTime = Date.now();
let cursor = endTime - 1095 * 24 * 3600 * 1000;
const rows = [];

while (cursor < endTime) {
  const url = `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1h&startTime=${cursor}&endTime=${endTime}&limit=1000`;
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
const closed = rows.filter((r) => r.closeTime < now);
await fs.mkdir(OUT_DIR, { recursive: true });
await fs.writeFile(outFile, JSON.stringify(closed));
console.log(`Saved ${closed.length} closed 1h bars (3y).`);

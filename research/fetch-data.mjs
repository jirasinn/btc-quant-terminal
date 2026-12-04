// Fetches 365 days of real BTCUSDT 1h and 1d candles from Binance public REST API
// and saves them locally for reproducible offline strategy testing.
import fs from 'node:fs/promises';
import path from 'node:path';

const SYMBOL = 'BTCUSDT';
const OUT_DIR = path.resolve('btc-quant-terminal', 'research', 'data');

async function fetchKlinesPaginated(interval, totalDays) {
  const endTime = Date.now();
  const startTime = endTime - totalDays * 24 * 60 * 60 * 1000;
  let cursor = startTime;
  const rows = [];

  while (cursor < endTime) {
    const url =
      `https://api.binance.com/api/v3/klines?symbol=${SYMBOL}` +
      `&interval=${interval}&startTime=${cursor}&endTime=${endTime}&limit=1000`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Binance HTTP ${res.status} for ${interval}: ${await res.text()}`);
    }
    const batch = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;

    for (const k of batch) {
      rows.push({
        openTime: k[0],
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
        volume: Number(k[5]),
        closeTime: k[6],
      });
    }
    const lastOpen = batch[batch.length - 1][0];
    if (lastOpen <= cursor) break;
    cursor = lastOpen + 1;
    if (batch.length < 1000) break;
  }

  // Drop the final potentially-open candle
  const now = Date.now();
  return rows.filter((r) => r.closeTime < now);
}

await fs.mkdir(OUT_DIR, { recursive: true });
console.log('Fetching BTCUSDT 1h (365 days)...');
const h1 = await fetchKlinesPaginated('1h', 365);
console.log(`Fetched ${h1.length} H1 closed bars.`);

console.log('Fetching BTCUSDT 1d (580 days for D1 SMA200 warmup)...');
const d1 = await fetchKlinesPaginated('1d', 580);
console.log(`Fetched ${d1.length} D1 closed bars.`);

await fs.writeFile(path.join(OUT_DIR, 'btcusdt_1h.json'), JSON.stringify(h1));
await fs.writeFile(path.join(OUT_DIR, 'btcusdt_1d.json'), JSON.stringify(d1));
console.log('Saved to', OUT_DIR);

// Forward-test control band and power table for FORWARD_TEST.md §2 and §7 (reviews#48).
//
// Runs the app's replay engine (src/trading/replay.util.ts) on a pinned BTCUSDT 4h/1d window,
// takes the deployed config's per-trade R list, and bootstraps it (iid, fixed seed).
//
// Reproduce (from the repo root):
//   npx ts-node --transpile-only research/forward-test-band.ts
// Klines are fetched once from the Binance public API and cached in research/data/ (gitignored).
// The script refuses to run if the cached/fetched data does not match the pinned checksums.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CandleBar } from '../src/market/indicators';
import { runBtcHistoricalReplay } from '../src/trading/replay.util';

const DATA_DIR = path.resolve(__dirname, 'data');
// Closed bars only: openTime in [start, END). END = 2026-12-14T00:00:00Z.
const END_SEC = 1797206400;
const PINNED = {
  '4h': { file: 'replay_btcusdt_4h.json', startSec: 1559332800, sha256: 'fdf550f20042068f' },
  '1d': { file: 'replay_btcusdt_1d.json', startSec: 1559347200, sha256: 'cb51f51cb0a9b67c' },
} as const;

function sha256(bars: CandleBar[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(bars.map((b) => [b.time, b.close]))).digest('hex').slice(0, 16);
}

async function fetchKlines(interval: '4h' | '1d', startSec: number): Promise<CandleBar[]> {
  const out: CandleBar[] = [];
  let cursor = startSec * 1000;
  const endMs = END_SEC * 1000 - 1;
  while (cursor <= endMs) {
    const url = `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=${interval}&startTime=${cursor}&endTime=${endMs}&limit=1000`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Binance klines HTTP ${res.status}`);
    const rows = (await res.json()) as Array<[number, string, string, string, string, string]>;
    if (rows.length === 0) break;
    for (const r of rows) {
      out.push({ time: r[0] / 1000, open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] });
    }
    cursor = rows[rows.length - 1][0] + 1;
  }
  return out.filter((b) => b.time >= startSec && b.time < END_SEC);
}

async function load(interval: '4h' | '1d'): Promise<CandleBar[]> {
  const pin = PINNED[interval];
  const file = path.join(DATA_DIR, pin.file);
  let bars: CandleBar[];
  if (fs.existsSync(file)) {
    bars = JSON.parse(fs.readFileSync(file, 'utf8')) as CandleBar[];
  } else {
    bars = await fetchKlines(interval, pin.startSec);
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(bars));
  }
  const got = sha256(bars);
  if (got !== pin.sha256) throw new Error(`${interval} checksum ${got} != pinned ${pin.sha256} (delete ${file} to refetch)`);
  return bars;
}

async function main() {
  const h4 = await load('4h');
  const d1 = await load('1d');
  const base = {
    timeframe: '4h' as const,
    initialVaultThb: 3000,
    initialBotThb: 2000,
    riskPerTradePct: 1,
    skimTriggerPct: 5,
    skimMode: 'HYBRID_50_50' as const,
    maxDrawdownPct: 99, // the band measures the rule, not the CB; a CB stop would truncate the R list
    usdThb: 34,
    costModel: 'BINANCE_SPOT' as const,
    macroGuardEnabled: true,
  };
  const r = runBtcHistoricalReplay(h4, d1, { ...base, days: 2500 } as Parameters<typeof runBtcHistoricalReplay>[2]);
  const R = r.trades.map((t: { rMultiple: number }) => t.rMultiple);
  const n = R.length;
  const mean = R.reduce((a: number, b: number) => a + b, 0) / n;
  const sd = Math.sqrt(R.reduce((a: number, b: number) => a + (b - mean) ** 2, 0) / (n - 1));
  console.log(
    `period ${r.periodStart}..${r.periodEnd} n=${n} mean=${mean.toFixed(3)} sd=${sd.toFixed(3)} perMonth=${(n / (2500 / 30.44)).toFixed(2)} WR=${((R.filter((x: number) => x > 0).length / n) * 100).toFixed(1)}%`,
  );
  let seed = 20261214;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const q = (a: number[], p: number) => {
    const s = [...a].sort((x, y) => x - y);
    return s[Math.min(s.length - 1, Math.floor(p * s.length))];
  };
  function boot(shift: number, N: number, B = 20000) {
    const cum: number[] = [];
    const dd: number[] = [];
    const ls: number[] = [];
    for (let b = 0; b < B; b++) {
      let c = 0, pk = 0, md = 0, st = 0, ms = 0;
      for (let i = 0; i < N; i++) {
        const x = R[Math.floor(rnd() * n)] - shift;
        c += x;
        pk = Math.max(pk, c);
        md = Math.max(md, pk - c);
        st = x <= 0 ? st + 1 : 0;
        ms = Math.max(ms, st);
      }
      cum.push(c);
      dd.push(md);
      ls.push(ms);
    }
    return { cum, dd, ls };
  }
  for (const [label, shift] of [
    [`backtest (+${mean.toFixed(2)}R)`, 0],
    ['haircut +0.15R', mean - 0.15],
    ['zero edge 0R', mean],
  ] as Array<[string, number]>) {
    for (const N of [20, 30, 50, 100]) {
      const b = boot(shift, N);
      console.log(
        `${label} N=${N}: cumR p05=${q(b.cum, 0.05).toFixed(1)} p50=${q(b.cum, 0.5).toFixed(1)} p95=${q(b.cum, 0.95).toFixed(1)} | realizedDD p50=${q(b.dd, 0.5).toFixed(1)} p95=${q(b.dd, 0.95).toFixed(1)} p99=${q(b.dd, 0.99).toFixed(1)} | lossStreak p95=${q(b.ls, 0.95)} | P(cumR<0)=${((b.cum.filter((x) => x < 0).length / b.cum.length) * 100).toFixed(1)}%`,
      );
    }
  }
  for (const N of [50, 100, 150, 200, 300]) {
    const z = boot(mean, N, 8000);
    const h = boot(mean - 0.15, N, 8000);
    const z95 = q(z.cum, 0.95);
    console.log(
      `N=${N}: zero-edge p95=${z95.toFixed(1)} vs +0.15R p50=${q(h.cum, 0.5).toFixed(1)} -> power(+0.15 beats zero p95)=${((h.cum.filter((x) => x > z95).length / h.cum.length) * 100).toFixed(0)}%`,
    );
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

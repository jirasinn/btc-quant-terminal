# BTC Quant Terminal (`BTCUSDT` · Turtle H4 + D1 EMA50 Macro)

Deterministic Bitcoin paper forward-test engine built on NestJS 11, Prisma 6, PostgreSQL 16 (Double-Entry Ledger + DB Triggers), Redis 7, Decimal.js, Socket.IO, and TradingView Lightweight Charts.

> "Textbook 4H Donchian trend-follower. +40R over 3 years in-sample (~+31R after realistic fees, slippage and funding). I tried 17 variants, so I treat that as unvalidated. The edge over simply following the daily trend isn't significant yet (p ≈ 0.06–0.30 under a regime-preserving null). Next step is a frozen-rule out-of-sample test & pre-registered forward test."

## Strategy Rules (Frozen)

- **Macro Filter (`D1 EMA50`):** Strictly from closed Daily bars (`>= 250` bars warmup). Closed Daily close `> EMA50` → LONG only; `< EMA50` → SHORT only (`BINANCE_SPOT` mode enforces LONG-only and `<= 1×` notional).
- **Entry (`H4 Donchian 20`):** Closed 4H bar breaks prior 20-bar High/Low → enters at next bar open (`1H` is marked **Experimental — failed research**).
- **Initial Risk & Exchange Floors:** `2.0 × Wilder ATR(14)` Stop-Loss; quantities are floored down to Binance `stepSize` (`0.001 BTC` Perp / `0.00001 BTC` Spot) and skipped cleanly if below `MIN_NOTIONAL` (`$50` Perp / `$5` Spot).
- **Exit (`H4 Donchian 10 Trailing`):** Trailing stop ratchets on each closed 4H bar; downtime stops are reconciled on boot/reconnect from 1m klines.

## Verified Metrics (`research/results.json`)

Reproduce every number below with exact pinned timestamps (`ZERO` tuning):

```bash
node research/oos-validate.mjs
```

| Dataset / Cost Assumption | Trades | WR | Total R | Excl. Top-5 | PF | Closed DD | MTM DD | Regime-Timing Null `p` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **BTC 3Y In-Sample Spot Feed (`0.10% RT, 0 slip`)** (`2023-12` → `2026-12`) | 131 | 31.3% | +40.07R | **-6.83R** | 1.64 | 7.78R | 12.83R | `0.1029` (median +21.61R) |
| **BTC 3Y In-Sample (`0.20% RT + 0.05% stop slip`)** | 131 | 31.3% | +32.01R | **-14.47R** | 1.47 | 8.96R | 14.51R | `0.1384` (median +16.44R) |
| **BTC 3Y Futures Perp (`fapi` + real 8h funding, `1,120` intervals, `-1.53R`)** | 130 | 30.0% | **+30.94R** | **-11.50R** | 1.48 | 8.13R | 14.75R | `0.2974` (median +23.52R) |
| **BTC 5Y Out-of-Sample (`2019-01` → `2023-11`, `0.10% RT + 0.05% slip`)** | 220 | 34.1% | **+89.88R** | **+14.52R** | 1.79 | 10.36R | 14.33R | **`0.0250`** (median +47.22R) |
| **ETH 3Y Cross-Asset (`2023-12` → `2026-12`, `0.10% RT + 0.05% slip`)** | 144 | 27.8% | +17.64R | -23.94R | 1.23 | 13.63R | 17.33R | `0.6862` (median +25.16R) |
| **SOL 3Y Cross-Asset (`2023-12` → `2026-12`, `0.10% RT + 0.05% slip`)** | 152 | 30.3% | +19.71R | -17.98R | 1.27 | 8.67R | 12.34R | `0.2589` (median +10.83R) |

*Reference benchmark over in-sample window: Calendar 2026 BTC `-39.7%` · Trailing 365d BTC `-42.6%`. Exact year-by-year breakdowns and SHA-256 dataset checksums are saved in [`research/results.json`](./research/results.json).*

## Limitations

- **Multiple-Testing Penalty:** At least 17 core strategy variants (28 rows total) were evaluated before locking the H4 rule ([`research/TRIALS.md`](./research/TRIALS.md)). Under Šidák correction, single-test p-values weaken substantially.
- **In-Sample Selection & Tail Concentration:** Across the 2023–2026 window, the Top-5 winning trades account for `+46.9R` — more than 100% of total net R (excluding them leaves `-6.83R` to `-14.47R`). Missing one major trend turns 3 years negative.
- **Timing Edge Not Proven Over D1 Trend Alone on 3Y Sample:** Under a regime-preserving random-timing null, 3Y BTC (`p = 0.10–0.30`), ETH (`p = 0.69`), and SOL (`p = 0.26`) are indistinguishable from noise; only the 5Y 2019–2023 BTC OOS sample (`220` trades) beat random regime timing (`p = 0.025`, `+14.52R` ex-Top-5).
- **Drawdown Depth:** Mark-to-market intrabar MaxDD reached `12.8R–14.8R` (closed-trade MaxDD `7.8R–10.4R`), with ~30–34% win rates and multi-quarter flat/losing stretches.
- **Venue Minimum Lot Floor:** Binance USD-M Futures (`0.001 BTC` step / `$50` min) rejects small micro-accounts (`<= ฿5,000`) at 1–2% risk; realistic Perp sizing requires ~`฿10,000+` (`2%`) or `฿3,000–฿5,000` on Spot LONG-only.
- **Paper Only / Thai Regulatory Scope:** No live exchange execution OMS is wired yet. See [`FORWARD_TEST.md`](./FORWARD_TEST.md) for pre-registered forward-test exit/go criteria (`N >= 50–100` trades).

## Quick Start (Local PC · Port `3006`)

```bash
npm install
npx prisma generate
npx prisma migrate deploy
npm test
npm run build
npm run start:prod
```

Open: `http://localhost:3006`

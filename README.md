# BTC Quant Terminal (`BTCUSDT` · Turtle H4 + D1 EMA50 Macro)

Personal deterministic Bitcoin paper forward-test engine built on NestJS 11, Prisma 6, PostgreSQL 16 (Double-Entry Ledger + DB Triggers), Redis 7, Decimal.js, Socket.IO, and TradingView Lightweight Charts.

## Strategy: BTC Turtle H4 (20/10) + D1 EMA50 Macro

Validated offline on 3 years of real Binance `BTCUSDT` data (`2023-12-15` → `2026-12-04`, covering Bull 2024, Chop 2025, and Bear −44.7% 2026) via [`research/bakeoff-3y.mjs`](./research/bakeoff-3y.mjs):

- **Macro Filter (`D1 EMA50`):** Closed Daily close > EMA50 → LONG only; < EMA50 → SHORT only.
- **Entry (`H4 Donchian 20`):** Closed 4H bar breaks prior 20-bar High/Low → enters at next bar open (zero intrabar ambiguity; requires live Binance `bookTicker` `hasBook === true`).
- **Initial Risk:** `2.0 × Wilder ATR(14)` Stop-Loss sized strictly to `1%` of Bot Wallet equity.
- **Exit (`H4 Donchian 10 Trailing`):** No fixed TP cap — trailing stop ratchets automatically on each closed 4H bar to let major BTC trends run.
- **3-Year Replay Snapshot (0.10% round-trip cost):** 131 trades · `+40.39R` · PF `1.65` · MaxDD `7.69R` · 10,000-run Random-Direction `p = 0.0057` · positive in 2024 (`+18.5R`), 2025 (`+5.9R`), and 2026 (`+15.8R`).
- **Known Limitations:** 8h perpetual funding rate is not modelled; live paper forward-testing for 2+ weeks is required before considering real capital.

## Quick Start (Local PC · Port `3006`)

```bash
npm install
npx prisma generate
npx prisma migrate deploy
npm run build
npm run start:prod
```

Open: `http://localhost:3006`

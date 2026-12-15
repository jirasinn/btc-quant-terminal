# Live Testnet burn-in ("done" = real run passes, event-based)

Before enabling `BINANCE_LIVE`, prove every critical path on `BINANCE_TESTNET` instead of waiting for the market (owner decision, reviews#24).

1. **Events:** force each path at least twice with small `MANUAL` positions:
   - E1 exchange-side SL fill (before and after the WS tick)
   - E2 manual close
   - E3 trailing ratchet (report if it did not occur within 3 days)
   - E4 `/kill` without flatten (SLs stay)
   - E5 `/kill flatten` with 2 open positions
   - E6 container restart with an OPEN position
   - E7 `/reset-cb` after E4/E5

   After each event: next reconcile `ok`, the position's `exchange_orders` rows in a final status (no `NEW`/`PENDING`/`UNKNOWN` left), no `CLOSING` left, ledger matches fills.
2. **Clean run:** then 3 consecutive days with clean reconcile every cycle, zero false-positive or unexplained CB trips, zero stuck `CLOSING` positions or `PENDING`/`UNKNOWN` orders for more than 1 reconcile cycle.
3. **On failure:** fix through the normal issue → verify → deploy flow, re-run only the events related to the fix, and restart the 3-day count.
4. **Report** in a new `review-round` issue: E1–E7 table (time, position id, result, reconcile after), `exchange_orders` summary (counts by `role`/`status` plus the `EXIT_SELL` `EXPIRED` rate), and the testnet-vs-mainnet price gap at each E1. The owner then decides `BINANCE_LIVE`.

What testnet cannot prove: zero commission, prices and wicks that differ from mainnet, thin liquidity. List these before trusting soak evidence for LIVE.

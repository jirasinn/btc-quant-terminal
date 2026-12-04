-- BTC Quant Terminal: Initial Double-Entry Ledger Schema + Database-Level Guards

CREATE TYPE "Side" AS ENUM ('LONG', 'SHORT');
CREATE TYPE "PositionStatus" AS ENUM ('OPEN', 'CLOSED');
CREATE TYPE "CloseReason" AS ENUM ('MANUAL', 'STOP_LOSS', 'TAKE_PROFIT', 'TRAILING_EXIT', 'TIME_EXIT', 'CIRCUIT_BREAKER');
CREATE TYPE "MarketSession" AS ENUM ('ASIA', 'LONDON', 'NEW_YORK');
CREATE TYPE "SkimMode" AS ENUM ('HYBRID_50_50', 'SKIM_100', 'COMPOUND');
CREATE TYPE "CostModel" AS ENUM ('BINANCE_PERP', 'BINANCE_SPOT');
CREATE TYPE "NotifyChannel" AS ENUM ('LINE_BRIDGE', 'LINE_DIRECT', 'WEBHOOK');
CREATE TYPE "StrategyRule" AS ENUM ('MANUAL', 'TURTLE_H4');
CREATE TYPE "WalletBucket" AS ENUM ('VAULT', 'BOT_FREE', 'BOT_MARGIN', 'MARKET_PNL', 'FEES', 'EXTERNAL');
CREATE TYPE "LedgerEntryType" AS ENUM ('DEPOSIT', 'VAULT_TO_BOT', 'BOT_TO_VAULT', 'PROFIT_SKIM', 'MARGIN_LOCK', 'MARGIN_RELEASE', 'REALIZED_PNL', 'EXECUTION_FEE', 'RESET');

CREATE TABLE "paper_accounts" (
    "id" TEXT NOT NULL DEFAULT 'personal',
    "vault_balance_thb" DECIMAL(18,4) NOT NULL DEFAULT 1000,
    "bot_balance_thb" DECIMAL(18,4) NOT NULL DEFAULT 1000,
    "initial_vault_thb" DECIMAL(18,4) NOT NULL DEFAULT 1000,
    "initial_bot_thb" DECIMAL(18,4) NOT NULL DEFAULT 1000,
    "bot_high_water_mark_thb" DECIMAL(18,4) NOT NULL DEFAULT 1000,
    "bot_peak_equity_thb" DECIMAL(18,4) NOT NULL DEFAULT 1000,
    "skim_trigger_pct" DECIMAL(8,2) NOT NULL DEFAULT 5,
    "skim_mode" "SkimMode" NOT NULL DEFAULT 'HYBRID_50_50',
    "risk_per_trade_pct" DECIMAL(8,2) NOT NULL DEFAULT 1,
    "max_drawdown_pct" DECIMAL(8,2) NOT NULL DEFAULT 15,
    "cost_model" "CostModel" NOT NULL DEFAULT 'BINANCE_PERP',
    "bot_enabled" BOOLEAN NOT NULL DEFAULT true,
    "turtle_enabled" BOOLEAN NOT NULL DEFAULT true,
    "macro_guard_enabled" BOOLEAN NOT NULL DEFAULT true,
    "circuit_breaker_tripped" BOOLEAN NOT NULL DEFAULT false,
    "circuit_breaker_reason" TEXT,
    "notify_channel" "NotifyChannel" NOT NULL DEFAULT 'LINE_BRIDGE',
    "notify_webhook_url" TEXT,
    "line_user_id" TEXT,
    "line_channel_token" TEXT,
    "notify_api_key" TEXT,
    "notify_on_open" BOOLEAN NOT NULL DEFAULT true,
    "notify_on_trail_lock" BOOLEAN NOT NULL DEFAULT true,
    "notify_on_close" BOOLEAN NOT NULL DEFAULT true,
    "notify_on_circuit_breaker" BOOLEAN NOT NULL DEFAULT true,
    "notify_daily_summary" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "paper_accounts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "positions" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL DEFAULT 'personal',
    "symbol" TEXT NOT NULL DEFAULT 'BTCUSDT',
    "rule" "StrategyRule" NOT NULL DEFAULT 'MANUAL',
    "is_simulated" BOOLEAN NOT NULL DEFAULT false,
    "side" "Side" NOT NULL,
    "status" "PositionStatus" NOT NULL DEFAULT 'OPEN',
    "entry_price" DECIMAL(18,8) NOT NULL,
    "quantity" DECIMAL(18,8) NOT NULL,
    "margin_used_thb" DECIMAL(18,4) NOT NULL,
    "initial_risk_usd" DECIMAL(18,6) NOT NULL,
    "initial_risk_thb" DECIMAL(18,4) NOT NULL,
    "fx_rate_at_entry" DECIMAL(10,4) NOT NULL,
    "initial_stop_loss" DECIMAL(18,8),
    "stop_loss" DECIMAL(18,8),
    "take_profit" DECIMAL(18,8),
    "trail_locked" BOOLEAN NOT NULL DEFAULT false,
    "time_exit_at" TIMESTAMP(3),
    "exit_price" DECIMAL(18,8),
    "cost_usd" DECIMAL(18,6),
    "cost_thb" DECIMAL(18,4),
    "realized_pnl_thb" DECIMAL(18,4),
    "realized_pnl_usd" DECIMAL(18,6),
    "r_multiple" DECIMAL(10,4),
    "alt_perp_r_multiple" DECIMAL(10,4),
    "alt_spot_r_multiple" DECIMAL(10,4),
    "cost_model_at_close" "CostModel",
    "close_reason" "CloseReason",
    "session" "MarketSession" NOT NULL,
    "setup_tag" TEXT NOT NULL DEFAULT 'Turtle H4 · Donchian 20/10',
    "entry_note" TEXT,
    "review_note" TEXT,
    "opened_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMP(3),
    CONSTRAINT "positions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ledger_entries" (
    "id" TEXT NOT NULL,
    "journal_id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL DEFAULT 'personal',
    "position_id" TEXT,
    "wallet" "WalletBucket" NOT NULL DEFAULT 'BOT_FREE',
    "type" "LedgerEntryType" NOT NULL,
    "amount_thb" DECIMAL(18,4) NOT NULL,
    "balance_after" DECIMAL(18,4),
    "memo" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "shadow_trades" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL DEFAULT 'personal',
    "source_position_id" TEXT NOT NULL,
    "symbol" TEXT NOT NULL DEFAULT 'BTCUSDT',
    "rule" "StrategyRule" NOT NULL,
    "is_simulated" BOOLEAN NOT NULL DEFAULT false,
    "side" "Side" NOT NULL,
    "status" "PositionStatus" NOT NULL DEFAULT 'OPEN',
    "entry_price" DECIMAL(18,8) NOT NULL,
    "sl_distance_usd" DECIMAL(18,6) NOT NULL,
    "stop_loss" DECIMAL(18,8) NOT NULL,
    "take_profit" DECIMAL(18,8),
    "trail_locked" BOOLEAN NOT NULL DEFAULT false,
    "exit_price" DECIMAL(18,8),
    "r_multiple" DECIMAL(10,4),
    "close_reason" "CloseReason",
    "opened_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMP(3),
    CONSTRAINT "shadow_trades_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "positions_status_symbol_idx" ON "positions"("status", "symbol");
CREATE INDEX "positions_account_id_closed_at_idx" ON "positions"("account_id", "closed_at" DESC);
CREATE INDEX "ledger_entries_account_id_created_at_idx" ON "ledger_entries"("account_id", "created_at" DESC);
CREATE INDEX "ledger_entries_journal_id_idx" ON "ledger_entries"("journal_id");
CREATE UNIQUE INDEX "shadow_trades_source_position_id_key" ON "shadow_trades"("source_position_id");
CREATE INDEX "shadow_trades_status_symbol_idx" ON "shadow_trades"("status", "symbol");
CREATE INDEX "shadow_trades_account_id_closed_at_idx" ON "shadow_trades"("account_id", "closed_at" DESC);

ALTER TABLE "positions" ADD CONSTRAINT "positions_account_id_fkey"
    FOREIGN KEY ("account_id") REFERENCES "paper_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_account_id_fkey"
    FOREIGN KEY ("account_id") REFERENCES "paper_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shadow_trades" ADD CONSTRAINT "shadow_trades_account_id_fkey"
    FOREIGN KEY ("account_id") REFERENCES "paper_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Database-level Double-Entry Guards:
-- 1. Every journal_id must sum to exactly 0 at COMMIT time.
CREATE OR REPLACE FUNCTION ledger_assert_journal_balanced() RETURNS trigger AS $$
DECLARE
  journal_sum NUMERIC;
BEGIN
  SELECT COALESCE(SUM(amount_thb), 0) INTO journal_sum
  FROM ledger_entries
  WHERE journal_id = NEW.journal_id;

  IF journal_sum <> 0 THEN
    RAISE EXCEPTION 'Unbalanced ledger journal % (sum = %)', NEW.journal_id, journal_sum
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_journal_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_assert_journal_balanced();

-- 2. Posted ledger entries are append-only (no UPDATE allowed).
CREATE OR REPLACE FUNCTION ledger_forbid_update() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries are append-only (attempted UPDATE on %)', OLD.id
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_update();

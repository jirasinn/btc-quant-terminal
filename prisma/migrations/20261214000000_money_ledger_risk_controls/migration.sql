-- Money / ledger / risk controls (reviews reviews#52 reviews#53 reviews#62 reviews#63 reviews#70 reviews#71).
-- All changes are additive: nullable columns, a new enum type, one new enum value,
-- and triggers. Existing rows stay valid without a data rewrite.
--
-- Rollback (manual, in this order):
--   DROP TRIGGER IF EXISTS ledger_entries_no_truncate ON ledger_entries;
--   DROP TRIGGER IF EXISTS ledger_entries_no_delete ON ledger_entries;
--   DROP FUNCTION IF EXISTS ledger_forbid_delete();
--   ALTER TABLE "positions" DROP COLUMN IF EXISTS "entry_fee_usd";
--   ALTER TABLE "paper_accounts" DROP COLUMN IF EXISTS "circuit_breaker_kind";
--   DROP TYPE IF EXISTS "CircuitBreakerKind";
--   (PostgreSQL cannot drop the 'BTC_DUST' enum value; it is unused unless a BUY booked dust.)

-- 1. Circuit breaker kind, stored separately from the free-text reason (reviews#63).
CREATE TYPE "CircuitBreakerKind" AS ENUM ('DRAWDOWN', 'OPERATIONAL', 'USER_KILL', 'RECONCILE_MISMATCH');

ALTER TABLE "paper_accounts" ADD COLUMN "circuit_breaker_kind" "CircuitBreakerKind";

-- Backfill accounts that are tripped right now, from the reason text the old code wrote.
UPDATE "paper_accounts"
SET "circuit_breaker_kind" = CASE
    WHEN "circuit_breaker_reason" LIKE 'Drawdown %' THEN 'DRAWDOWN'::"CircuitBreakerKind"
    WHEN "circuit_breaker_reason" LIKE 'Emergency Kill Switch%' THEN 'USER_KILL'::"CircuitBreakerKind"
    ELSE 'OPERATIONAL'::"CircuitBreakerKind"
  END
WHERE "circuit_breaker_tripped" = TRUE AND "circuit_breaker_kind" IS NULL;

-- 2. Untradeable BTC fee dust is tracked in its own ledger bucket instead of hiding in BOT_FREE (reviews#52).
--    The new value is not used inside this migration.
ALTER TYPE "WalletBucket" ADD VALUE IF NOT EXISTS 'BTC_DUST';

-- 3. Actual entry commission (USD) booked when the BUY filled. NULL = legacy position:
--    close books the modelled round-trip cost as before (reviews#52).
ALTER TABLE "positions" ADD COLUMN "entry_fee_usd" DECIMAL(18,6);

-- 4. ledger_entries is append-only for DELETE / TRUNCATE too (reviews#71). The only allowed path is
--    resetAccount (PAPER only), which runs set_config('app.allow_ledger_reset', 'on', true)
--    inside its own transaction. The setting is transaction-local, so it never leaks.
--    Note: deleting a paper_accounts row cascades into ledger_entries and is therefore
--    also refused unless the same setting is on.
CREATE OR REPLACE FUNCTION ledger_forbid_delete() RETURNS trigger AS $$
BEGIN
  IF COALESCE(current_setting('app.allow_ledger_reset', true), '') = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'ledger_entries are append-only (attempted % without app.allow_ledger_reset)', TG_OP
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entries_no_delete
  BEFORE DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_forbid_delete();

CREATE TRIGGER ledger_entries_no_truncate
  BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_forbid_delete();

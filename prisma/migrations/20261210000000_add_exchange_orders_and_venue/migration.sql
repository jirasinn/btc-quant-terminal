-- CreateEnum
CREATE TYPE "ExecutionVenue" AS ENUM ('PAPER', 'BINANCE_TESTNET', 'BINANCE_LIVE');

-- CreateEnum
CREATE TYPE "ExchangeOrderRole" AS ENUM ('ENTRY_BUY', 'INITIAL_SL', 'TRAILING_SL', 'EXIT_SELL', 'RESTORE_SL', 'ORPHAN_SL');

-- CreateEnum
CREATE TYPE "ExchangeOrderStatus" AS ENUM ('PENDING', 'NEW', 'PARTIALLY_FILLED', 'FILLED', 'CANCELED', 'EXPIRED', 'REJECTED', 'UNKNOWN');

-- AlterTable
ALTER TABLE "positions" ADD COLUMN "venue" "ExecutionVenue" NOT NULL DEFAULT 'PAPER';

-- Backfill historical exchange positions from entry_note marker
UPDATE "positions" SET "venue" = 'BINANCE_TESTNET' WHERE "entry_note" LIKE '%[EXEC:BINANCE_TESTNET%';
UPDATE "positions" SET "venue" = 'BINANCE_LIVE' WHERE "entry_note" LIKE '%[EXEC:BINANCE_LIVE%';

-- CreateTable
CREATE TABLE "exchange_orders" (
    "id" TEXT NOT NULL,
    "position_id" TEXT,
    "venue" "ExecutionVenue" NOT NULL,
    "symbol" TEXT NOT NULL DEFAULT 'BTCUSDT',
    "role" "ExchangeOrderRole" NOT NULL,
    "side" TEXT NOT NULL,
    "client_order_id" TEXT NOT NULL,
    "exchange_order_id" TEXT,
    "status" "ExchangeOrderStatus" NOT NULL DEFAULT 'PENDING',
    "orig_qty" DECIMAL(18,8) NOT NULL,
    "executed_qty" DECIMAL(18,8) NOT NULL DEFAULT 0,
    "booked_qty" DECIMAL(18,8) NOT NULL DEFAULT 0,
    "cum_quote" DECIMAL(18,8) NOT NULL DEFAULT 0,
    "commission" DECIMAL(18,8) NOT NULL DEFAULT 0,
    "commission_asset" TEXT,
    "requested_limit" DECIMAL(18,8),
    "ref_price_at_send" DECIMAL(18,8),
    "quote_age_ms" INTEGER,
    "latency_ms" INTEGER,
    "reject_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "exchange_orders_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "positions_venue_status_idx" ON "positions"("venue", "status");

-- CreateIndex
CREATE UNIQUE INDEX "exchange_orders_client_order_id_key" ON "exchange_orders"("client_order_id");

-- CreateIndex
CREATE INDEX "exchange_orders_position_id_role_idx" ON "exchange_orders"("position_id", "role");

-- CreateIndex
CREATE INDEX "exchange_orders_venue_status_idx" ON "exchange_orders"("venue", "status");

-- AddForeignKey
ALTER TABLE "exchange_orders" ADD CONSTRAINT "exchange_orders_position_id_fkey" FOREIGN KEY ("position_id") REFERENCES "positions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "bot_decisions" (
    "id" TEXT NOT NULL,
    "venue" "ExecutionVenue" NOT NULL,
    "timeframe" TEXT NOT NULL,
    "bar_time" TIMESTAMP(3) NOT NULL,
    "evaluated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "macro_regime" TEXT NOT NULL,
    "macro_guard_enabled" BOOLEAN NOT NULL,
    "signal" "Side",
    "outcome" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "detail" TEXT,
    "close_price" DECIMAL(18,8),
    "donchian_high20" DECIMAL(18,8),
    "donchian_low20" DECIMAL(18,8),
    "atr14" DECIMAL(18,8),
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "decision_delay_sec" INTEGER,
    "position_id" TEXT,

    CONSTRAINT "bot_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bot_decisions_bar_time_idx" ON "bot_decisions"("bar_time");

-- CreateIndex
CREATE UNIQUE INDEX "bot_decisions_venue_timeframe_bar_time_key" ON "bot_decisions"("venue", "timeframe", "bar_time");


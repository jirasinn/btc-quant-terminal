-- Add selectable strategy timeframe ('1h' Fast Turtle vs '4h' Steady Turtle)
ALTER TABLE "paper_accounts"
  ADD COLUMN "strategy_timeframe" TEXT NOT NULL DEFAULT '4h';

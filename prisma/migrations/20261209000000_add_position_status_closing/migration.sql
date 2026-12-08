-- Additive migration for P0-6: claim-then-act CLOSING state
ALTER TYPE "PositionStatus" ADD VALUE IF NOT EXISTS 'CLOSING';

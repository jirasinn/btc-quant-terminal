import { CloseReason, Side } from '@prisma/client';
import Decimal from 'decimal.js';

/**
 * Computes unrealized or realized P&L in USD using exact Decimal arithmetic.
 */
export function computePositionPnl(
  side: Side,
  entryPrice: string,
  currentPrice: string,
  quantity: string,
): Decimal {
  const entry = new Decimal(entryPrice);
  const current = new Decimal(currentPrice);
  const qty = new Decimal(quantity);
  const diff = side === 'LONG' ? current.minus(entry) : entry.minus(current);
  return diff.mul(qty);
}

/**
 * Checks whether an incoming Gold price triggers Stop Loss or Take Profit.
 */
export function checkStopTrigger(
  side: Side,
  currentPrice: string,
  stopLoss: string | null,
  takeProfit: string | null,
): CloseReason | null {
  const price = new Decimal(currentPrice);

  if (side === 'LONG') {
    if (stopLoss && price.lte(new Decimal(stopLoss))) return 'STOP_LOSS';
    if (takeProfit && price.gte(new Decimal(takeProfit))) return 'TAKE_PROFIT';
  } else {
    if (stopLoss && price.gte(new Decimal(stopLoss))) return 'STOP_LOSS';
    if (takeProfit && price.lte(new Decimal(takeProfit))) return 'TAKE_PROFIT';
  }
  return null;
}

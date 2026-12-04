import { LedgerEntryType, Prisma, WalletBucket } from '@prisma/client';
import { randomUUID } from 'crypto';
import Decimal from 'decimal.js';

export interface JournalLegInput {
  wallet: WalletBucket;
  type: LedgerEntryType;
  amountThb: Decimal;
  balanceAfter?: Decimal | null;
  memo: string;
}

/**
 * Enforces the fundamental True Double-Entry Accounting Invariant:
 *   SUM(amountThb across all legs in a journal) === 0.0000
 * Throws synchronously before DB write if any rounding/logic bug ever violates conservation.
 */
export function buildBalancedJournalRows(
  accountId: string,
  legs: JournalLegInput[],
  positionId?: string | null,
): Prisma.LedgerEntryCreateManyInput[] {
  if (legs.length < 2) {
    throw new Error('Double-entry journal requires at least 2 legs');
  }

  let sum = new Decimal(0);
  const rounded = legs.map((leg) => {
    const amt = leg.amountThb.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    sum = sum.plus(amt);
    return { ...leg, amt };
  });

  if (!sum.isZero()) {
    throw new Error(`Unbalanced double-entry journal detected (sum=${sum.toFixed(4)} THB)`);
  }

  const journalId = randomUUID();
  return rounded.map((leg) => ({
    journalId,
    accountId,
    positionId: positionId ?? null,
    wallet: leg.wallet,
    type: leg.type,
    amountThb: new Prisma.Decimal(leg.amt.toFixed(4)),
    balanceAfter:
      leg.balanceAfter !== undefined && leg.balanceAfter !== null
        ? new Prisma.Decimal(leg.balanceAfter.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4))
        : null,
    memo: leg.memo,
  }));
}

/**
 * Builds the balanced 4-to-5 leg close journal for a trade:
 *   1. Release Margin:   BOT_MARGIN (-margin), BOT_FREE (+margin)
 *   2. Recognize Gross:  MARKET_PNL (-grossPnl), BOT_FREE (+netPnl), FEES (+cost)
 * Because netPnl = grossPnl - cost:
 *   (-margin) + (+margin) + (-grossPnl) + (+grossPnl - cost) + (+cost) === 0 EXACTLY!
 */
export function buildPositionCloseLegs(params: {
  marginThb: Decimal;
  grossPnlThb: Decimal;
  costThb: Decimal;
  netPnlThb: Decimal;
  botAfterRelease: Decimal;
  botFinalFree: Decimal;
  closeMemo: string;
  releaseMemo: string;
}): JournalLegInput[] {
  const margin = params.marginThb.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const cost = params.costThb.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const net = params.netPnlThb.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  // Derive exact quantized gross so sum === 0.0000 with zero 0.0001 rounding drift
  const grossExact = net.plus(cost);

  const legs: JournalLegInput[] = [
    {
      wallet: 'BOT_MARGIN',
      type: 'MARGIN_RELEASE',
      amountThb: margin.neg(),
      memo: params.releaseMemo,
    },
    {
      wallet: 'BOT_FREE',
      type: 'MARGIN_RELEASE',
      amountThb: margin,
      balanceAfter: params.botAfterRelease,
      memo: params.releaseMemo,
    },
    {
      wallet: 'BOT_FREE',
      type: 'REALIZED_PNL',
      amountThb: net,
      balanceAfter: params.botFinalFree,
      memo: params.closeMemo,
    },
    {
      wallet: 'MARKET_PNL',
      type: 'REALIZED_PNL',
      amountThb: grossExact.neg(),
      memo: `Market counter-leg: ${params.closeMemo}`,
    },
  ];

  if (!cost.isZero()) {
    legs.push({
      wallet: 'FEES',
      type: 'EXECUTION_FEE',
      amountThb: cost,
      memo: `Execution spread/fee: ฿${cost.toFixed(2)}`,
    });
  }

  return legs;
}

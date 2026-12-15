import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CostModel } from '@prisma/client';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { TradingService } from './trading.service';

/**
 * Shadow (opposite-side) trades must pay the same commission as the bot's own trades, and the live
 * analytics must report the real average commission in R (reviews#40 shadow-cost and stats nits).
 */
function makeService(costModel: CostModel, prismaExtra: Record<string, unknown>) {
  const account = { id: 'personal', costModel, createdAt: new Date('2026-12-04T00:00:00Z'), botBalanceThb: '0', vaultBalanceThb: '0' };
  const prisma = {
    paperAccount: { findUnique: jest.fn(async () => account) },
    position: { findMany: jest.fn(async () => []) },
    runtimeState: { findUnique: jest.fn(async () => null), upsert: jest.fn(async ({ create }: any) => create) },
    ...prismaExtra,
  } as unknown as PrismaService;
  const market = { getUsdThb: () => '34.00', getLatest: () => null } as unknown as MarketService;
  return new TradingService(prisma, market, new EventEmitter2());
}

describe('shadow trade commission follows the account cost model', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  // Bot went LONG at 50,000 with a 500 USD stop distance; its shadow is the SHORT with SL 50,500.
  const openShadow = {
    id: 'sh-1',
    side: 'SHORT',
    status: 'OPEN',
    isSimulated: false,
    entryPrice: '50000',
    stopLoss: '50500',
    takeProfit: null,
    slDistanceUsd: '500',
    trailLocked: false,
  };

  it.each([
    // ask 50,600 >= SL: R = (50,000 - 50,600 - 50,300 x rate) / 500
    ['BINANCE_SPOT', '-1.4012'], // cost 100.6
    ['BINANCE_PERP', '-1.3006'], // cost 50.3
  ] as Array<[CostModel, string]>)('live tick close (%s) -> R %s', async (costModel, expectedR) => {
    const updateMany = jest.fn(async () => ({ count: 1 }));
    const svc = makeService(costModel, {
      shadowTrade: { findMany: jest.fn(async () => [openShadow]), updateMany },
    });
    await svc.handleLiveTick({
      symbol: 'BTCUSDT',
      price: '50600',
      bestBid: '50599',
      bestAsk: '50600',
      spreadUsd: '1',
      spreadBps: '0.2',
      hasBook: true,
      usdThb: '34',
      updatedAt: new Date().toISOString(),
    } as any);
    expect(updateMany).toHaveBeenCalledTimes(1);
    const data = (updateMany.mock.calls[0] as any[])[0].data;
    expect(data.closeReason).toBe('STOP_LOSS');
    expect(data.rMultiple.toFixed(4)).toBe(expectedR);
  });

  it.each([
    // SIM bot LONG stopped at its initial SL 49,500; shadow SHORT gains 500: R = (500 - 49,750 x rate) / 500
    ['BINANCE_SPOT', '0.8010'], // cost 99.5
    ['BINANCE_PERP', '0.9005'], // cost 49.75
  ] as Array<[CostModel, string]>)('simulated outcome close (%s) -> R %s', async (costModel, expectedR) => {
    const updateMany = jest.fn(async () => ({ count: 1 }));
    const svc = makeService(costModel, {
      position: {
        findUnique: jest.fn(async () => ({
          id: 'pos-sim',
          status: 'OPEN',
          isSimulated: true,
          side: 'LONG',
          entryPrice: '50000',
          initialStopLoss: '49500',
          takeProfit: null,
        })),
      },
      shadowTrade: {
        findUnique: jest.fn(async () => ({ ...openShadow, isSimulated: true })),
        updateMany,
      },
    });
    (svc as any).closePosition = jest.fn(async () => ({ id: 'pos-sim' }));
    await svc.simulatePositionOutcome('pos-sim', 'STOP_LOSS');
    const data = (updateMany.mock.calls[0] as any[])[0].data;
    expect(data.rMultiple.toFixed(4)).toBe(expectedR);
  });
});

describe('getJournalAndAnalytics avgCostR', () => {
  it('averages commission / initial risk over closed trades that had a risk', async () => {
    const closed = [
      { id: 'p3', rMultiple: '0', costUsd: '5', initialRiskUsd: '0', isSimulated: false }, // no risk: excluded
      { id: 'p2', rMultiple: '-1.3', costUsd: '30', initialRiskUsd: '100', isSimulated: false },
      { id: 'p1', rMultiple: '2.1', costUsd: '10', initialRiskUsd: '100', isSimulated: false },
    ];
    const svc = makeService('BINANCE_SPOT', {
      position: {
        findMany: jest.fn(async () => closed),
        count: jest.fn(async () => closed.length),
        aggregate: jest.fn(async () => ({ _sum: { marginUsedThb: null } })),
      },
      shadowTrade: { findMany: jest.fn(async () => []) },
      ledgerEntry: {
        findMany: jest.fn(async () => []),
        aggregate: jest.fn(async () => ({ _sum: { amountThb: null }, _count: { id: 0 } })),
        groupBy: jest.fn(async () => []),
      },
    });
    const res = await svc.getJournalAndAnalytics('live');
    expect(res.botQuant.avgCostR).toBe(0.2); // (0.30 + 0.10) / 2
    expect(res.botQuant.totalTrades).toBe(3);
  });
});

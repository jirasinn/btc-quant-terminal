import { EventEmitter2 } from '@nestjs/event-emitter';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { TradingService } from './trading.service';

/**
 * Regression guards for the money formulas that size and stop every trade.
 * Numbers mirror the production account (BINANCE_SPOT, 1% risk, ~฿4,912 free bot balance,
 * ATR ~$889 so the 2xATR stop is ~$1,778, USD/THB 34) so a silent formula change turns CI red.
 */

const dec = (v: string) => ({ toString: () => v });

function makeOpenHarness(accountOverrides: Record<string, unknown> = {}, openMarginThb?: string) {
  const openRows = openMarginThb ? [{ marginUsedThb: dec(openMarginThb) }] : [];
  const account = {
    id: 'personal',
    vaultBalanceThb: dec('21.39'),
    botBalanceThb: dec('4912'),
    initialVaultThb: dec('3000'),
    initialBotThb: dec('2000'),
    botHighWaterMarkThb: dec('4978.70'),
    botPeakEquityThb: dec('4978.70'),
    riskPerTradePct: dec('1'),
    skimTriggerPct: dec('5'),
    skimMode: 'HYBRID_50_50',
    maxDrawdownPct: dec('15'),
    costModel: 'BINANCE_SPOT',
    botEnabled: true,
    turtleEnabled: true,
    macroGuardEnabled: true,
    strategyTimeframe: '4h',
    circuitBreakerTripped: false,
    circuitBreakerReason: null,
    createdAt: new Date(),
    ...accountOverrides,
  };
  const created: any[] = [];
  const tx = {
    $queryRaw: jest.fn(async () => []),
    paperAccount: {
      findUniqueOrThrow: jest.fn(async () => account),
      update: jest.fn(async () => account),
    },
    position: {
      findMany: jest.fn(async () => openRows),
      create: jest.fn(async (args: any) => {
        const row = { id: `pos-${created.length + 1}`, ...args.data };
        created.push(row);
        return row;
      }),
    },
    ledgerEntry: { createMany: jest.fn(async () => ({ count: 2 })) },
    shadowTrade: { create: jest.fn(async () => ({ id: 'sh-1' })) },
    positionStopEvent: { create: jest.fn(async ({ data }: any) => data) },
  };
  const prisma = {
    paperAccount: { findUnique: jest.fn(async () => account), update: jest.fn(async () => account) },
    position: {
      aggregate: jest.fn(async () => ({ _sum: { marginUsedThb: null } })),
      findMany: jest.fn(async () => []),
    },
    positionStopEvent: { findMany: jest.fn(async () => []) },
    shadowTrade: { findMany: jest.fn(async () => []) },
    runtimeState: { findUnique: jest.fn(async () => null), upsert: jest.fn(async ({ create }: any) => create) },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  } as unknown as PrismaService;
  const market = {
    getLatest: jest.fn(() => ({ usdThb: '34.00', bestBid: '47600', bestAsk: '47600', hasBook: true })),
    getUsdThb: jest.fn(() => '34.00'),
    isFxStale: jest.fn(() => false),
  } as unknown as MarketService;
  const svc = new TradingService(prisma, market, new EventEmitter2());
  return { svc, created };
}

describe('Risk regression guards: position sizing (reviews#60)', () => {
  const open = (svc: TradingService, slDistanceUsd = 1777.78) =>
    svc.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '47600',
      slDistanceUsd,
      setupTag: 'Turtle 4H Steady · Donchian 20/10',
      entryNote: 'sizing regression',
    });

  it('sizes a production-like SPOT trade at exactly 1% of bot equity (cap not engaged)', async () => {
    const { svc, created } = makeOpenHarness();
    await open(svc);
    expect(created).toHaveLength(1);
    const p = created[0];
    // 1% of ฿4,912 = ฿49.12 -> $1.444706 / $1,777.78 = 0.000812646 BTC -> floored to 0.00001 step
    expect(p.quantity.toString()).toBe('0.00081');
    // Stop sits exactly slDistance below entry
    expect(Number(p.stopLoss.toString())).toBeCloseTo(47600 - 1777.78, 2);
    // Realised risk after flooring = 0.00081 * 1777.78 * 34 = ฿48.96 (never above the 1% budget)
    expect(Number(p.initialRiskThb.toString())).toBeCloseTo(48.96, 1);
    expect(Number(p.initialRiskThb.toString())).toBeLessThanOrEqual(49.12);
    // Notional = 0.00081 * 47,600 * 34 = ฿1,310.90 (1x Spot cap of ฿4,912 not engaged)
    expect(Number(p.marginUsedThb.toString())).toBeCloseTo(1310.9, 0);
  });

  it('scales quantity linearly with riskPerTradePct (2% -> ~2x the 1% size)', async () => {
    const one = makeOpenHarness();
    const two = makeOpenHarness({ riskPerTradePct: dec('2') });
    await open(one.svc);
    await open(two.svc);
    // 2% of ฿4,912 = ฿98.24 -> 0.001625 BTC -> 0.00162
    expect(two.created[0].quantity.toString()).toBe('0.00162');
    expect(one.created[0].quantity.toString()).toBe('0.00081');
  });

  it('halves quantity when the stop distance doubles (risk stays constant in THB)', async () => {
    const near = makeOpenHarness();
    const far = makeOpenHarness();
    await open(near.svc, 1777.78);
    await open(far.svc, 3555.56);
    expect(near.created[0].quantity.toString()).toBe('0.00081');
    // $1.444706 / $3,555.56 = 0.000406 -> floored to 0.00040
    expect(Number(far.created[0].quantity.toString())).toBe(0.0004);
    expect(Number(far.created[0].initialRiskThb.toString())).toBeLessThanOrEqual(49.12);
  });

  it('sizes from bot EQUITY = free + open margin, not free balance alone', async () => {
    const { svc, created } = makeOpenHarness({}, '1000');
    await open(svc);
    // equity ฿5,912 -> 1% = ฿59.12 -> $1.738824 / $1,777.78 = 0.00097809 -> 0.00097 (free-only would give 0.00081)
    expect(created[0].quantity.toString()).toBe('0.00097');
  });

  it('floors (never rounds to nearest) when the sixth decimal is >= 5', async () => {
    const { svc, created } = makeOpenHarness();
    await open(svc, 1478);
    // $1.444706 / $1,478 = 0.00097747 -> floor 0.00097 (nearest would be 0.00098)
    expect(created[0].quantity.toString()).toBe('0.00097');
  });
});

function makeCloseHarness(peakThb: string, maxDdPct = '15', remainingMarginThb?: string) {
  const remRows = remainingMarginThb ? [{ marginUsedThb: dec(remainingMarginThb) }] : [];
  const account = {
    id: 'personal',
    vaultBalanceThb: dec('0'),
    botBalanceThb: dec('700'),
    botPeakEquityThb: dec(peakThb),
    // HWM deliberately differs from the drawdown peak so a wrong peak source is detectable
    botHighWaterMarkThb: dec('900'),
    skimTriggerPct: dec('5'),
    skimMode: 'HYBRID_50_50',
    maxDrawdownPct: dec(maxDdPct),
    costModel: 'BINANCE_PERP',
    circuitBreakerTripped: false,
    notifyOnClose: false,
    notifyOnCircuitBreaker: false,
    createdAt: new Date(),
  };
  const pos = {
    id: 'pos-dd',
    accountId: 'personal',
    symbol: 'BTCUSDT',
    rule: 'TURTLE_H4',
    isSimulated: false,
    side: 'LONG',
    status: 'OPEN',
    venue: 'PAPER',
    entryPrice: dec('90000'),
    quantity: dec('0.01'),
    marginUsedThb: dec('300'),
    initialRiskUsd: dec('10'),
    initialRiskThb: dec('340'),
    stopLoss: dec('89000'),
    trailLocked: false,
  };
  const updates: any[] = [];
  const { svc } = makeOpenHarness();
  (svc as any).prisma.position.findUnique = jest.fn(async () => pos);
  (svc as any).prisma.$transaction = jest.fn(async (fn: any) =>
    fn({
      $queryRaw: jest.fn(async () => []),
      position: {
        findUnique: jest.fn(async () => pos),
        update: jest.fn(async ({ data }: any) => ({ ...pos, ...data })),
        findMany: jest.fn(async () => remRows),
      },
      paperAccount: {
        findUniqueOrThrow: jest.fn(async () => account),
        update: jest.fn(async ({ data }: any) => updates.push(data)),
      },
      ledgerEntry: { createMany: jest.fn(async () => ({ count: 4 })) },
      exchangeOrder: { upsert: jest.fn(async () => ({})) },
    }),
  );
  return { svc, updates };
}

describe('Risk regression guards: drawdown circuit breaker (reviews#61)', () => {
  // Equity after close = 700 free + 300 margin + net PnL (no other open margin). Peak ฿1,000, ceiling 15%.
  it('does NOT trip below the ceiling (exit 89,700 -> equity ~฿867.5, DD ~13.3%) while wallet stays positive', async () => {
    const { svc, updates } = makeCloseHarness('1000');
    await svc.closePosition('pos-dd', 'STOP_LOSS', '89700');
    const last = updates[updates.length - 1];
    expect(Number(last.botBalanceThb.toString())).toBeGreaterThan(850);
    expect(last.circuitBreakerTripped).toBeUndefined();
  });

  it('trips on drawdown alone (exit 89,600 -> equity ~฿833.5, DD ~16.7%) even though the wallet is still positive', async () => {
    const { svc, updates } = makeCloseHarness('1000');
    await svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    const last = updates[updates.length - 1];
    expect(Number(last.botBalanceThb.toString())).toBeGreaterThan(0);
    expect(last.circuitBreakerTripped).toBe(true);
    expect(last.botEnabled).toBe(false);
    expect(String(last.circuitBreakerReason)).toContain('Drawdown');
  });

  it('respects the configured ceiling (same loss with a 20% ceiling does not trip)', async () => {
    const { svc, updates } = makeCloseHarness('1000', '20');
    await svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    expect(updates[updates.length - 1].circuitBreakerTripped).toBeUndefined();
  });
  it('trips exactly AT the ceiling (>=): exit 89,600 -> DD 16.6532%', async () => {
    const at = makeCloseHarness('1000', '16.6532');
    await at.svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    expect(at.updates[at.updates.length - 1].circuitBreakerTripped).toBe(true);
    const above = makeCloseHarness('1000', '16.6533');
    await above.svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    expect(above.updates[above.updates.length - 1].circuitBreakerTripped).toBeUndefined();
  });

  it('measures drawdown on equity incl. remaining open margin (peak ฿1,200, ฿200 still open)', async () => {
    // equity = 833.468 + 200 = 1,033.468 -> DD = 13.88% -> below 15% (free-only basis would be 30.5% and trip)
    const below = makeCloseHarness('1200', '15', '200');
    await below.svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    expect(below.updates[below.updates.length - 1].circuitBreakerTripped).toBeUndefined();
    const above = makeCloseHarness('1200', '13.8', '200');
    await above.svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    expect(above.updates[above.updates.length - 1].circuitBreakerTripped).toBe(true);
  });
});

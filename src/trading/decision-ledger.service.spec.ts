import { Logger } from '@nestjs/common';
import { IS_PUBLIC_KEY } from '../common/api-key.guard';
import { DeadmanService } from '../common/deadman.service';
import { FreshnessModule } from '../health/freshness.module';
import { HealthModule } from '../health/health.module';
import { PrismaService } from '../prisma/prisma.service';
import { DecisionLedgerController } from './decision-ledger.controller';
import { DECISION_RETENTION_DAYS, DecisionInput, DecisionLedgerService } from './decision-ledger.service';
import { ExecutionAdapterService } from './execution.adapter';
import { TradingModule } from './trading.module';

const BAR = Date.UTC(2026, 11, 4, 8, 0, 0) / 1000;

function makePrisma() {
  return {
    botDecision: {
      createMany: jest.fn(async () => ({ count: 1 })),
      updateMany: jest.fn(async () => ({ count: 1 })),
      deleteMany: jest.fn(async () => ({ count: 0 })),
      findMany: jest.fn(async () => []),
    },
    exchangeOrder: { findFirst: jest.fn(async (): Promise<unknown> => null) },
    position: { count: jest.fn(async () => 0) },
    paperAccount: {
      findUnique: jest.fn(async (): Promise<unknown> => ({ botEnabled: true, turtleEnabled: true, circuitBreakerTripped: false })),
    },
  };
}

function makeLedger(prisma = makePrisma(), mode = 'BINANCE_TESTNET') {
  const execution = { getMode: jest.fn(() => mode) } as unknown as ExecutionAdapterService;
  return { prisma, ledger: new DecisionLedgerService(prisma as unknown as PrismaService, execution) };
}

const decision = (over: Partial<DecisionInput> = {}): DecisionInput => ({
  timeframe: '4h',
  barTimeSec: BAR,
  macroRegime: 'BULL',
  macroGuardEnabled: true,
  signal: 'LONG',
  outcome: 'SKIPPED',
  reason: 'IOC_EXPIRED',
  detail: 'ENTRY_BUY eb-1 EXPIRED',
  closePrice: 91_200,
  donchianHigh20: 91_000,
  donchianLow20: 88_000,
  atr14: 850,
  attempts: 1,
  decisionDelaySec: 75,
  positionId: null,
  ...over,
});

describe('DecisionLedgerService: persistent per-bar decision ledger (reviews#64)', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('writes one row keyed by (venue, timeframe, bar time) with skipDuplicates and the current venue', async () => {
    const { prisma, ledger } = makeLedger();
    await expect(ledger.record(decision())).resolves.toBe(true);
    expect(prisma.botDecision.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          venue: 'BINANCE_TESTNET',
          timeframe: '4h',
          barTime: new Date(BAR * 1000),
          macroRegime: 'BULL',
          signal: 'LONG',
          outcome: 'SKIPPED',
          reason: 'IOC_EXPIRED',
          detail: 'ENTRY_BUY eb-1 EXPIRED',
          attempts: 1,
          decisionDelaySec: 75,
        }),
      ],
      skipDuplicates: true,
    });
  });

  it('after a duplicate insert, only a real decision updates, and only a row whose reason is STALE_DATA', async () => {
    const { prisma, ledger } = makeLedger();
    prisma.botDecision.createMany.mockResolvedValue({ count: 0 });

    await ledger.record(decision({ outcome: 'ENTERED', reason: 'ENTERED', positionId: 'pos-1' }));
    expect(prisma.botDecision.updateMany).toHaveBeenCalledTimes(1);
    const arg = prisma.botDecision.updateMany.mock.calls[0] as unknown as [{ where: Record<string, unknown>; data: Record<string, unknown> }];
    expect(arg[0].where).toEqual({ venue: 'BINANCE_TESTNET', timeframe: '4h', barTime: new Date(BAR * 1000), reason: 'STALE_DATA' });
    expect(arg[0].data).toEqual(expect.objectContaining({ reason: 'ENTERED', positionId: 'pos-1' }));

    prisma.botDecision.updateMany.mockClear();
    await ledger.record(decision({ reason: 'STALE_DATA', signal: null }));
    expect(prisma.botDecision.updateMany).not.toHaveBeenCalled();
  });

  it('a DB error is logged and reported as false, never thrown into the bot loop', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { prisma, ledger } = makeLedger();
    prisma.botDecision.createMany.mockRejectedValue(new Error('relation "bot_decisions" does not exist'));
    await expect(ledger.record(decision())).resolves.toBe(false);
    expect(warn).toHaveBeenCalled();
  });

  it(`retention: prunes rows older than ${DECISION_RETENTION_DAYS} days at most once per 24 h (in-process, no cron)`, async () => {
    expect(DECISION_RETENTION_DAYS).toBe(400);
    jest.useFakeTimers().setSystemTime(Date.UTC(2026, 11, 15, 0, 0, 0));
    const { prisma, ledger } = makeLedger();

    await ledger.record(decision());
    expect(prisma.botDecision.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.botDecision.deleteMany).toHaveBeenCalledWith({
      where: { barTime: { lt: new Date(Date.now() - 400 * 86_400_000) } },
    });

    jest.setSystemTime(Date.now() + 23 * 3600_000);
    await ledger.record(decision());
    expect(prisma.botDecision.deleteMany).toHaveBeenCalledTimes(1);

    jest.setSystemTime(Date.now() + 2 * 3600_000);
    await ledger.record(decision());
    expect(prisma.botDecision.deleteMany).toHaveBeenCalledTimes(2);
  });

  it('classifyNullEntry: an EXPIRED / REJECTED ENTRY_BUY sent during the attempt becomes IOC_EXPIRED / ORDER_REJECTED', async () => {
    const { prisma, ledger } = makeLedger();
    const since = Date.UTC(2026, 11, 4, 8, 1, 0);
    prisma.exchangeOrder.findFirst.mockResolvedValueOnce({ clientOrderId: 'eb-1', status: 'EXPIRED', rejectReason: null });
    await expect(ledger.classifyNullEntry(since)).resolves.toEqual({ reason: 'IOC_EXPIRED', detail: 'ENTRY_BUY eb-1 EXPIRED' });
    expect(prisma.exchangeOrder.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venue: 'BINANCE_TESTNET', role: 'ENTRY_BUY', positionId: null, createdAt: { gte: new Date(since) } },
        orderBy: { createdAt: 'desc' },
      }),
    );

    prisma.exchangeOrder.findFirst.mockResolvedValueOnce({ clientOrderId: 'eb-2', status: 'REJECTED', rejectReason: 'LOT_SIZE' });
    await expect(ledger.classifyNullEntry(since)).resolves.toEqual({ reason: 'ORDER_REJECTED', detail: 'ENTRY_BUY eb-2 REJECTED: LOT_SIZE' });
  });

  it('classifyNullEntry without an order row: open bot position -> POSITION_GUARD, paused -> BOT_PAUSED, CB -> CIRCUIT_BREAKER, else VENUE_FILTER', async () => {
    const { prisma, ledger } = makeLedger();
    prisma.position.count.mockResolvedValueOnce(1);
    expect((await ledger.classifyNullEntry(0)).reason).toBe('POSITION_GUARD');

    prisma.paperAccount.findUnique.mockResolvedValueOnce({ botEnabled: false, turtleEnabled: true, circuitBreakerTripped: false });
    expect((await ledger.classifyNullEntry(0)).reason).toBe('BOT_PAUSED');

    prisma.paperAccount.findUnique.mockResolvedValueOnce({ botEnabled: false, turtleEnabled: true, circuitBreakerTripped: true });
    expect((await ledger.classifyNullEntry(0)).reason).toBe('CIRCUIT_BREAKER');

    const venue = await ledger.classifyNullEntry(0);
    expect(venue.reason).toBe('VENUE_FILTER');
    expect(venue.detail).toMatch(/inferred/i);
  });

  it('list returns newest bars first and clamps the limit to 1..500', async () => {
    const { prisma, ledger } = makeLedger();
    await ledger.list(10_000);
    await ledger.list(0);
    expect(prisma.botDecision.findMany.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      { orderBy: { barTime: 'desc' }, take: 500 },
      { orderBy: { barTime: 'desc' }, take: 1 },
    ]);
  });
});

describe('Decision ledger endpoint and module wiring (reviews#64 / reviews#57 / reviews#59)', () => {
  it('GET /api/trading/bot/decisions is not @Public: it stays behind the global API-key guard', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, DecisionLedgerController)).toBeUndefined();
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, DecisionLedgerController.prototype.list)).toBeUndefined();
    expect(Reflect.getMetadata('path', DecisionLedgerController)).toBe('trading/bot/decisions');
  });

  it('the endpoint parses ?limit and defaults to 100', async () => {
    const ledger = { list: jest.fn(async () => []) } as unknown as DecisionLedgerService;
    const ctrl = new DecisionLedgerController(ledger);
    await ctrl.list(undefined);
    await ctrl.list('25');
    await ctrl.list('abc');
    expect((ledger.list as jest.Mock).mock.calls).toEqual([[100], [25], [100]]);
  });

  it('TradingModule provides the ledger and dead-man services; Trading and Health share FreshnessModule', () => {
    const providers = Reflect.getMetadata('providers', TradingModule) as unknown[];
    expect(providers).toEqual(expect.arrayContaining([DecisionLedgerService, DeadmanService]));
    expect(Reflect.getMetadata('controllers', TradingModule)).toEqual(expect.arrayContaining([DecisionLedgerController]));
    expect(Reflect.getMetadata('imports', TradingModule)).toEqual(expect.arrayContaining([FreshnessModule]));
    expect(Reflect.getMetadata('imports', HealthModule)).toEqual(expect.arrayContaining([FreshnessModule]));
  });
});

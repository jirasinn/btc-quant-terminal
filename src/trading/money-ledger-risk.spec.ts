/**
 * Money / ledger / risk controls — behaviour tests for
 * jirasinn/btc-quant-terminal-reviews#52 reviews#53 reviews#62 reviews#63 reviews#70 reviews#71.
 *
 * This file only uses the public TradingService / ExecutionAdapterService surface (new methods are
 * reached through `as any`), so it also compiles against the code before the change: every test
 * below fails there (verified by running it against the baseline sources).
 */
import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import Decimal from 'decimal.js';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { BotService } from './bot.service';
import { ExecutionAdapterService } from './execution.adapter';
import { TradingService } from './trading.service';

type Row = Record<string, any>;

function dec(v: unknown): Decimal {
  return new Decimal(v === null || v === undefined ? '0' : (v as { toString(): string }).toString());
}

function matchWhere(row: Row, where?: Row): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Decimal)) {
      if ('in' in v && Array.isArray(v.in)) {
        if (!v.in.includes(row[k])) return false;
        continue;
      }
      if ('not' in v) {
        if (row[k] === v.not) return false;
        continue;
      }
      if ('startsWith' in v) {
        if (!String(row[k] ?? '').startsWith(v.startsWith)) return false;
        continue;
      }
      continue;
    }
    if (row[k] !== v) return false;
  }
  return true;
}

const baseAccount: Row = {
  id: 'personal',
  vaultBalanceThb: new Decimal('1000'),
  botBalanceThb: new Decimal('10000'),
  initialVaultThb: new Decimal('1000'),
  initialBotThb: new Decimal('10000'),
  botHighWaterMarkThb: new Decimal('10000'),
  botPeakEquityThb: new Decimal('10000'),
  skimTriggerPct: new Decimal('5'),
  skimMode: 'HYBRID_50_50',
  riskPerTradePct: new Decimal('1'),
  maxDrawdownPct: new Decimal('15'),
  costModel: 'BINANCE_SPOT',
  botEnabled: true,
  turtleEnabled: true,
  macroGuardEnabled: true,
  strategyTimeframe: '4h',
  circuitBreakerTripped: false,
  circuitBreakerReason: null,
  circuitBreakerKind: null,
  notifyOnOpen: false,
  notifyOnTrailLock: false,
  notifyOnClose: false,
  notifyOnCircuitBreaker: true,
  notifyDailySummary: false,
  notifyChannel: 'WEBHOOK',
  notifyWebhookUrl: 'https://example.com/hook',
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
};

/** Stateful in-memory Prisma fake; `$transaction` runs the callback against the same store. */
function makeFakePrisma(opts?: { acc?: Row; positions?: Row[]; exchangeOrders?: Row[]; ledgerRows?: Row[] }) {
  let acc: Row = { ...baseAccount, ...(opts?.acc ?? {}) };
  const positions: Row[] = (opts?.positions ?? []).map((p) => ({ ...p }));
  const exchangeOrders: Row[] = (opts?.exchangeOrders ?? []).map((o) => ({
    bookedQty: new Decimal(0),
    executedQty: new Decimal(0),
    cumQuote: new Decimal(0),
    commission: new Decimal(0),
    createdAt: new Date(),
    ...o,
  }));
  const ledgerRows: Row[] = (opts?.ledgerRows ?? []).map((r) => ({ ...r }));
  const stopEvents: Row[] = [];
  const accountUpdates: Row[] = [];

  const exchangeOrder: any = {
    findMany: jest.fn(async (a?: { where?: Row }) => exchangeOrders.filter((o) => matchWhere(o, a?.where)).map((o) => ({ ...o }))),
    findFirst: jest.fn(async (a?: { where?: Row }) => exchangeOrders.find((o) => matchWhere(o, a?.where)) ?? null),
    findUnique: jest.fn(async ({ where }: { where: Row }) => exchangeOrders.find((o) => matchWhere(o, where)) ?? null),
    create: jest.fn(async ({ data }: { data: Row }) => {
      const row = {
        id: data.id ?? `eo-${exchangeOrders.length + 1}`,
        bookedQty: new Decimal(0),
        executedQty: new Decimal(0),
        cumQuote: new Decimal(0),
        commission: new Decimal(0),
        createdAt: new Date(),
        ...data,
      };
      exchangeOrders.push(row);
      return { ...row };
    }),
    update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
      const i = exchangeOrders.findIndex((o) => matchWhere(o, where));
      if (i < 0) throw new Error(`exchangeOrder not found ${JSON.stringify(where)}`);
      exchangeOrders[i] = { ...exchangeOrders[i], ...data };
      return { ...exchangeOrders[i] };
    }),
    updateMany: jest.fn(async () => ({ count: 0 })),
    deleteMany: jest.fn(async () => ({ count: 0 })),
    upsert: jest.fn(async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      const i = exchangeOrders.findIndex((o) => matchWhere(o, where));
      if (i >= 0) {
        exchangeOrders[i] = { ...exchangeOrders[i], ...update };
        return { ...exchangeOrders[i] };
      }
      return exchangeOrder.create({ data: create });
    }),
  };

  const prisma: any = {
    $queryRaw: jest.fn(async () => []),
    $executeRaw: jest.fn(async () => 0),
    paperAccount: {
      findUnique: jest.fn(async () => ({ ...acc })),
      findUniqueOrThrow: jest.fn(async () => ({ ...acc })),
      update: jest.fn(async ({ data }: { data: Row }) => {
        accountUpdates.push(data);
        acc = { ...acc, ...data };
        return { ...acc };
      }),
    },
    position: {
      findUnique: jest.fn(async ({ where }: { where: Row }) => {
        const p = positions.find((x) => matchWhere(x, where));
        return p ? { ...p, stopEvents: stopEvents.filter((e) => e.positionId === p.id) } : null;
      }),
      findMany: jest.fn(async (a?: { where?: Row }) =>
        positions
          .filter((p) => matchWhere(p, a?.where))
          .map((p) => ({ ...p, stopEvents: stopEvents.filter((e) => e.positionId === p.id) })),
      ),
      create: jest.fn(async ({ data }: { data: Row }) => {
        const row = { id: `pos-${positions.length + 1}`, openedAt: new Date(), trailLocked: false, ...data };
        positions.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const i = positions.findIndex((p) => matchWhere(p, where));
        if (i < 0) throw new Error('position not found');
        positions[i] = { ...positions[i], ...data };
        return { ...positions[i] };
      }),
      updateMany: jest.fn(async () => ({ count: 0 })),
      deleteMany: jest.fn(async () => ({ count: 0 })),
      aggregate: jest.fn(async (a?: { where?: Row }) => ({
        _sum: {
          marginUsedThb: positions
            .filter((p) => matchWhere(p, a?.where))
            .reduce((s, p) => s.plus(dec(p.marginUsedThb)), new Decimal(0)),
        },
      })),
      count: jest.fn(async (a?: { where?: Row }) => positions.filter((p) => matchWhere(p, a?.where)).length),
    },
    positionStopEvent: {
      findMany: jest.fn(async (a?: { where?: Row }) => stopEvents.filter((e) => matchWhere(e, a?.where))),
      create: jest.fn(async ({ data }: { data: Row }) => {
        const row = { id: `se-${stopEvents.length + 1}`, createdAt: new Date(), ...data };
        stopEvents.push(row);
        return row;
      }),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    exchangeOrder,
    shadowTrade: {
      findMany: jest.fn(async () => []),
      deleteMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async ({ data }: { data: Row }) => data),
      update: jest.fn(async ({ data }: { data: Row }) => data),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    ledgerEntry: {
      createMany: jest.fn(async ({ data }: { data: Row[] }) => {
        ledgerRows.push(...data);
        return { count: data.length };
      }),
      findMany: jest.fn(async () => ledgerRows.slice(-80)),
      aggregate: jest.fn(async () => ({
        _sum: { amountThb: ledgerRows.reduce((s, r) => s.plus(dec(r.amountThb)), new Decimal(0)) },
        _count: { id: ledgerRows.length },
      })),
      deleteMany: jest.fn(async () => {
        const n = ledgerRows.length;
        ledgerRows.length = 0;
        return { count: n };
      }),
      groupBy: jest.fn(async () => {
        const by = new Map<string, Decimal>();
        for (const r of ledgerRows) by.set(r.wallet, (by.get(r.wallet) ?? new Decimal(0)).plus(dec(r.amountThb)));
        return Array.from(by.entries()).map(([wallet, sum]) => ({ wallet, _sum: { amountThb: sum } }));
      }),
    },
    runtimeState: {
      findUnique: jest.fn(async () => ({ at: new Date() })),
      upsert: jest.fn(async () => ({})),
    },
    $transaction: jest.fn(async (fn: (tx: any) => Promise<unknown>) => fn(prisma)),
    __state: () => ({ acc, positions, exchangeOrders, ledgerRows, accountUpdates }),
  };
  return prisma;
}

function makeTick(bid = '95000.00', ask = '95001.00', usdThb = '34.00') {
  return {
    symbol: 'BTCUSDT',
    price: bid,
    bestBid: bid,
    bestAsk: ask,
    spreadUsd: '1.00',
    spreadBps: '0.11',
    hasBook: true,
    usdThb,
    updatedAt: new Date().toISOString(),
  };
}

function makeMarket(opts?: { usdThb?: string; fxStale?: boolean; tick?: () => any }) {
  const usdThb = opts?.usdThb ?? '34.00';
  return {
    getLatest: jest.fn(opts?.tick ?? (() => makeTick('95000.00', '95001.00', usdThb))),
    getUsdThb: jest.fn(() => usdThb),
    isFxStale: jest.fn(() => opts?.fxStale ?? false),
    getFxUpdatedAt: jest.fn(() => (opts?.fxStale ? '2026-12-01T00:00:00.000Z' : new Date().toISOString())),
    isConnected: jest.fn(() => true),
  } as unknown as MarketService;
}

/** Exchange adapter fake: a FILLED IOC BUY with a BTC commission and an INITIAL_SL that rests. */
function makeExchange(opts?: { usdtFree?: string; balancesError?: Error; mode?: string; buy?: Row }) {
  const mode = opts?.mode ?? 'BINANCE_TESTNET';
  const exec: any = {
    isExchangeMode: jest.fn(() => true),
    getMode: jest.fn(() => mode),
    setLastReconciliation: jest.fn(),
    // PR #22 exchangeInfo filter gate: entries need verified venue filters
    getSpotSymbolFilters: jest.fn(async () => ({ tickSize: '0.01000000', stepSize: '0.00001000', minQty: '0.00001000', minNotional: '5.00000000' })),
    getExchangeBalances: jest.fn(async () => {
      if (opts?.balancesError) throw opts.balancesError;
      return { mode, balances: [{ asset: 'USDT', free: opts?.usdtFree ?? '1000', locked: '0' }] };
    }),
    executeSpotOrder: jest.fn(async (req: Row) => ({
      mode,
      exchangeOrderId: '5001',
      clientOrderId: req.clientOrderId,
      status: 'FILLED',
      executedQtyBtc: '0.00150',
      netReceivedQtyBtc: '0.00149',
      avgFillPriceUsd: '95000.00',
      cumQuoteUsd: '142.50000000',
      commissionUsd: '0.142500',
      commission: '0.00000150',
      commissionAsset: 'BTC',
      commissionBtc: '0.00000150',
      signalPriceUsd: '95000.00',
      slippageBps: '0.00',
      latencyMs: 10,
      rawFillsCount: 1,
      executedAt: new Date().toISOString(),
      ...(opts?.buy ?? {}),
    })),
    placeSpotStopLossOrder: jest.fn(async (req: Row) => ({
      mode,
      exchangeOrderId: '5002',
      clientOrderId: req.clientOrderId,
      stopPriceUsd: req.stopPriceUsd,
      limitPriceUsd: '92500.00',
      status: 'NEW',
    })),
  };
  return exec;
}

function newService(prisma: any, market: MarketService, execution?: ExecutionAdapterService) {
  const svc = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
  jest.spyOn(svc, 'dispatchAlert').mockResolvedValue({ ok: true } as any);
  return svc;
}

const sumWallet = (rows: Row[], wallet: string) =>
  rows.filter((r) => r.wallet === wallet).reduce((s, r) => s.plus(dec(r.amountThb)), new Decimal(0));

const livePosition = (over: Row = {}): Row => ({
  id: 'pos-live-1',
  accountId: 'personal',
  symbol: 'BTCUSDT',
  venue: 'PAPER',
  rule: 'TURTLE_H4',
  isSimulated: false,
  side: 'LONG',
  status: 'OPEN',
  entryPrice: new Decimal('95000.00'),
  quantity: new Decimal('0.00100'),
  marginUsedThb: new Decimal('3230.0000'),
  initialRiskUsd: new Decimal('2.000000'),
  initialRiskThb: new Decimal('68.0000'),
  fxRateAtEntry: new Decimal('34.0000'),
  initialStopLoss: new Decimal('93000.00'),
  stopLoss: new Decimal('93000.00'),
  takeProfit: null,
  trailLocked: false,
  openedAt: new Date('2026-12-10T00:00:00.000Z'),
  ...over,
});

describe('#53 simulated-funds actions are refused in exchange modes', () => {
  it('depositFunds and transferWallet throw BadRequest in BINANCE_TESTNET and leave balances and ledger untouched', async () => {
    const prisma = makeFakePrisma();
    const svc = newService(prisma, makeMarket(), makeExchange());

    await expect(svc.depositFunds({ amountThb: '500', splitHalfToBot: true } as any)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.transferWallet({ amountThb: '500', direction: 'VAULT_TO_BOT' } as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.__state().ledgerRows).toHaveLength(0);
    expect(prisma.__state().accountUpdates).toHaveLength(0);
  });
});

describe('#62 MANUAL entries obey the circuit breaker and the per-trade risk cap', () => {
  it('PAPER: a MANUAL open is refused while the circuit breaker is tripped (Kill Switch)', async () => {
    const prisma = makeFakePrisma({
      acc: { costModel: 'BINANCE_PERP', circuitBreakerTripped: true, circuitBreakerReason: 'Kill', circuitBreakerKind: 'USER_KILL', botEnabled: false },
    });
    const svc = newService(prisma, makeMarket());
    await expect(
      svc.openBotPosition({ rule: 'MANUAL', side: 'LONG', entryPrice: '95000', slDistanceUsd: 1000, explicitRiskThb: '50', setupTag: 'm', entryNote: 'm' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.__state().positions).toHaveLength(0);
  });

  it('exchange: a MANUAL open is refused while tripped and no BUY is sent', async () => {
    const prisma = makeFakePrisma({ acc: { circuitBreakerTripped: true, circuitBreakerReason: 'x', circuitBreakerKind: 'OPERATIONAL', botEnabled: false } });
    const exec = makeExchange();
    const svc = newService(prisma, makeMarket(), exec);
    await expect(
      svc.openBotPosition({ rule: 'MANUAL', side: 'LONG', entryPrice: '95001.00', slDistanceUsd: 2000, explicitRiskThb: '100', setupTag: 'm', entryNote: 'm' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(exec.executeSpotOrder).not.toHaveBeenCalled();
    svc.onModuleDestroy();
  });

  it('caps an explicit MANUAL riskThb at riskPerTradePct of equity (no 1 THB floor above it)', async () => {
    // equity 10,000 THB x 1% = 100 THB = 1R; the request asks for 900 THB.
    const prisma = makeFakePrisma({ acc: { costModel: 'BINANCE_PERP' } });
    const svc = newService(prisma, makeMarket());
    const pos = await svc.openBotPosition({
      rule: 'MANUAL',
      side: 'LONG',
      entryPrice: '95000',
      slDistanceUsd: 500,
      explicitRiskThb: '900',
      setupTag: 'm',
      entryNote: 'm',
    });
    expect(pos).not.toBeNull();
    expect(dec(prisma.__state().positions[0].initialRiskThb).toNumber()).toBeLessThanOrEqual(100);
  });
});

describe('#62 SIM sizing keeps its 1 THB floor (regression guard for the removed live floor)', () => {
  it('a SIM entry on an empty bot wallet is still sized above 0 BTC', async () => {
    const prisma = makeFakePrisma({ acc: { costModel: 'BINANCE_PERP', botBalanceThb: new Decimal('0') } });
    const svc = newService(prisma, makeMarket());
    const pos = await svc.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      isSimulated: true,
      entryPrice: '95000',
      slDistanceUsd: 1000,
      setupTag: 'sim',
      entryNote: 'sim',
    });
    expect(pos).not.toBeNull();
    expect(dec(prisma.__state().positions[0].quantity).gt(0)).toBe(true);
    expect(dec(prisma.__state().positions[0].initialRiskThb).toFixed(4)).toBe('1.0000');
  });
});

describe('#70 FX basis and stale-FX entry block', () => {
  it('refuses a new live entry when USD/THB is stale beyond the threshold', async () => {
    const prisma = makeFakePrisma({ acc: { costModel: 'BINANCE_PERP' } });
    const svc = newService(prisma, makeMarket({ fxStale: true }));
    await expect(
      svc.openBotPosition({ rule: 'TURTLE_H4', side: 'LONG', entryPrice: '95000', slDistanceUsd: 1000, setupTag: 't', entryNote: 't' }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.__state().positions).toHaveLength(0);
  });

  it('reviews#70: the stale-FX refusal is retry-later (503, not 409) and never blocks an exit', async () => {
    const prisma = makeFakePrisma({
      acc: { costModel: 'BINANCE_PERP', botBalanceThb: new Decimal('6770'), botPeakEquityThb: new Decimal('10000') },
      positions: [livePosition()],
    });
    const svc = newService(prisma, makeMarket({ fxStale: true }));
    const refusal = await svc
      .openBotPosition({ rule: 'MANUAL', side: 'LONG', entryPrice: '95000', slDistanceUsd: 1000, explicitRiskThb: '50', setupTag: 'm', entryNote: 'm' })
      .then(() => null, (err: unknown) => err);
    expect(refusal).toBeInstanceOf(ServiceUnavailableException);
    expect(refusal).not.toBeInstanceOf(ConflictException);
    await svc.closePosition('pos-live-1', 'MANUAL', '96000');
    expect(prisma.__state().positions[0].status).toBe('CLOSED');
  });

  it('reviews#70: a stale-FX refusal releases the bot bar claim, so the same bar opens once FX is fresh', async () => {
    const prisma = makeFakePrisma({ acc: { costModel: 'BINANCE_PERP' } });
    let fxStale = true;
    const market = makeMarket();
    (market.isFxStale as jest.Mock).mockImplementation(() => fxStale);
    const svc = newService(prisma, market);
    const keys = new Set<string>();
    const redis = {
      claimOnce: jest.fn(async (k: string) => {
        if (keys.has(k)) return 'ALREADY_CLAIMED';
        keys.add(k);
        return 'ACQUIRED';
      }),
      releaseKey: jest.fn(async (k: string) => {
        keys.delete(k);
      }),
      isReady: jest.fn(() => true),
    } as unknown as RedisService;
    const config = { get: jest.fn((_k: string, def?: string) => def) } as unknown as ConfigService;
    const bot = new BotService(config, prisma as unknown as PrismaService, redis, market, svc, new EventEmitter2());
    (bot as any).snapshot = { ...(bot as any).snapshot, signal: 'LONG', atr14: 500, closedBarClose: 95000, reasonTh: 'breakout' };
    const barTime = Math.floor(Date.now() / 1000) - 4 * 3600 - 60;

    expect(await bot.tryExecuteTurtleEntry('4h', barTime)).toBe(false);
    expect(prisma.__state().positions).toHaveLength(0);
    expect(keys.size).toBe(0);

    fxStale = false;
    expect(await bot.tryExecuteTurtleEntry('4h', barTime)).toBe(true);
    expect(prisma.__state().positions).toHaveLength(1);
    svc.onModuleDestroy();
  });

  it('books a close at the entry FX, not the current FX (THB R == USD R)', async () => {
    const prisma = makeFakePrisma({
      acc: { costModel: 'BINANCE_PERP', botBalanceThb: new Decimal('6770'), botPeakEquityThb: new Decimal('10000') },
      positions: [livePosition()],
    });
    const svc = newService(prisma, makeMarket({ usdThb: '36.00' }));
    await svc.closePosition('pos-live-1', 'MANUAL', '96000');
    const closed = prisma.__state().positions[0];
    const pnlUsd = dec(closed.realizedPnlUsd);
    expect(dec(closed.realizedPnlThb).toFixed(2)).toBe(pnlUsd.mul(34).toFixed(2));
  });
});

describe('#53 pre-BUY USDT check on the exchange', () => {
  it('refuses the BUY, trips the CB (RECONCILE_MISMATCH) and sends nothing when Binance USDT is short', async () => {
    const prisma = makeFakePrisma();
    const exec = makeExchange({ usdtFree: '20' });
    const svc = newService(prisma, makeMarket(), exec);
    await expect(
      svc.openBotPosition({ rule: 'TURTLE_H4', side: 'LONG', entryPrice: '95001.00', slDistanceUsd: 2000, explicitRiskThb: '100', setupTag: 't', entryNote: 't' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(exec.executeSpotOrder).not.toHaveBeenCalled();
    expect(prisma.__state().acc.circuitBreakerTripped).toBe(true);
    expect(prisma.__state().acc.circuitBreakerKind).toBe('RECONCILE_MISMATCH');
    svc.onModuleDestroy();
  });

  // 1R = ฿100 / 34 = $2.941176 / $2,000 -> 0.00147 BTC; IOC limit 95,001 + 35 bps = 95,333.50
  // max spend 0.00147 x 95,333.50 = 140.140245 USDT; with a 0.1% taker fee 140.280385245 USDT
  it.each([
    ['140.140244', 'SHORTFALL'],
    ['140.140245', 'FEE_BAND'],
    ['140.280385', 'FEE_BAND'],
    ['140.280386', 'OK'],
  ])('reviews#53: free USDT %s -> %s (only a fee-less shortfall trips RECONCILE_MISMATCH)', async (usdtFree, verdict) => {
    const prisma = makeFakePrisma();
    const exec = makeExchange({ usdtFree });
    const svc = newService(prisma, makeMarket(), exec);
    const open = svc
      .openBotPosition({ rule: 'TURTLE_H4', side: 'LONG', entryPrice: '95001.00', slDistanceUsd: 2000, explicitRiskThb: '100', setupTag: 't', entryNote: 't' })
      .then(() => null, (err: unknown) => err);
    const err = await open;
    const acc = prisma.__state().acc;
    if (verdict === 'SHORTFALL') {
      expect(err).toBeInstanceOf(ConflictException);
      expect(acc.circuitBreakerKind).toBe('RECONCILE_MISMATCH');
    } else {
      expect(acc.circuitBreakerTripped).toBe(false);
    }
    if (verdict === 'FEE_BAND') expect(err).toBeInstanceOf(ServiceUnavailableException);
    if (verdict === 'OK') {
      expect(err).toBeNull();
      expect(exec.executeSpotOrder).toHaveBeenCalledTimes(1);
      expect(exec.executeSpotOrder.mock.calls[0][0].quantityBtc).toBe('0.00147');
    } else {
      expect(exec.executeSpotOrder).not.toHaveBeenCalled();
    }
    svc.onModuleDestroy();
  });

  it('a balance read error aborts the BUY with 503 and does not trip the CB', async () => {
    const prisma = makeFakePrisma();
    const exec = makeExchange({ balancesError: new Error('read timeout') });
    const svc = newService(prisma, makeMarket(), exec);
    await expect(
      svc.openBotPosition({ rule: 'TURTLE_H4', side: 'LONG', entryPrice: '95001.00', slDistanceUsd: 2000, explicitRiskThb: '100', setupTag: 't', entryNote: 't' }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(exec.executeSpotOrder).not.toHaveBeenCalled();
    expect(prisma.__state().acc.circuitBreakerTripped).toBe(false);
    svc.onModuleDestroy();
  });
});

describe('#52 exchange entry is booked from the actual fill', () => {
  it('books cumQuote as spent, commission to FEES, unsellable remainder to BTC_DUST, and entryFeeUsd', async () => {
    const prisma = makeFakePrisma();
    const exec = makeExchange();
    const svc = newService(prisma, makeMarket(), exec);
    const pos = await svc.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '95001.00',
      slDistanceUsd: 2000,
      explicitRiskThb: '100',
      setupTag: 't',
      entryNote: 't',
    });
    expect(pos).not.toBeNull();
    const st = prisma.__state();
    const row = st.positions[0];
    // executed 0.0015, fee 0.0000015 BTC, net (step-floored) 0.00149 -> dust 0.0000085 BTC
    expect(dec(row.quantity).toFixed(5)).toBe('0.00149');
    expect(dec(row.entryFeeUsd).toFixed(6)).toBe('0.142500');
    const spent = new Decimal('142.5').mul(34); // 4845.0000
    expect(sumWallet(st.ledgerRows, 'BOT_FREE').toFixed(4)).toBe(spent.neg().toFixed(4));
    expect(sumWallet(st.ledgerRows, 'FEES').toFixed(4)).toBe(new Decimal('0.1425').mul(34).toFixed(4));
    expect(sumWallet(st.ledgerRows, 'BTC_DUST').toFixed(4)).toBe(new Decimal('0.0000085').mul(95000).mul(34).toFixed(4));
    expect(sumWallet(st.ledgerRows, 'BOT_MARGIN').toFixed(4)).toBe(dec(row.marginUsedThb).toFixed(4));
    expect(dec(row.marginUsedThb).toFixed(4)).toBe(new Decimal('0.00149').mul(95000).mul(34).toFixed(4));
    expect(dec(st.acc.botBalanceThb).toFixed(4)).toBe(new Decimal('10000').minus(spent).toFixed(4));
    // dust is not drawdown: the peak moves down with it
    expect(dec(st.acc.botPeakEquityThb).toFixed(4)).toBe(
      new Decimal('10000').minus(new Decimal('0.0000085').mul(95000).mul(34)).toFixed(4),
    );
    svc.onModuleDestroy();
  });

  it('close of a position with a booked entry fee only books the exit fee in the close journal', async () => {
    const prisma = makeFakePrisma({
      acc: { costModel: 'BINANCE_SPOT', botBalanceThb: new Decimal('6770'), botPeakEquityThb: new Decimal('10000') },
      positions: [livePosition({ entryFeeUsd: new Decimal('0.095000') })],
    });
    const svc = newService(prisma, makeMarket());
    await svc.closePosition('pos-live-1', 'MANUAL', '96000');
    const st = prisma.__state();
    const exitFeeUsd = new Decimal('96000').mul('0.001').mul('0.001'); // 0.096
    expect(sumWallet(st.ledgerRows, 'FEES').toFixed(4)).toBe(exitFeeUsd.mul(34).toFixed(4));
    expect(dec(st.positions[0].costUsd).toFixed(6)).toBe(exitFeeUsd.plus('0.095').toFixed(6));
    // free cash = before + margin + gross - exit fee (entry fee was paid at open)
    const gross = new Decimal('1000').mul('0.001');
    expect(dec(st.acc.botBalanceThb).toFixed(4)).toBe(
      new Decimal('6770').plus('3230').plus(gross.minus(exitFeeUsd).mul(34)).toFixed(4),
    );
  });

  it('a partial exchange close shrinks the booked entry fee with the remaining quantity and books only the exit fee', async () => {
    const pos = livePosition({ venue: 'BINANCE_TESTNET', status: 'CLOSING', entryFeeUsd: new Decimal('0.100000') });
    const prisma = makeFakePrisma({ acc: { botBalanceThb: new Decimal('6770') }, positions: [pos] });
    const svc = newService(prisma, makeMarket(), makeExchange());
    await (svc as any).handleIncompleteExchangeClose({
      pos,
      origQty: new Decimal('0.00100'),
      totalSoldNow: new Decimal('0.00040'),
      btcStillHeld: new Decimal('0.00060'),
      avgPartialExit: '96000.00',
      fx: new Decimal('36'), // current FX; the trade books at its entry FX (34)
      slRestored: true,
      restoreStopPrice: '93000.00',
      restoreSlId: 'rsl_1',
    });
    const st = prisma.__state();
    expect(dec(st.positions[0].entryFeeUsd).toFixed(6)).toBe('0.060000');
    const exitFeeUsd = new Decimal('96000').mul('0.0004').mul('0.001');
    expect(sumWallet(st.ledgerRows, 'FEES').toFixed(4)).toBe(exitFeeUsd.mul(34).toFixed(4));
    expect(st.acc.circuitBreakerKind).toBe('OPERATIONAL');
    svc.onModuleDestroy();
  });
});

describe('#52 BUY learned through an order query (no fills in GET /api/v3/order)', () => {
  const queriedBuy = {
    symbol: 'BTCUSDT',
    orderId: 7001,
    clientOrderId: 'eb_q_1',
    status: 'FILLED',
    origQty: '0.00150',
    executedQty: '0.00150',
    cummulativeQuoteQty: '142.50',
  };

  function pollService(getMyTrades: jest.Mock) {
    const prisma = makeFakePrisma({ exchangeOrders: [{ id: 'eo-q', clientOrderId: 'eb_q_1', role: 'ENTRY_BUY', side: 'BUY', venue: 'BINANCE_TESTNET', status: 'UNKNOWN', symbol: 'BTCUSDT' }] });
    const exec = makeExchange();
    exec.queryOrderByClientId = jest.fn(async () => ({ kind: 'found', order: { ...queriedBuy } }));
    exec.getMyTrades = getMyTrades;
    const svc = newService(prisma, makeMarket(), exec);
    (svc as any).unknownOrderPollDelaysMs = [0];
    return { svc, prisma, exec };
  }

  it('fetches myTrades and books the net after the real BTC commission', async () => {
    const getMyTrades = jest.fn(async () => [
      { symbol: 'BTCUSDT', id: 1, orderId: 7001, price: '95000.00', qty: '0.00100', quoteQty: '95.00', commission: '0.00000100', commissionAsset: 'BTC' },
      { symbol: 'BTCUSDT', id: 2, orderId: 7001, price: '95000.00', qty: '0.00050', quoteQty: '47.50', commission: '0.00000050', commissionAsset: 'BTC' },
    ]);
    const { svc, prisma } = pollService(getMyTrades);
    const res = await (svc as any).pollUnknownOrder('BTCUSDT', 'eb_q_1', 'eo-q', '95000.00', 'BUY', 'BINANCE_TESTNET');
    expect(res.outcome).toBe('found');
    expect(getMyTrades).toHaveBeenCalledWith('BTCUSDT', 7001);
    expect(res.execRes.netReceivedQtyBtc).toBe('0.00149');
    expect(prisma.__state().exchangeOrders[0].commissionAsset).toBe('BTC');
    svc.onModuleDestroy();
  });

  it('falls back to the conservative net (taker fee deducted, floored) when myTrades fails', async () => {
    const { svc } = pollService(jest.fn(async () => Promise.reject(new Error('myTrades 500'))));
    const res = await (svc as any).pollUnknownOrder('BTCUSDT', 'eb_q_1', 'eo-q', '95000.00', 'BUY', 'BINANCE_TESTNET');
    expect(res.outcome).toBe('found');
    expect(res.execRes.netReceivedQtyBtc).toBe('0.00149');
    svc.onModuleDestroy();
  });
});

describe('#53 USDT cash reconcile (alert only)', () => {
  const run = async (mode: string, usdtFree: string) => {
    const prisma = makeFakePrisma({ acc: { botBalanceThb: new Decimal('3400') } }); // = $100 at 34
    const exec = makeExchange({ mode, usdtFree });
    exec.getExchangeBalances = jest.fn(async () => ({
      mode,
      balances: [
        { asset: 'BTC', free: '0', locked: '0' },
        { asset: 'USDT', free: usdtFree, locked: '0' },
      ],
    }));
    exec.getOpenOrders = jest.fn(async () => []);
    const svc = newService(prisma, makeMarket(), exec);
    return { svc, prisma };
  };

  it('reports the USDT drift, alerts once per episode in BINANCE_LIVE and never trips the CB', async () => {
    const { svc, prisma } = await run('BINANCE_LIVE', '40');
    const r1 = await svc.reconcileExchangeState();
    const r2 = await svc.reconcileExchangeState();
    expect((r1 as any).usdt?.deficit).toBe(true);
    expect((r1 as any).usdt?.driftUsdt).toBe('-60.00');
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(prisma.__state().acc.circuitBreakerTripped).toBe(false);
    const usdtAlerts = (svc.dispatchAlert as jest.Mock).mock.calls.filter((c) => String(c[1]?.title).includes('USDT'));
    expect(usdtAlerts).toHaveLength(1);
    svc.onModuleDestroy();
  });

  it('testnet reports the drift but does not alert unless USDT_RECONCILE_ALERT=true', async () => {
    const prev = process.env.USDT_RECONCILE_ALERT;
    delete process.env.USDT_RECONCILE_ALERT;
    try {
      const { svc } = await run('BINANCE_TESTNET', '40');
      const r = await svc.reconcileExchangeState();
      expect((r as any).usdt?.deficit).toBe(true);
      expect((svc.dispatchAlert as jest.Mock).mock.calls.filter((c) => String(c[1]?.title).includes('USDT'))).toHaveLength(0);
      svc.onModuleDestroy();

      process.env.USDT_RECONCILE_ALERT = 'true';
      const { svc: svc2 } = await run('BINANCE_TESTNET', '40');
      await svc2.reconcileExchangeState();
      expect((svc2.dispatchAlert as jest.Mock).mock.calls.filter((c) => String(c[1]?.title).includes('USDT'))).toHaveLength(1);
      svc2.onModuleDestroy();
    } finally {
      if (prev === undefined) delete process.env.USDT_RECONCILE_ALERT;
      else process.env.USDT_RECONCILE_ALERT = prev;
    }
  });
});

describe('#63 circuit-breaker kind and reset semantics', () => {
  const resetFixture = (kind: string, peak: string) =>
    makeFakePrisma({
      acc: {
        costModel: 'BINANCE_PERP',
        circuitBreakerTripped: true,
        circuitBreakerReason: 'Stuck CLOSING position(s)',
        circuitBreakerKind: kind,
        botEnabled: false,
        botBalanceThb: new Decimal('1800'),
        botPeakEquityThb: new Decimal(peak),
        maxDrawdownPct: new Decimal('18'),
      },
      positions: [livePosition({ marginUsedThb: new Decimal('250') })],
    });

  it('resetting an OPERATIONAL trip keeps the drawdown peak', async () => {
    const prisma = resetFixture('OPERATIONAL', '2100');
    const svc = newService(prisma, makeMarket());
    await svc.resetCircuitBreaker({ enableBot: true });
    const st = prisma.__state();
    expect(st.acc.circuitBreakerTripped).toBe(false);
    expect(dec(st.acc.botPeakEquityThb).toFixed(4)).toBe('2100.0000');
  });

  it('resetting an OPERATIONAL trip whose kept peak is past the limit re-labels it DRAWDOWN and stays tripped', async () => {
    const prisma = resetFixture('OPERATIONAL', '3000');
    const svc = newService(prisma, makeMarket());
    await expect(svc.resetCircuitBreaker({ enableBot: true })).rejects.toBeInstanceOf(ConflictException);
    const st = prisma.__state();
    expect(st.acc.circuitBreakerTripped).toBe(true);
    expect(st.acc.circuitBreakerKind).toBe('DRAWDOWN');
    expect(dec(st.acc.botPeakEquityThb).toFixed(4)).toBe('3000.0000');
    // the owner acknowledges the drawdown with a second reset -> peak re-anchors to equity
    await svc.resetCircuitBreaker({ enableBot: true });
    expect(dec(prisma.__state().acc.botPeakEquityThb).toFixed(4)).toBe('2050.0000');
  });

  it('reviews#63: a drawdown breach at close keeps an OPERATIONAL trip and its reason (no relabel), noting the drawdown once', async () => {
    const prisma = makeFakePrisma({
      acc: {
        costModel: 'BINANCE_PERP',
        circuitBreakerTripped: true,
        circuitBreakerReason: 'SL placement failed for pos-x',
        circuitBreakerKind: 'OPERATIONAL',
        botEnabled: false,
        botBalanceThb: new Decimal('5000'),
        botPeakEquityThb: new Decimal('10000'),
      },
      positions: [livePosition()],
    });
    const svc = newService(prisma, makeMarket());
    await svc.closePosition('pos-live-1', 'STOP_LOSS', '93000');
    const acc = prisma.__state().acc;
    expect(acc.circuitBreakerTripped).toBe(true);
    expect(acc.circuitBreakerKind).toBe('OPERATIONAL');
    expect(String(acc.circuitBreakerReason)).toMatch(/^SL placement failed for pos-x · Drawdown แตะ \d+\.\d{2}%/);
    // the reset still re-checks the drawdown against the kept peak: first reset refuses and converts to DRAWDOWN
    await expect(svc.resetCircuitBreaker({ enableBot: false })).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.__state().acc.circuitBreakerKind).toBe('DRAWDOWN');
  });

  it.each(['OPERATIONAL', 'RECONCILE_MISMATCH', 'USER_KILL'])(
    'reviews#63: a mark-to-market breach keeps an existing %s trip and its reason; the note and the alert happen once',
    async (kind) => {
      // free 5,500 + margin 3,230 + unrealized -510 = 8,220 vs peak 10,000 = 17.8% >= 15%
      const prisma = makeFakePrisma({
        acc: {
          botBalanceThb: new Decimal('5500'),
          circuitBreakerTripped: true,
          circuitBreakerReason: 'Unresolved ENTRY_BUY intents: eb_1',
          circuitBreakerKind: kind,
          botEnabled: false,
        },
        positions: [livePosition()],
      });
      const svc = newService(prisma, makeMarket({ tick: () => makeTick('80000.00', '80001.00') }));
      await (svc as any).evaluateMarkToMarketDrawdown();
      await (svc as any).evaluateMarkToMarketDrawdown();
      const acc = prisma.__state().acc;
      expect(acc.circuitBreakerKind).toBe(kind);
      expect(String(acc.circuitBreakerReason)).toMatch(/^Unresolved ENTRY_BUY intents: eb_1 · Drawdown แตะ 17\.80%/);
      expect(String(acc.circuitBreakerReason).split('Drawdown แตะ')).toHaveLength(2);
      const cbAlerts = (svc.dispatchAlert as jest.Mock).mock.calls.filter((c) => c[1]?.event === 'CIRCUIT_BREAKER');
      expect(cbAlerts).toHaveLength(1);
      svc.onModuleDestroy();
    },
  );

  it('the Kill Switch stores kind USER_KILL', async () => {
    const prisma = makeFakePrisma();
    const svc = newService(prisma, makeMarket());
    await svc.emergencyKillSwitch({ reason: 'owner stop' });
    expect(prisma.__state().acc.circuitBreakerKind).toBe('USER_KILL');
  });

  it('mark-to-market equity below the realized peak by maxDrawdownPct trips the CB as DRAWDOWN', async () => {
    // free 5,500 + margin 3,230 + unrealized (80,000 - 95,000) x 0.001 x 34 = -510 -> 8,220 vs peak 10,000 = 17.8%
    const prisma = makeFakePrisma({ acc: { botBalanceThb: new Decimal('5500') }, positions: [livePosition()] });
    const svc = newService(prisma, makeMarket({ tick: () => makeTick('80000.00', '80001.00') }));
    const res = await (svc as any).evaluateMarkToMarketDrawdown();
    expect(res.tripped).toBe(true);
    expect(prisma.__state().acc.circuitBreakerKind).toBe('DRAWDOWN');
    expect(prisma.__state().acc.botEnabled).toBe(false);
  });

  it('mark-to-market check does nothing on a stale quote', async () => {
    const prisma = makeFakePrisma({ acc: { botBalanceThb: new Decimal('5500') }, positions: [livePosition()] });
    const svc = newService(prisma, makeMarket({ tick: () => ({ ...makeTick('80000.00', '80001.00'), updatedAt: '2026-01-01T00:00:00.000Z' }) }));
    const res = await (svc as any).evaluateMarkToMarketDrawdown();
    expect(res).toEqual({ checked: false, tripped: false });
    expect(prisma.__state().acc.circuitBreakerTripped).toBe(false);
  });
});

describe('#71 ledger badge checks real invariants', () => {
  it('is not "balanced" when BOT_FREE in the ledger disagrees with the account balance even if the journal sums to 0', async () => {
    const prisma = makeFakePrisma({
      acc: { botBalanceThb: new Decimal('10000'), vaultBalanceThb: new Decimal('1000') },
      ledgerRows: [
        { wallet: 'BOT_FREE', amountThb: new Decimal('9000') },
        { wallet: 'VAULT', amountThb: new Decimal('1000') },
        { wallet: 'EXTERNAL', amountThb: new Decimal('-10000') },
      ],
    });
    const svc = newService(prisma, makeMarket());
    const j: any = await svc.getJournalAndAnalytics('live');
    expect(j.ledgerAudit.sumThb).toBe('0.0000');
    expect(j.ledgerAudit.balanced).toBe(false);
    const bad = j.ledgerAudit.invariants.filter((i: any) => !i.ok).map((i: any) => i.key);
    expect(bad).toEqual(['BOT_FREE_MATCHES_ACCOUNT']);
  });

  it('an exchange open (fee + dust) -> partial close -> final close sequence keeps every invariant', async () => {
    const seed = [
      { wallet: 'BOT_FREE', amountThb: new Decimal('10000') },
      { wallet: 'VAULT', amountThb: new Decimal('1000') },
      { wallet: 'EXTERNAL', amountThb: new Decimal('-11000') },
    ];
    const prisma = makeFakePrisma({ ledgerRows: seed });
    const exec = makeExchange();
    const svc = newService(prisma, makeMarket(), exec);

    const opened = await svc.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '95001.00',
      slDistanceUsd: 2000,
      explicitRiskThb: '100',
      setupTag: 't',
      entryNote: 't',
    });
    expect(opened).not.toBeNull();
    const pos = { ...prisma.__state().positions[0], status: 'CLOSING' };
    prisma.__state().positions[0].status = 'CLOSING';
    await (svc as any).handleIncompleteExchangeClose({
      pos,
      origQty: dec(pos.quantity),
      totalSoldNow: new Decimal('0.00049'),
      btcStillHeld: dec(pos.quantity).minus('0.00049'),
      avgPartialExit: '96000.00',
      fx: new Decimal('34'),
      slRestored: true,
      restoreStopPrice: '93000.00',
      restoreSlId: 'rsl_seq',
    });
    // final close of the remainder through the DB settle path
    await (svc as any).settlePositionInDb(pos.id, 'MANUAL', '97000', new Decimal('34'), makeTick(), 'OPEN');

    const j: any = await svc.getJournalAndAnalytics('live');
    expect(j.ledgerAudit.invariants.filter((i: any) => !i.ok)).toEqual([]);
    expect(j.ledgerAudit.balanced).toBe(true);
    svc.onModuleDestroy();
  });
});

describe('#52 GET /api/v3/myTrades adapter call', () => {
  it('signs the request with symbol + orderId and returns the trades; non-array bodies throw', async () => {
    const values: Record<string, string> = {
      EXECUTION_MODE: 'BINANCE_TESTNET',
      BINANCE_BASE_URL: 'https://testnet.binance.vision',
      BINANCE_API_KEY: 'k',
      BINANCE_API_SECRET: 's',
    };
    const config = {
      get: (key: string, defaultValue?: unknown) => (key in values ? values[key] : defaultValue),
    } as unknown as ConfigService;
    const adapter = new ExecutionAdapterService(config);
    const prevFetch = global.fetch;
    const urls: string[] = [];
    try {
      global.fetch = jest.fn(async (url: any) => {
        urls.push(String(url));
        return new Response(JSON.stringify([{ orderId: 7001, qty: '0.0015', price: '95000', commission: '0.0000015', commissionAsset: 'BTC' }]), {
          status: 200,
        });
      }) as any;
      const trades = await (adapter as any).getMyTrades('BTCUSDT', 7001);
      expect(trades).toHaveLength(1);
      expect(urls[0]).toMatch(/^https:\/\/testnet\.binance\.vision\/api\/v3\/myTrades\?/);
      expect(urls[0]).toContain('symbol=BTCUSDT');
      expect(urls[0]).toContain('orderId=7001');
      expect(urls[0]).toContain('signature=');

      global.fetch = jest.fn(async () => new Response(JSON.stringify({ code: -1100, msg: 'bad' }), { status: 400 })) as any;
      await expect((adapter as any).getMyTrades('BTCUSDT', 7001)).rejects.toThrow(/myTrades/);
    } finally {
      global.fetch = prevFetch;
    }
  });
});

describe('#71 resetAccount opts in to the ledger DELETE trigger before deleting', () => {
  it('runs set_config(app.allow_ledger_reset) in the same transaction before ledgerEntry.deleteMany', async () => {
    const prisma = makeFakePrisma({ ledgerRows: [{ wallet: 'BOT_FREE', amountThb: new Decimal('1') }, { wallet: 'EXTERNAL', amountThb: new Decimal('-1') }] });
    const calls: string[] = [];
    prisma.$queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
      calls.push(`raw:${strings.join('?')}`);
      return [];
    });
    const origDelete = prisma.ledgerEntry.deleteMany;
    prisma.ledgerEntry.deleteMany = jest.fn(async (a: any) => {
      calls.push('ledger.deleteMany');
      return origDelete(a);
    });
    const svc = newService(prisma, makeMarket());
    await svc.resetAccount({ vaultThb: '1000', botThb: '10000', skimMode: 'HYBRID_50_50' } as any);
    const optIn = calls.findIndex((c) => c.includes("set_config('app.allow_ledger_reset', 'on', true)"));
    expect(optIn).toBeGreaterThanOrEqual(0);
    expect(optIn).toBeLessThan(calls.indexOf('ledger.deleteMany'));
  });
});

describe('#70 dashboard unrealized P&L uses the entry FX', () => {
  it('converts open-position unrealized USD at fxRateAtEntry', async () => {
    const prisma = makeFakePrisma({ positions: [livePosition()] });
    const svc = newService(prisma, makeMarket({ usdThb: '36.00', tick: () => makeTick('96000.00', '96001.00', '36.00') }));
    const state: any = await svc.getAccountState();
    const usd = new Decimal(state.account.botUnrealizedPnlUsd);
    expect(usd.gt(0)).toBe(true);
    expect(state.account.botUnrealizedPnlThb).toBe(usd.mul(34).toFixed(2));
  });
});

describe('#52 boot sweep of a queried orphan BUY', () => {
  it('protects the orphan with an SL sized to the BTC actually received (after the myTrades commission)', async () => {
    const prisma = makeFakePrisma({
      exchangeOrders: [
        {
          id: 'eo-orphan',
          positionId: null,
          venue: 'BINANCE_TESTNET',
          symbol: 'BTCUSDT',
          role: 'ENTRY_BUY',
          side: 'BUY',
          clientOrderId: 'eb_orphan_9_B',
          status: 'UNKNOWN',
          origQty: new Decimal('0.00100'),
          refPriceAtSend: new Decimal('95000.00'),
        },
      ],
    });
    const exec = makeExchange();
    exec.queryOrderByClientId = jest.fn(async (_s: string, cid: string) =>
      cid === 'eb_orphan_9_B'
        ? { kind: 'found', order: { symbol: 'BTCUSDT', orderId: 9301, clientOrderId: cid, status: 'FILLED', origQty: '0.00100', executedQty: '0.00100', cummulativeQuoteQty: '95.00' } }
        : { kind: 'not_found' },
    );
    exec.getMyTrades = jest.fn(async () => [
      { orderId: 9301, price: '95000.00', qty: '0.00100', commission: '0.00000100', commissionAsset: 'BTC' },
    ]);
    exec.getOpenOrders = jest.fn(async () => []);
    const svc = newService(prisma, makeMarket(), exec);
    await svc.reconcileMissedStops();
    expect(exec.getMyTrades).toHaveBeenCalledWith('BTCUSDT', 9301);
    expect(exec.placeSpotStopLossOrder).toHaveBeenCalledTimes(1);
    expect(exec.placeSpotStopLossOrder.mock.calls[0][0].quantityBtc).toBe('0.00099');
    svc.onModuleDestroy();
  });

  it('reviews#90 only the order row fails to save after the fill: one position, one INITIAL_SL, and the sweep adds nothing', async () => {
    const prisma = makeFakePrisma();
    const exec = makeExchange();
    exec.queryOrderByClientId = jest.fn(async (_s: string, cid: string) =>
      cid.startsWith('eb_')
        ? { kind: 'found', order: { symbol: 'BTCUSDT', orderId: 5001, clientOrderId: cid, status: 'FILLED', origQty: '0.00150', executedQty: '0.00150', cummulativeQuoteQty: '142.50' } }
        : { kind: 'found', order: { symbol: 'BTCUSDT', orderId: 5002, clientOrderId: cid, status: 'NEW', origQty: '0.00149', executedQty: '0', cummulativeQuoteQty: '0' } },
    );
    exec.getMyTrades = jest.fn(async () => []);
    exec.getOpenOrders = jest.fn(async () => []);
    prisma.exchangeOrder.update.mockRejectedValueOnce(new Error('server closed the connection'));
    const svc = newService(prisma, makeMarket(), exec);
    expect(await svc.openBotPosition({ rule: 'TURTLE_H4', side: 'LONG', entryPrice: '95001.00', slDistanceUsd: 2000, setupTag: 't', entryNote: 't' })).not.toBeNull();
    await svc.reconcileMissedStops();
    expect(exec.executeSpotOrder).toHaveBeenCalledTimes(1);
    expect(prisma.__state().positions).toHaveLength(1);
    expect(exec.placeSpotStopLossOrder.mock.calls.map((c: any) => c[0].clientOrderId.split('_')[0])).toEqual(['sl']);
    expect(prisma.__state().exchangeOrders.find((o: Row) => o.role === 'ENTRY_BUY')?.status).toBe('FILLED');
    expect(prisma.__state().acc.circuitBreakerTripped).toBeFalsy();
    svc.onModuleDestroy();
  });
});

describe('reviews#52 reviews#62 guards for surviving mutants (round 2)', () => {
  it('reviews#52: the pre-BUY cap sizes at the IOC limit plus a USDT fee, so a worst-case fill never spends more than ledger free cash', async () => {
    // free ฿10,048.80 at 34; limit 95,333.50 (95,001 + 35 bps). Cap: 10,048.80 / (95,333.50 x 34 x 1.001) = 0.0030971 -> 0.00309.
    // Without the fee -> 0.00310; at the entry price -> 0.00310: both overspend on a fill at the limit with a USDT fee.
    const botFree = new Decimal('10048.80');
    const prisma = makeFakePrisma({ acc: { botBalanceThb: botFree, botPeakEquityThb: botFree, initialBotThb: botFree } });
    const exec = makeExchange();
    exec.executeSpotOrder = jest.fn(async (req: Row) => {
      const qty = new Decimal(req.quantityBtc);
      const cumQuote = qty.mul('95333.50');
      const fee = cumQuote.mul('0.001');
      return {
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '5101',
        clientOrderId: req.clientOrderId,
        status: 'FILLED',
        executedQtyBtc: qty.toFixed(5),
        netReceivedQtyBtc: qty.toFixed(5),
        avgFillPriceUsd: '95333.50',
        cumQuoteUsd: cumQuote.toFixed(8),
        commissionUsd: fee.toFixed(6),
        commission: fee.toFixed(8),
        commissionAsset: 'USDT',
        signalPriceUsd: '95001.00',
        slippageBps: '35.00',
        latencyMs: 10,
        rawFillsCount: 1,
        executedAt: new Date().toISOString(),
      };
    });
    const svc = newService(prisma, makeMarket(), exec);
    const pos = await svc.openBotPosition({ rule: 'TURTLE_H4', side: 'LONG', entryPrice: '95001.00', slDistanceUsd: 500, setupTag: 't', entryNote: 't' });
    expect(pos).not.toBeNull();
    const sent = new Decimal(exec.executeSpotOrder.mock.calls[0][0].quantityBtc);
    expect(sent.toFixed(5)).toBe('0.00309');
    expect(sent.mul('95333.50').mul('1.001').mul(34).lte(botFree)).toBe(true);
    expect(dec(prisma.__state().acc.botBalanceThb).gte(0)).toBe(true);
    svc.onModuleDestroy();
  });

  it('reviews#52: myTrades covering only part of executedQty are not trusted: the estimated fee is booked, never more BTC than held', async () => {
    const prisma = makeFakePrisma({ exchangeOrders: [{ id: 'eo-p', clientOrderId: 'eb_p_1', role: 'ENTRY_BUY', side: 'BUY', venue: 'BINANCE_TESTNET', status: 'UNKNOWN', symbol: 'BTCUSDT' }] });
    const exec = makeExchange();
    exec.queryOrderByClientId = jest.fn(async () => ({
      kind: 'found',
      order: { symbol: 'BTCUSDT', orderId: 7101, clientOrderId: 'eb_p_1', status: 'FILLED', origQty: '0.00150', executedQty: '0.00150', cummulativeQuoteQty: '142.50' },
    }));
    // only 0.00100 of 0.00150 BTC, fee in BNB: trusting it would book the full 0.00150 BTC with no BTC fee
    exec.getMyTrades = jest.fn(async () => [
      { symbol: 'BTCUSDT', id: 1, orderId: 7101, price: '95000.00', qty: '0.00100', quoteQty: '95.00', commission: '0.00010000', commissionAsset: 'BNB' },
    ]);
    const svc = newService(prisma, makeMarket(), exec);
    (svc as any).unknownOrderPollDelaysMs = [0];
    const res = await (svc as any).pollUnknownOrder('BTCUSDT', 'eb_p_1', 'eo-p', '95000.00', 'BUY', 'BINANCE_TESTNET');
    expect(res.outcome).toBe('found');
    expect(res.execRes.netReceivedQtyBtc).toBe('0.00149');
    expect(new Decimal(res.execRes.commissionBtc).gt(0)).toBe(true);
    svc.onModuleDestroy();
  });

  it('reviews#62: a merely PAUSED bot (CB clear) still lets a MANUAL exchange open through: paused is not a CB or Kill Switch', async () => {
    const prisma = makeFakePrisma({ acc: { botEnabled: false, turtleEnabled: false } });
    const exec = makeExchange();
    const svc = newService(prisma, makeMarket(), exec);
    const pos = await svc.openBotPosition({ rule: 'MANUAL', side: 'LONG', entryPrice: '95001.00', slDistanceUsd: 2000, explicitRiskThb: '100', setupTag: 'm', entryNote: 'm' });
    expect(pos).not.toBeNull();
    expect(exec.executeSpotOrder).toHaveBeenCalledTimes(1);
    expect(prisma.__state().positions).toHaveLength(1);
    svc.onModuleDestroy();
  });

  it('reviews#62: a MANUAL request of 2R (no notional or cash cap binding) is cut to exactly 1R', async () => {
    // equity ฿100,000 x 1% = ฿1,000 = 1R = $25 at 40; SL $5,000 -> 0.005 BTC (2R would be 0.010 BTC, notional ฿38,000 < free)
    const prisma = makeFakePrisma({
      acc: { costModel: 'BINANCE_PERP', botBalanceThb: new Decimal('100000'), botPeakEquityThb: new Decimal('100000'), initialBotThb: new Decimal('100000') },
    });
    const svc = newService(prisma, makeMarket({ usdThb: '40.00' }));
    const pos = await svc.openBotPosition({ rule: 'MANUAL', side: 'LONG', entryPrice: '95000', slDistanceUsd: 5000, explicitRiskThb: '2000', setupTag: 'm', entryNote: 'm' });
    expect(pos).not.toBeNull();
    const row = prisma.__state().positions[0];
    expect(dec(row.quantity).toFixed(5)).toBe('0.00500');
    expect(dec(row.initialRiskThb).toFixed(4)).toBe('1000.0000');
  });

  it('reviews#62: BINANCE_LIVE refuses openPosition (MANUAL) with ConflictException before any quote/exchange call', async () => {
    const prisma = makeFakePrisma();
    const exec = makeExchange({ mode: 'BINANCE_LIVE' });
    const market = makeMarket();
    const svc = newService(prisma, market, exec);
    const dto = { side: 'LONG' as const, stopLoss: '93000', riskThb: '100', setupTag: 'm', entryNote: 'm' };

    await expect(svc.openPosition(dto)).rejects.toThrow(ConflictException);
    expect(exec.getMode).toHaveBeenCalled();
    expect(market.getLatest).not.toHaveBeenCalled();
    expect(exec.executeSpotOrder).not.toHaveBeenCalled();
    expect(prisma.__state().positions).toHaveLength(0);
    svc.onModuleDestroy();
  });

  it('reviews#62: controls — BINANCE_TESTNET and PAPER still allow openPosition (MANUAL), and BINANCE_LIVE still allows bot rule TURTLE_H4', async () => {
    // BINANCE_TESTNET control
    const prismaTestnet = makeFakePrisma();
    const execTestnet = makeExchange({ mode: 'BINANCE_TESTNET' });
    const svcTestnet = newService(prismaTestnet, makeMarket(), execTestnet);
    const posTestnet = await svcTestnet.openPosition({ side: 'LONG', stopLoss: '93000', riskThb: '100' });
    expect(posTestnet).not.toBeNull();
    expect(execTestnet.executeSpotOrder).toHaveBeenCalledTimes(1);
    expect(prismaTestnet.__state().positions).toHaveLength(1);
    svcTestnet.onModuleDestroy();

    // PAPER control
    const prismaPaper = makeFakePrisma();
    const svcPaper = newService(prismaPaper, makeMarket());
    const posPaper = await svcPaper.openPosition({ side: 'LONG', stopLoss: '93000', riskThb: '100' });
    expect(posPaper).not.toBeNull();
    expect(prismaPaper.__state().positions).toHaveLength(1);
    svcPaper.onModuleDestroy();

    // BINANCE_LIVE automated bot rule control
    const prismaLiveBot = makeFakePrisma();
    const execLiveBot = makeExchange({ mode: 'BINANCE_LIVE' });
    const svcLiveBot = newService(prismaLiveBot, makeMarket(), execLiveBot);
    const posLiveBot = await svcLiveBot.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '95001.00',
      slDistanceUsd: 2000,
      setupTag: 'bot',
      entryNote: 'bot',
    });
    expect(posLiveBot).not.toBeNull();
    expect(execLiveBot.executeSpotOrder).toHaveBeenCalledTimes(1);
    expect(prismaLiveBot.__state().positions).toHaveLength(1);
    svcLiveBot.onModuleDestroy();
  });
});

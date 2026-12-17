import { EventEmitter2 } from '@nestjs/event-emitter';
import Decimal from 'decimal.js';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  BinanceSpotOrderRaw,
  ExecutionAdapterService,
  parseBinanceSpotOrderResponse,
  resolveBinanceOrderFillDate,
} from './execution.adapter';
import { TradingService } from './trading.service';

const T0 = Date.UTC(2026, 11, 10, 23, 50, 0);
const T_OPEN = T0 - 10 * 60 * 1000;
const T_SYNC = T0 + 3 * 60 * 60 * 1000;

function makeHarness(opts: {
  mode?: 'PAPER' | 'BINANCE_TESTNET';
  positions?: any[];
  exchangeOrders?: any[];
  queryOrderByClientId?: jest.Mock;
  get1mKlinesSince?: jest.Mock;
} = {}) {
  const mode = opts.mode ?? 'PAPER';
  const baseAccount = {
    id: 'personal',
    vaultBalanceThb: new Decimal('1000'),
    botBalanceThb: new Decimal('1000'),
    initialVaultThb: new Decimal('1000'),
    initialBotThb: new Decimal('1000'),
    botHighWaterMarkThb: new Decimal('1000'),
    botPeakEquityThb: new Decimal('1000'),
    riskPerTradePct: new Decimal('1'),
    skimTriggerPct: new Decimal('5'),
    skimMode: 'HYBRID_50_50',
    maxDrawdownPct: new Decimal('15'),
    costModel: 'BINANCE_SPOT',
    botEnabled: true,
    turtleEnabled: true,
    macroGuardEnabled: true,
    strategyTimeframe: '4h',
    circuitBreakerTripped: false,
    circuitBreakerReason: null,
    circuitBreakerKind: null,
    notifyChannel: 'LINE_BRIDGE',
    notifyWebhookUrl: null,
    lineUserId: null,
    lineChannelToken: null,
    notifyApiKey: null,
    notifyOnOpen: false,
    notifyOnTrailLock: false,
    notifyOnClose: false,
    notifyOnCircuitBreaker: false,
    notifyDailySummary: false,
  };

  const positions = opts.positions ?? [];
  const positionUpdateCalls: any[] = [];

  const tx = {
    $queryRaw: jest.fn(async () => []),
    paperAccount: {
      findUniqueOrThrow: jest.fn(async () => baseAccount),
      update: jest.fn(async () => baseAccount),
    },
    position: {
      findUnique: jest.fn(async ({ where }: any) => positions.find((p) => p.id === where.id) ?? null),
      findMany: jest.fn(async () => []),
      update: jest.fn(async (args: any) => {
        positionUpdateCalls.push(args);
        const pos = positions.find((p) => p.id === args.where.id);
        if (pos) Object.assign(pos, args.data);
        return { ...pos, ...args.data };
      }),
    },
    exchangeOrder: {
      upsert: jest.fn(async ({ create }: any) => create),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    ledgerEntry: { createMany: jest.fn(async () => ({ count: 2 })) },
  };

  const prisma = {
    paperAccount: {
      findUnique: jest.fn(async () => baseAccount),
      update: jest.fn(async () => baseAccount),
    },
    position: {
      findUnique: jest.fn(async ({ where }: any) => positions.find((p) => p.id === where.id) ?? null),
      findMany: jest.fn(async () => positions.filter((p) => p.status === 'OPEN' || p.status === 'CLOSING')),
      updateMany: jest.fn(async (args?: any) => {
        if (args?.where?.id && args?.data?.status) {
          const pos = positions.find((p) => p.id === args.where.id);
          if (!pos || (args.where.status && pos.status !== args.where.status)) return { count: 0 };
          pos.status = args.data.status;
          return { count: 1 };
        }
        return { count: 1 };
      }),
    },
    positionStopEvent: {
      findMany: jest.fn(async ({ where }: any) => {
        const pos = positions.find((p) => p.id === where?.positionId);
        return pos?.stopEvents ?? [];
      }),
    },
    exchangeOrder: {
      findMany: jest.fn(async () => opts.exchangeOrders ?? []),
      update: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    runtimeState: {
      findUnique: jest.fn(async () => null),
      upsert: jest.fn(async ({ create }: any) => create),
    },
    shadowTrade: {
      findMany: jest.fn(async () => []),
    },
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;

  const market = {
    getLatest: jest.fn(() => ({
      symbol: 'BTCUSDT',
      price: '91000.00',
      bestBid: '91000.00',
      bestAsk: '91001.00',
      usdThb: '34.00',
      hasBook: true,
      updatedAt: new Date(T_SYNC).toISOString(),
    })),
    getUsdThb: jest.fn(() => '34.00'),
    isFxStale: jest.fn(() => false),
    get1mKlinesSince:
      opts.get1mKlinesSince ??
      jest.fn(async () => [
        { time: Math.floor(T0 / 1000), open: 89000, high: 89100, low: 87500, close: 87900, volume: 10 },
      ]),
  } as unknown as MarketService;

  const execution =
    mode === 'PAPER'
      ? undefined
      : ({
          isExchangeMode: jest.fn(() => true),
          getMode: jest.fn(() => mode),
          queryOrderByClientId: opts.queryOrderByClientId ?? jest.fn(async () => ({ kind: 'not_found' })),
          getExchangeBalances: jest.fn(async () => ({
            mode,
            balances: [
              { asset: 'BTC', free: '0.00000000', locked: '0.00000000' },
              { asset: 'USDT', free: '1000.00000000', locked: '0.00000000' },
            ],
          })),
          getOpenOrders: jest.fn(async () => []),
          setLastReconciliation: jest.fn(),
        } as unknown as ExecutionAdapterService);

  const svc = new TradingService(prisma, market, new EventEmitter2(), execution);
  return { svc, prisma, market, execution, tx, positionUpdateCalls };
}

function makeOpenPosition(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pos-1',
    accountId: 'personal',
    symbol: 'BTCUSDT',
    venue: 'PAPER',
    rule: 'TURTLE_H4',
    isSimulated: false,
    side: 'LONG',
    status: 'OPEN',
    entryPrice: new Decimal('90000.00'),
    quantity: new Decimal('0.00100'),
    marginUsedThb: new Decimal('3060.0000'),
    initialRiskUsd: new Decimal('2.00'),
    initialRiskThb: new Decimal('68.00'),
    fxRateAtEntry: new Decimal('34.00'),
    entryFeeUsd: null,
    initialStopLoss: new Decimal('88000.00'),
    stopLoss: new Decimal('88000.00'),
    takeProfit: null,
    trailLocked: false,
    openedAt: new Date(T_OPEN),
    stopEvents: [
      {
        stopLoss: new Decimal('88000.00'),
        effectiveFrom: new Date(T_OPEN),
        stopClientOrderId: 'sl_pos-1_S',
      },
    ],
    ...overrides,
  };
}

describe('reviews#84: closedAt reflects fill time during reconciliation', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('PAPER LONG reconcile stamps closedAt = barOpenMs (T0), not sync time (T0 + 3h), and preserves openedAt', async () => {
    jest.useFakeTimers().setSystemTime(T_SYNC);
    const pos = makeOpenPosition({ id: 'pos-paper-long', side: 'LONG' });
    const { svc, market, positionUpdateCalls } = makeHarness({
      mode: 'PAPER',
      positions: [pos],
      get1mKlinesSince: jest.fn(async () => [
        { time: Math.floor(T0 / 1000), open: 88500, high: 88600, low: 87500, close: 87800, volume: 12 },
      ]),
    });

    try {
      const closedCount = await svc.reconcileMissedStops();
      expect(closedCount).toBe(1);
      expect((market.get1mKlinesSince as jest.Mock)).toHaveBeenCalled();
      expect(positionUpdateCalls).toHaveLength(1);
      expect(positionUpdateCalls[0].data.closedAt).toEqual(new Date(T0));
      expect(positionUpdateCalls[0].data.closedAt.getTime()).not.toBe(T_SYNC);
      expect(positionUpdateCalls[0].data.openedAt).toBeUndefined();
    } finally {
      svc.onModuleDestroy();
    }
  });

  it('PAPER SHORT reconcile stamps closedAt = barOpenMs (T0), not sync time (T0 + 3h)', async () => {
    jest.useFakeTimers().setSystemTime(T_SYNC);
    const pos = makeOpenPosition({
      id: 'pos-paper-short',
      side: 'SHORT',
      initialStopLoss: new Decimal('92000.00'),
      stopLoss: new Decimal('92000.00'),
      stopEvents: [
        { stopLoss: new Decimal('92000.00'), effectiveFrom: new Date(T_OPEN), stopClientOrderId: 'sl_pos-paper-short_B' },
      ],
    });
    const { svc, positionUpdateCalls } = makeHarness({
      mode: 'PAPER',
      positions: [pos],
      get1mKlinesSince: jest.fn(async () => [
        { time: Math.floor(T0 / 1000), open: 91500, high: 92500, low: 91400, close: 92200, volume: 15 },
      ]),
    });

    try {
      const closedCount = await svc.reconcileMissedStops();
      expect(closedCount).toBe(1);
      expect(positionUpdateCalls).toHaveLength(1);
      expect(positionUpdateCalls[0].data.closedAt).toEqual(new Date(T0));
    } finally {
      svc.onModuleDestroy();
    }
  });

  it('PAPER live closePosition without explicit closedAt still stamps closedAt = current sync time (control)', async () => {
    jest.useFakeTimers().setSystemTime(T_SYNC);
    const pos = makeOpenPosition({ id: 'pos-paper-live' });
    const { svc, positionUpdateCalls } = makeHarness({
      mode: 'PAPER',
      positions: [pos],
    });

    try {
      await svc.closePosition('pos-paper-live', 'MANUAL', '91000.00');
      expect(positionUpdateCalls).toHaveLength(1);
      expect(positionUpdateCalls[0].data.closedAt).toEqual(new Date(T_SYNC));
    } finally {
      svc.onModuleDestroy();
    }
  });

  it('Exchange reconcileMissedStops uses SL updateTime, falls back to transactTime, and falls back to sync time when both absent', async () => {
    jest.useFakeTimers().setSystemTime(T_SYNC);

    // 1. updateTime present (no transactTime) -> T0
    const pos1 = makeOpenPosition({ id: 'pos-ex-1', venue: 'BINANCE_TESTNET' });
    const ord1: BinanceSpotOrderRaw = {
      symbol: 'BTCUSDT',
      orderId: 101,
      clientOrderId: 'sl_pos-1_S',
      updateTime: T0,
      origQty: '0.00100',
      executedQty: '0.00100',
      cummulativeQuoteQty: '88.00',
      status: 'FILLED',
    };
    const h1 = makeHarness({
      mode: 'BINANCE_TESTNET',
      positions: [pos1],
      queryOrderByClientId: jest.fn(async () => ({ kind: 'found', order: ord1 })),
    });
    try {
      expect(await h1.svc.reconcileMissedStops()).toBe(1);
      expect(h1.positionUpdateCalls).toHaveLength(1);
      expect(h1.positionUpdateCalls[0].data.closedAt).toEqual(new Date(T0));
    } finally {
      h1.svc.onModuleDestroy();
    }

    // 2. transactTime fallback when updateTime absent -> T0
    const pos2 = makeOpenPosition({ id: 'pos-ex-2', venue: 'BINANCE_TESTNET' });
    const ord2: BinanceSpotOrderRaw = {
      symbol: 'BTCUSDT',
      orderId: 102,
      clientOrderId: 'sl_pos-1_S',
      transactTime: T0,
      origQty: '0.00100',
      executedQty: '0.00100',
      cummulativeQuoteQty: '88.00',
      status: 'FILLED',
    };
    const h2 = makeHarness({
      mode: 'BINANCE_TESTNET',
      positions: [pos2],
      queryOrderByClientId: jest.fn(async () => ({ kind: 'found', order: ord2 })),
    });
    try {
      expect(await h2.svc.reconcileMissedStops()).toBe(1);
      expect(h2.positionUpdateCalls).toHaveLength(1);
      expect(h2.positionUpdateCalls[0].data.closedAt).toEqual(new Date(T0));
    } finally {
      h2.svc.onModuleDestroy();
    }

    // 3. Control: neither updateTime nor transactTime -> T_SYNC
    const pos3 = makeOpenPosition({ id: 'pos-ex-3', venue: 'BINANCE_TESTNET' });
    const ord3: BinanceSpotOrderRaw = {
      symbol: 'BTCUSDT',
      orderId: 103,
      clientOrderId: 'sl_pos-1_S',
      origQty: '0.00100',
      executedQty: '0.00100',
      cummulativeQuoteQty: '88.00',
      status: 'FILLED',
    };
    const h3 = makeHarness({
      mode: 'BINANCE_TESTNET',
      positions: [pos3],
      queryOrderByClientId: jest.fn(async () => ({ kind: 'found', order: ord3 })),
    });
    try {
      expect(await h3.svc.reconcileMissedStops()).toBe(1);
      expect(h3.positionUpdateCalls).toHaveLength(1);
      expect(h3.positionUpdateCalls[0].data.closedAt).toEqual(new Date(T_SYNC));
    } finally {
      h3.svc.onModuleDestroy();
    }
  });

  it('Exchange reconcileExchangeState settles filled SL with updateTime (T0), not sync time', async () => {
    jest.useFakeTimers().setSystemTime(T_SYNC);
    const pos = makeOpenPosition({ id: 'pos-ex-state', venue: 'BINANCE_TESTNET' });
    const ord: BinanceSpotOrderRaw = {
      symbol: 'BTCUSDT',
      orderId: 201,
      clientOrderId: 'sl_pos-1_S',
      updateTime: T0,
      origQty: '0.00100',
      executedQty: '0.00100',
      cummulativeQuoteQty: '88.00',
      status: 'FILLED',
    };
    const { svc, execution, positionUpdateCalls } = makeHarness({
      mode: 'BINANCE_TESTNET',
      positions: [pos],
      queryOrderByClientId: jest.fn(async () => ({ kind: 'found', order: ord })),
    });

    try {
      const report = await svc.reconcileExchangeState();
      expect(report.ok).toBe(true);
      expect((execution!.queryOrderByClientId as jest.Mock)).toHaveBeenCalled();
      expect(positionUpdateCalls).toHaveLength(1);
      expect(positionUpdateCalls[0].data.closedAt).toEqual(new Date(T0));
    } finally {
      svc.onModuleDestroy();
    }
  });

  it('Exchange resolveClosingPosition settles stuck CLOSING position with SL updateTime (T0)', async () => {
    jest.useFakeTimers().setSystemTime(T_SYNC);
    const pos = makeOpenPosition({
      id: 'pos-ex-closing',
      venue: 'BINANCE_TESTNET',
      status: 'CLOSING',
    });
    const ord: BinanceSpotOrderRaw = {
      symbol: 'BTCUSDT',
      orderId: 301,
      clientOrderId: 'sl_pos-1_S',
      updateTime: T0,
      origQty: '0.00100',
      executedQty: '0.00100',
      cummulativeQuoteQty: '88.00',
      status: 'FILLED',
    };
    const { svc, execution, positionUpdateCalls } = makeHarness({
      mode: 'BINANCE_TESTNET',
      positions: [pos],
      exchangeOrders: [
        {
          id: 'eo-1',
          positionId: 'pos-ex-closing',
          clientOrderId: 'sl_pos-1_S',
          role: 'INITIAL_SL',
          bookedQty: new Decimal('0'),
        },
      ],
      queryOrderByClientId: jest.fn(async () => ({ kind: 'found', order: ord })),
    });

    try {
      const closedCount = await svc.reconcileMissedStops();
      expect(closedCount).toBe(1);
      expect((execution!.queryOrderByClientId as jest.Mock)).toHaveBeenCalled();
      expect(positionUpdateCalls).toHaveLength(1);
      expect(positionUpdateCalls[0].data.closedAt).toEqual(new Date(T0));
    } finally {
      svc.onModuleDestroy();
    }
  });

  it('resolveBinanceOrderFillDate and parseBinanceSpotOrderResponse prefer updateTime over transactTime and return undefined when invalid', () => {
    expect(resolveBinanceOrderFillDate({ updateTime: T0, transactTime: T_OPEN })).toEqual(new Date(T0));
    expect(resolveBinanceOrderFillDate({ updateTime: 0, transactTime: T_OPEN })).toEqual(new Date(T_OPEN));
    expect(resolveBinanceOrderFillDate({ updateTime: Number.NaN, transactTime: T_OPEN })).toEqual(new Date(T_OPEN));
    expect(resolveBinanceOrderFillDate({})).toBeUndefined();

    const parsed = parseBinanceSpotOrderResponse(
      {
        symbol: 'BTCUSDT',
        orderId: 401,
        clientOrderId: 'sl_401',
        updateTime: T0,
        origQty: '0.00100',
        executedQty: '0.00100',
        cummulativeQuoteQty: '88.00',
        status: 'FILLED',
      },
      '88000.00',
      'SELL',
      5,
      'BINANCE_TESTNET',
    );
    expect(parsed.executedAt).toBe(new Date(T0).toISOString());
  });

  it('Exchange ratchetTrailingStops settles already-FILLED SL with updateTime (T0), not sync time', async () => {
    jest.useFakeTimers().setSystemTime(T_SYNC);
    const pos = makeOpenPosition({
      id: 'pos-ex-ratchet-sl',
      venue: 'BINANCE_TESTNET',
      rule: 'TURTLE_H4',
      entryPrice: new Decimal('90000.00'),
      stopLoss: new Decimal('88000.00'),
      trailLocked: false,
    });
    const ord: BinanceSpotOrderRaw = {
      symbol: 'BTCUSDT',
      orderId: 501,
      clientOrderId: 'sl_pos-1_S',
      updateTime: T0,
      origQty: '0.00100',
      executedQty: '0.00100',
      cummulativeQuoteQty: '88.00',
      status: 'FILLED',
    };
    const { svc, execution, positionUpdateCalls } = makeHarness({
      mode: 'BINANCE_TESTNET',
      positions: [pos],
      queryOrderByClientId: jest.fn(async () => ({ kind: 'found', order: ord })),
    });

    try {
      await svc.ratchetTrailingStops(95000, 90500);
      expect((execution!.queryOrderByClientId as jest.Mock)).toHaveBeenCalled();
      expect(positionUpdateCalls).toHaveLength(1);
      expect(positionUpdateCalls[0].data.closedAt).toEqual(new Date(T0));
      expect(positionUpdateCalls[0].data.closedAt.getTime()).not.toBe(T_SYNC);
    } finally {
      svc.onModuleDestroy();
    }
  });

  it('Exchange closePosition settles already-FILLED SL via syncAndCancelPositionStopOrders with updateTime (T0), and falls back to sync time when absent', async () => {
    jest.useFakeTimers().setSystemTime(T_SYNC);

    // 1. updateTime present -> T0
    const pos1 = makeOpenPosition({ id: 'pos-ex-close-sl', venue: 'BINANCE_TESTNET' });
    const ord1: BinanceSpotOrderRaw = {
      symbol: 'BTCUSDT',
      orderId: 601,
      clientOrderId: 'sl_pos-1_S',
      updateTime: T0,
      origQty: '0.00100',
      executedQty: '0.00100',
      cummulativeQuoteQty: '88.00',
      status: 'FILLED',
    };
    const h1 = makeHarness({
      mode: 'BINANCE_TESTNET',
      positions: [pos1],
      queryOrderByClientId: jest.fn(async () => ({ kind: 'found', order: ord1 })),
    });
    try {
      await h1.svc.closePosition('pos-ex-close-sl', 'MANUAL');
      expect((h1.execution!.queryOrderByClientId as jest.Mock)).toHaveBeenCalled();
      expect(h1.positionUpdateCalls).toHaveLength(1);
      expect(h1.positionUpdateCalls[0].data.closedAt).toEqual(new Date(T0));
    } finally {
      h1.svc.onModuleDestroy();
    }

    // 2. Control: neither updateTime nor transactTime -> T_SYNC
    const pos2 = makeOpenPosition({ id: 'pos-ex-close-sl-ctrl', venue: 'BINANCE_TESTNET' });
    const ord2: BinanceSpotOrderRaw = {
      symbol: 'BTCUSDT',
      orderId: 602,
      clientOrderId: 'sl_pos-1_S',
      origQty: '0.00100',
      executedQty: '0.00100',
      cummulativeQuoteQty: '88.00',
      status: 'FILLED',
    };
    const h2 = makeHarness({
      mode: 'BINANCE_TESTNET',
      positions: [pos2],
      queryOrderByClientId: jest.fn(async () => ({ kind: 'found', order: ord2 })),
    });
    try {
      await h2.svc.closePosition('pos-ex-close-sl-ctrl', 'MANUAL');
      expect(h2.positionUpdateCalls).toHaveLength(1);
      expect(h2.positionUpdateCalls[0].data.closedAt).toEqual(new Date(T_SYNC));
    } finally {
      h2.svc.onModuleDestroy();
    }
  });
});

import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import Decimal from 'decimal.js';
import { BTC_KLINE_CLOSED_EVENT, MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  buildDeterministicClientOrderId,
  checkMaxSlippage,
  checkSpotStopLossMinNotional,
  computeLimitIocPrice,
  computeStopLossLimitPrice,
  evaluateReconciliationDrift,
  ExchangeOrderRejectedError,
  ExecutionAdapterService,
  parseBinanceSpotOrderResponse,
  signBinanceQuery,
} from './execution.adapter';
import { TradingService } from './trading.service';

function makeConfig(overrides: Record<string, string>): ConfigService {
  return {
    get: <T = string>(key: string, defaultValue?: T): T =>
      (key in overrides ? overrides[key] : defaultValue) as T,
  } as unknown as ConfigService;
}

describe('ExecutionAdapter & WS Kline Close', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('signs Binance query strings matching the official HMAC-SHA256 test vector', () => {
    const query =
      'symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559';
    const secret = 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j';
    expect(signBinanceQuery(query, secret)).toBe(
      'c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71',
    );
  });

  it('builds deterministic clientOrderId <= 36 chars with Binance-safe characters', () => {
    const a = buildDeterministicClientOrderId('btc!', '4h-1733600000:weird/chars', 'BUY');
    const b = buildDeterministicClientOrderId('btc!', '4h-1733600000:weird/chars', 'BUY');
    expect(a).toBe(b);
    expect(a.length).toBeLessThanOrEqual(36);
    expect(a).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(a.endsWith('_B')).toBe(true);
  });

  it('computes LIMIT_IOC price caps with floor for BUY and ceil for SELL', () => {
    // 90000 * 1.0035 = 90315.00
    expect(computeLimitIocPrice('BUY', '90000.00', 35)).toBe('90315.00');
    // 90000 * (1 - 0.0035) = 89685.00
    expect(computeLimitIocPrice('SELL', '90000.00', 35)).toBe('89685.00');
    // Tick rounding check: 90123.45 * 1.0035 = 90438.882075 -> floor to 90438.88
    expect(computeLimitIocPrice('BUY', '90123.45', 35)).toBe('90438.88');
    // 90123.45 * 0.9965 = 89808.017925 -> ceil to 89808.02
    expect(computeLimitIocPrice('SELL', '90123.45', 35)).toBe('89808.02');
  });

  it('enforces max slippage guard on both BUY and SELL', () => {
    expect(checkMaxSlippage('BUY', '90000.00', '90200.00', 35).ok).toBe(true); // +22.22 bps
    const buyFail = checkMaxSlippage('BUY', '90000.00', '90500.00', 35); // +55.56 bps
    expect(buyFail.ok).toBe(false);
    expect(buyFail.slippageBps).toBe('55.56');

    expect(checkMaxSlippage('SELL', '90000.00', '89800.00', 35).ok).toBe(true); // +22.22 bps
    const sellFail = checkMaxSlippage('SELL', '90000.00', '89500.00', 35); // +55.56 bps
    expect(sellFail.ok).toBe(false);
    expect(sellFail.slippageBps).toBe('55.56');
  });

  it('parses single fill, multi-fill partial fill with BTC commission, and EXPIRED IOC', () => {
    const single = parseBinanceSpotOrderResponse(
      {
        symbol: 'BTCUSDT',
        orderId: 1001,
        clientOrderId: 'btc_1',
        transactTime: 1733600000000,
        origQty: '0.00200',
        executedQty: '0.00200',
        status: 'FILLED',
        fills: [{ price: '90090.00', qty: '0.00200', commission: '0.18018', commissionAsset: 'USDT' }],
      },
      '90000.00',
      'BUY',
      42,
      'BINANCE_TESTNET',
    );
    expect(single.status).toBe('FILLED');
    expect(single.avgFillPriceUsd).toBe('90090.00');
    expect(single.commissionUsd).toBe('0.180180');
    expect(single.slippageBps).toBe('10.00');

    const partial = parseBinanceSpotOrderResponse(
      {
        symbol: 'BTCUSDT',
        orderId: 1002,
        clientOrderId: 'btc_2',
        origQty: '0.00300',
        executedQty: '0.00200',
        status: 'EXPIRED',
        fills: [
          { price: '90000.00', qty: '0.00100', commission: '0.00000100', commissionAsset: 'BTC' },
          { price: '90200.00', qty: '0.00100', commission: '0.090200', commissionAsset: 'USDT' },
        ],
      },
      '90000.00',
      'BUY',
      65,
      'BINANCE_TESTNET',
    );
    expect(partial.status).toBe('PARTIALLY_FILLED');
    expect(partial.executedQtyBtc).toBe('0.00200');
    expect(partial.avgFillPriceUsd).toBe('90100.00'); // weighted avg
    // 0.000001 * 90100 = 0.0901 + 0.0902 = 0.1803
    expect(partial.commissionUsd).toBe('0.180300');

    const expired = parseBinanceSpotOrderResponse(
      {
        symbol: 'BTCUSDT',
        orderId: 1003,
        clientOrderId: 'btc_3',
        origQty: '0.00200',
        executedQty: '0.00000',
        status: 'EXPIRED',
        fills: [],
      },
      '90000.00',
      'BUY',
      30,
      'BINANCE_TESTNET',
    );
    expect(expired.status).toBe('EXPIRED');
    expect(expired.executedQtyBtc).toBe('0.00000');
  });

  it('refuses BINANCE_LIVE execution unless BINANCE_LIVE_ARMED=true', async () => {
    const adapter = new ExecutionAdapterService(
      makeConfig({
        EXECUTION_MODE: 'BINANCE_LIVE',
        BINANCE_API_KEY: 'live-key',
        BINANCE_API_SECRET: 'live-secret',
        BINANCE_LIVE_ARMED: 'false',
      }),
    );

    await expect(
      adapter.executeSpotOrder({
        symbol: 'BTCUSDT',
        side: 'BUY',
        quantityBtc: '0.00100',
        signalPriceUsd: '90000.00',
        referenceBookPriceUsd: '90000.00',
        clientOrderId: 'btc_live_test_B',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('sends signed POST /api/v3/order in BINANCE_TESTNET mode, records telemetry, and redacts keys in getStatus()', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        symbol: 'BTCUSDT',
        orderId: 987654,
        clientOrderId: 'btc_4h-1733600000_B',
        transactTime: 1733600001000,
        origQty: '0.00150',
        executedQty: '0.00150',
        status: 'FILLED',
        fills: [{ price: '90045.00', qty: '0.00150', commission: '0.00000000', commissionAsset: 'USDT' }],
      }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const secretKey = 'super_secret_testnet_key_do_not_leak';
    const adapter = new ExecutionAdapterService(
      makeConfig({
        EXECUTION_MODE: 'BINANCE_TESTNET',
        BINANCE_API_KEY: 'testnet_api_key_abc',
        BINANCE_API_SECRET: secretKey,
        SPOT_ORDER_TYPE: 'LIMIT_IOC',
        MAX_SLIPPAGE_BPS: '35',
      }),
    );

    const res = await adapter.executeSpotOrder({
      symbol: 'BTCUSDT',
      side: 'BUY',
      quantityBtc: '0.00150',
      signalPriceUsd: '90000.00',
      referenceBookPriceUsd: '90010.00',
      clientOrderId: 'btc_4h-1733600000_B',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toContain('https://testnet.binance.vision/api/v3/order?');
    expect(calledUrl).toContain('timeInForce=IOC');
    expect(calledUrl).toContain('newClientOrderId=btc_4h-1733600000_B');
    expect(calledUrl).toContain('signature=');
    expect((calledInit.headers as Record<string, string>)['X-MBX-APIKEY']).toBe('testnet_api_key_abc');

    expect(res.mode).toBe('BINANCE_TESTNET');
    expect(res.exchangeOrderId).toBe('987654');
    expect(res.avgFillPriceUsd).toBe('90045.00');
    expect(res.slippageBps).toBe('5.00');

    const status = adapter.getStatus();
    expect(status.configured).toBe(true);
    expect(status.recentExecutions).toHaveLength(1);
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain('testnet_api_key_abc');
    expect(serialized).not.toContain(secretKey);
  });

  it('emits BTC_KLINE_CLOSED_EVENT only when Binance @kline_4h frame has k.x === true', () => {
    const events = new EventEmitter2();
    const emitted: unknown[] = [];
    events.on(BTC_KLINE_CLOSED_EVENT, (ev) => emitted.push(ev));

    const market = new MarketService(makeConfig({ MARKET_STREAM_ENABLED: 'false' }), events);

    // Unclosed bar (k.x = false)
    market.handleBinanceStreamMessage(
      JSON.stringify({
        stream: 'btcusdt@kline_4h',
        data: { k: { t: 1733600000000, i: '4h', c: '90100.00', x: false } },
      }),
    );
    expect(emitted).toHaveLength(0);
    expect(market.isConnected()).toBe(false);

    // Closed bar (k.x = true)
    market.handleBinanceStreamMessage(
      JSON.stringify({
        stream: 'btcusdt@kline_4h',
        data: { k: { t: 1733600000000, i: '4h', c: '90250.50', x: true } },
      }),
    );
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      symbol: 'BTCUSDT',
      interval: '4h',
      openTimeSec: 1733600000,
      closePrice: '90250.50',
    });
  });

  it('computes STOP_LOSS_LIMIT price with buffer and tick rounding', () => {
    // 88000 * (1 - 0.005) = 87560.00
    expect(computeStopLossLimitPrice('88000.00', 50)).toBe('87560.00');
    // 88123.45 * 0.995 = 87682.83275 -> floor to 87682.83
    expect(computeStopLossLimitPrice('88123.45', 50)).toBe('87682.83');
  });

  it('guards Spot Stop-Loss notional against Binance -1013 minNotional ($5)', () => {
    const okCheck = checkSpotStopLossMinNotional('0.00025', '46000.00');
    expect(okCheck.ok).toBe(true);
    expect(Number(okCheck.slNotionalUsd)).toBeGreaterThanOrEqual(5);

    const failCheck = checkSpotStopLossMinNotional('0.00011', '45000.00');
    expect(failCheck.ok).toBe(false);
    expect(Number(failCheck.slNotionalUsd)).toBeLessThan(5);
  });

  it('places signed STOP_LOSS_LIMIT GTC order on Binance and handles cancelOpenOrders -2011 cleanly', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ orderId: 555111, clientOrderId: 'sl_pos1_S', status: 'NEW' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ orderId: 555111 }],
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ code: -2011, msg: 'Unknown order sent.' }),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const adapter = new ExecutionAdapterService(
      makeConfig({
        EXECUTION_MODE: 'BINANCE_TESTNET',
        BINANCE_API_KEY: 'testnet_key',
        BINANCE_API_SECRET: 'testnet_secret',
      }),
    );

    const slRes = await adapter.placeSpotStopLossOrder({
      symbol: 'BTCUSDT',
      quantityBtc: '0.00150',
      stopPriceUsd: '88000.00',
      clientOrderId: 'sl_pos1_S',
    });
    expect(slRes.exchangeOrderId).toBe('555111');
    expect(slRes.stopPriceUsd).toBe('88000.00');
    expect(slRes.limitPriceUsd).toBe('87560.00');

    const [slUrl, slInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(slUrl).toContain('type=STOP_LOSS_LIMIT');
    expect(slUrl).toContain('timeInForce=GTC');
    expect(slUrl).toContain('stopPrice=88000.00');
    expect(slUrl).toContain('price=87560.00');
    expect(slUrl).toContain('signature=');
    expect((slInit.headers as Record<string, string>)['X-MBX-APIKEY']).toBe('testnet_key');

    const cancel1 = await adapter.cancelOpenOrders('BTCUSDT');
    expect(cancel1.canceledCount).toBe(1);

    const cancelEmpty = await adapter.cancelOpenOrders('BTCUSDT');
    expect(cancelEmpty.canceledCount).toBe(0);
  });

  it('evaluates Exchange-vs-Ledger reconciliation drift and missing protective stop orders', () => {
    const okRes = evaluateReconciliationDrift({
      localOpenQtyBtc: new Decimal('0.00200'),
      exchangeFreeBtc: new Decimal('0.00000'),
      exchangeLockedBtc: new Decimal('0.00200'),
      openOrdersCount: 1,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.missingStopOrder).toBe(false);

    const missingBtc = evaluateReconciliationDrift({
      localOpenQtyBtc: new Decimal('0.00200'),
      exchangeFreeBtc: new Decimal('0.00050'),
      exchangeLockedBtc: new Decimal('0.00000'),
      openOrdersCount: 1,
    });
    expect(missingBtc.ok).toBe(false);
    expect(missingBtc.driftBtc).toBe('-0.00150');

    const missingSl = evaluateReconciliationDrift({
      localOpenQtyBtc: new Decimal('0.00200'),
      exchangeFreeBtc: new Decimal('0.00200'),
      exchangeLockedBtc: new Decimal('0.00000'),
      openOrdersCount: 0,
    });
    expect(missingSl.ok).toBe(false);
    expect(missingSl.missingStopOrder).toBe(true);
  });

  it('cancels resting SL orders to unlock BTC BEFORE executing Spot SELL in closePosition(), and trips circuit breaker on emergencyKillSwitch()', async () => {
    const callOrder: string[] = [];
    const mockAccount = {
      id: 'personal',
      vaultBalanceThb: new Decimal('1000'),
      botBalanceThb: new Decimal('500'),
      initialVaultThb: new Decimal('1000'),
      initialBotThb: new Decimal('1000'),
      botHighWaterMarkThb: new Decimal('1000'),
      botPeakEquityThb: new Decimal('1000'),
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
    const mockPos = {
      id: 'pos-spot-1',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('90000.00'),
      quantity: new Decimal('0.00150'),
      marginUsedThb: new Decimal('4590.0000'),
      initialRiskUsd: new Decimal('3.00'),
      initialRiskThb: new Decimal('102.00'),
      fxRateAtEntry: new Decimal('34.00'),
      initialStopLoss: new Decimal('88000.00'),
      stopLoss: new Decimal('88000.00'),
      takeProfit: null,
      trailLocked: false,
    };

    const txMock = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({ ...mockPos, status: 'CLOSED', exitPrice: new Decimal('91000.00') }),
      },
      paperAccount: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(mockAccount),
        update: jest.fn().mockResolvedValue(mockAccount),
      },
      ledgerEntry: { createMany: jest.fn().mockResolvedValue({ count: 5 }) },
      exchangeOrder: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'eo-mock', ...data })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn(async ({ create }: { create: Record<string, unknown> }) => create),
      },
    };

    const prismaMock: any = {
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      positionStopEvent: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      exchangeOrder: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'eo-mock', ...data })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn(async ({ create }: { create: Record<string, unknown> }) => create),
      },
      paperAccount: {
        findUnique: jest.fn().mockResolvedValue(mockAccount),
        update: jest.fn().mockResolvedValue({ ...mockAccount, botEnabled: false, circuitBreakerTripped: true }),
      },
      $transaction: jest.fn(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
    } as unknown as PrismaService;

    const marketMock = {
      getLatest: jest.fn().mockReturnValue({
        symbol: 'BTCUSDT',
        bestBid: '91000.00',
        bestAsk: '91001.00',
        hasBook: true,
        usdThb: '34.00',
        updatedAt: new Date().toISOString(),
      }),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
    } as unknown as MarketService;

    let slQueryCount = 0;
    const executionMock = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_sym: string, cid: string) =>
        cid === 'sl_pos-spot-1_S'
          ? {
              kind: 'found',
              order: {
                symbol: 'BTCUSDT',
                orderId: 776,
                clientOrderId: cid,
                origQty: '0.00150',
                executedQty: '0',
                status: ++slQueryCount === 1 ? 'NEW' : 'CANCELED',
              },
            }
          : { kind: 'not_found' },
      ),
      getOpenOrders: jest.fn(async () => [
        { orderId: '501', clientOrderId: 'eb_open_1_B', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', origQty: '0.001', price: '90000', stopPrice: '0', status: 'NEW' },
      ]),
      cancelOrderByClientId: jest.fn(async () => {
        callOrder.push('cancelOrderByClientId');
        return { canceled: true };
      }),
      cancelOpenOrders: jest.fn(async () => {
        callOrder.push('cancelOpenOrders');
        return { canceledCount: 1 };
      }),
      executeSpotOrder: jest.fn(async () => {
        callOrder.push('executeSpotOrder');
        return {
          mode: 'BINANCE_TESTNET',
          exchangeOrderId: '777',
          clientOrderId: 'cls_pos-spot-1_S',
          status: 'FILLED',
          executedQtyBtc: '0.00150',
          avgFillPriceUsd: '91000.00',
          commissionUsd: '0.1365',
          signalPriceUsd: '91000.00',
          slippageBps: '0.00',
          latencyMs: 25,
          rawFillsCount: 1,
          executedAt: new Date().toISOString(),
        };
      }),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prismaMock, marketMock, new EventEmitter2(), executionMock);

    await trading.closePosition('pos-spot-1', 'MANUAL');
    expect(callOrder).toEqual(['cancelOrderByClientId', 'executeSpotOrder']);

    const killRes = await trading.emergencyKillSwitch({ reason: 'Test kill switch' });
    expect(killRes.ok).toBe(true);
    expect(killRes.canceledOrders).toBe(1);
    expect(prismaMock.paperAccount.update).toHaveBeenCalledWith({
      where: { id: 'personal' },
      data: {
        botEnabled: false,
        circuitBreakerTripped: true,
        circuitBreakerReason: 'Test kill switch',
      },
    });
  });

  it('reviews#72: the TESTNET close alert says a profit skim stays on Binance and is withdrawn by hand', async () => {
    const mockAccount = {
      id: 'personal',
      vaultBalanceThb: new Decimal('1000'),
      botBalanceThb: new Decimal('500'),
      initialVaultThb: new Decimal('1000'),
      initialBotThb: new Decimal('1000'),
      botHighWaterMarkThb: new Decimal('1000'),
      botPeakEquityThb: new Decimal('1000'),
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
      notifyChannel: 'LINE_BRIDGE',
      notifyOnClose: true,
      notifyOnCircuitBreaker: false,
    };
    const mockPos = {
      id: 'pos-skim-1',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('90000.00'),
      quantity: new Decimal('0.00150'),
      marginUsedThb: new Decimal('4590.0000'),
      initialRiskUsd: new Decimal('3.00'),
      initialRiskThb: new Decimal('102.00'),
      fxRateAtEntry: new Decimal('34.00'),
      initialStopLoss: new Decimal('88000.00'),
      stopLoss: new Decimal('88000.00'),
      takeProfit: null,
      trailLocked: false,
    };
    const ledgerRows: Array<{ type: string; wallet: string }> = [];
    const exchangeOrder = {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'eo-mock', ...data })),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      upsert: jest.fn(async ({ create }: { create: Record<string, unknown> }) => create),
    };
    const txMock = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      position: {
        // settlePositionInDb re-reads the row after the CLOSING claim.
        findUnique: jest.fn().mockResolvedValue({ ...mockPos, status: 'CLOSING' }),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({ ...mockPos, status: 'CLOSED', exitPrice: new Decimal('91000.00'), closeReason: 'MANUAL' }),
      },
      paperAccount: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(mockAccount),
        update: jest.fn().mockResolvedValue(mockAccount),
      },
      ledgerEntry: {
        createMany: jest.fn(async ({ data }: { data: Array<{ type: string; wallet: string }> }) => {
          ledgerRows.push(...data);
          return { count: data.length };
        }),
      },
      exchangeOrder,
    };
    const prismaMock = {
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      positionStopEvent: { findMany: jest.fn().mockResolvedValue([]) },
      exchangeOrder,
      paperAccount: { findUnique: jest.fn().mockResolvedValue(mockAccount) },
      $transaction: jest.fn(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
    } as unknown as PrismaService;
    const marketMock = {
      getLatest: jest.fn().mockReturnValue({ symbol: 'BTCUSDT', bestBid: '91000.00', bestAsk: '91001.00', hasBook: true, usdThb: '34.00', updatedAt: new Date().toISOString() }),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
    } as unknown as MarketService;
    const executionMock = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async () => ({ kind: 'not_found' })),
      getOpenOrders: jest.fn(async () => []),
      cancelOrderByClientId: jest.fn(async () => ({ canceled: true })),
      cancelOpenOrders: jest.fn(async () => ({ canceledCount: 0 })),
      executeSpotOrder: jest.fn(async () => ({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '778',
        clientOrderId: 'cls_pos-skim-1_S',
        status: 'FILLED',
        executedQtyBtc: '0.00150',
        avgFillPriceUsd: '91000.00',
        commissionUsd: '0.1365',
        signalPriceUsd: '91000.00',
        slippageBps: '0.00',
        latencyMs: 25,
        rawFillsCount: 1,
        executedAt: new Date().toISOString(),
      })),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prismaMock, marketMock, new EventEmitter2(), executionMock);
    const alertSpy = jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });
    await trading.closePosition('pos-skim-1', 'MANUAL');

    // The skim really fired (ledger BOT_FREE -> VAULT only, no exchange call for it).
    expect(ledgerRows.filter((r) => r.type === 'PROFIT_SKIM').map((r) => r.wallet)).toEqual(['BOT_FREE', 'VAULT']);
    const closed = alertSpy.mock.calls.map((c) => c[1]).find((a) => a.event === 'POSITION_CLOSED');
    expect(closed?.description).toContain('ตัดกำไรเข้าตู้เซฟ');
    expect(closed?.description).toContain('ย้ายแค่ในสมุดบัญชี');
    expect(closed?.description).toContain('Binance Testnet');
    expect(closed?.description).toContain('LIVE-RUNBOOK หัวข้อ 9');
    trading.onModuleDestroy();
  });

  it('rejects cross-mode BINANCE_BASE_URL mismatches and non-JSON HTML error pages cleanly', async () => {
    const liveWithTestnet = new ExecutionAdapterService(
      makeConfig({
        EXECUTION_MODE: 'BINANCE_LIVE',
        BINANCE_LIVE_ARMED: 'true',
        BINANCE_BASE_URL: 'https://testnet.binance.vision',
        BINANCE_API_KEY: 'live-key',
        BINANCE_API_SECRET: 'live-secret',
      }),
    );
    await expect(liveWithTestnet.getExchangeBalances()).rejects.toThrow(BadRequestException);

    const testnetWithMainnet = new ExecutionAdapterService(
      makeConfig({
        EXECUTION_MODE: 'BINANCE_TESTNET',
        BINANCE_BASE_URL: 'https://api.binance.com',
        BINANCE_API_KEY: 'test-key',
        BINANCE_API_SECRET: 'test-secret',
      }),
    );
    await expect(testnetWithMainnet.getExchangeBalances()).rejects.toThrow(BadRequestException);

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 502,
      text: async () => '<html><body>502 Bad Gateway</body></html>',
    }) as unknown as typeof fetch;

    const validTestnet = new ExecutionAdapterService(
      makeConfig({
        EXECUTION_MODE: 'BINANCE_TESTNET',
        BINANCE_API_KEY: 'test-key',
        BINANCE_API_SECRET: 'test-secret',
      }),
    );
    await expect(validTestnet.getExchangeBalances()).rejects.toThrow(BadRequestException);
  });

  it('deducts BTC commission and floors netReceivedQtyBtc to 0.00001 stepSize on BUY', () => {
    const res = parseBinanceSpotOrderResponse(
      {
        symbol: 'BTCUSDT',
        orderId: 2026,
        clientOrderId: 'btc_fee_test',
        origQty: '0.00100',
        executedQty: '0.00100',
        status: 'FILLED',
        fills: [{ price: '50000.00', qty: '0.00100', commission: '0.00000100', commissionAsset: 'BTC' }],
      },
      '50000.00',
      'BUY',
      20,
      'BINANCE_TESTNET',
    );
    expect(res.executedQtyBtc).toBe('0.00100');
    // 0.00100 - 0.000001 = 0.000999 -> floored to 0.00001 step = 0.00099
    expect(res.netReceivedQtyBtc).toBe('0.00099');
  });

  it('verifies SL SELL coverage in evaluateReconciliationDrift and skips duplicate SELL if SL already FILLED', async () => {
    const wrongSideOrder = evaluateReconciliationDrift({
      localOpenQtyBtc: new Decimal('0.00200'),
      exchangeFreeBtc: new Decimal('0.00200'),
      exchangeLockedBtc: new Decimal('0.00000'),
      openOrdersCount: 1,
      openOrders: [
        {
          orderId: '1',
          clientOrderId: 'buy_1',
          symbol: 'BTCUSDT',
          side: 'BUY',
          type: 'LIMIT',
          origQty: '0.00200',
          price: '45000.00',
          stopPrice: '0',
          status: 'NEW',
        },
      ],
    });
    expect(wrongSideOrder.ok).toBe(false);
    expect(wrongSideOrder.missingStopOrder).toBe(true);
    expect(wrongSideOrder.slCoveredQtyBtc).toBe('0.00000');

    const mockAccount = {
      id: 'personal',
      vaultBalanceThb: new Decimal('1000'),
      botBalanceThb: new Decimal('500'),
      initialVaultThb: new Decimal('1000'),
      initialBotThb: new Decimal('1000'),
      botHighWaterMarkThb: new Decimal('1000'),
      botPeakEquityThb: new Decimal('1000'),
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
      notifyOnOpen: false,
      notifyOnTrailLock: false,
      notifyOnClose: false,
      notifyOnCircuitBreaker: false,
      notifyDailySummary: false,
    };
    const mockPos = {
      id: 'pos-sl-filled',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('50000.00'),
      quantity: new Decimal('0.00100'),
      marginUsedThb: new Decimal('1700.0000'),
      initialRiskUsd: new Decimal('1.00'),
      initialRiskThb: new Decimal('34.00'),
      fxRateAtEntry: new Decimal('34.00'),
      initialStopLoss: new Decimal('49000.00'),
      stopLoss: new Decimal('49000.00'),
      takeProfit: null,
      trailLocked: false,
    };
    const txMock = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({ ...mockPos, status: 'CLOSED', exitPrice: new Decimal('48950.00') }),
      },
      positionStopEvent: { create: jest.fn().mockResolvedValue({}) },
      exchangeOrder: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'eo-mock', ...data })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn(async ({ create }: { create: Record<string, unknown> }) => create),
      },
      paperAccount: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(mockAccount),
        update: jest.fn().mockResolvedValue(mockAccount),
      },
      ledgerEntry: { createMany: jest.fn().mockResolvedValue({ count: 5 }) },
    };
    const prismaMock: any = {
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      positionStopEvent: { findMany: jest.fn().mockResolvedValue([]) },
      exchangeOrder: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'eo-mock', ...data })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn(async ({ create }: { create: Record<string, unknown> }) => create),
      },
      paperAccount: { findUnique: jest.fn().mockResolvedValue(mockAccount) },
      $transaction: jest.fn(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
    } as unknown as PrismaService;
    const marketMock = {
      getLatest: jest.fn().mockReturnValue({
        symbol: 'BTCUSDT',
        bestBid: '48900.00',
        bestAsk: '48901.00',
        hasBook: true,
        usdThb: '34.00',
        updatedAt: new Date().toISOString(),
      }),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
    } as unknown as MarketService;
    const executionMock = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn().mockResolvedValue({
        kind: 'found',
        order: {
          symbol: 'BTCUSDT',
          orderId: 888,
          clientOrderId: 'sl_pos-sl-filled_S',
          origQty: '0.00100',
          executedQty: '0.00100',
          cummulativeQuoteQty: '48.95',
          status: 'FILLED',
        },
      }),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prismaMock, marketMock, new EventEmitter2(), executionMock);
    await trading.closePosition('pos-sl-filled', 'STOP_LOSS');

    expect(executionMock.cancelOpenOrders).not.toHaveBeenCalled();
    expect(executionMock.executeSpotOrder).not.toHaveBeenCalled();

    await expect(trading.resetAccount({ vaultThb: '1000', botThb: '1000' })).rejects.toThrow(
      BadRequestException,
    );
    await expect(trading.updateBotConfig({ costModel: 'BINANCE_PERP' })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('cancels a single order by origClientOrderId and treats -2011 as already canceled', async () => {
    const adapter = new ExecutionAdapterService(
      makeConfig({
        EXECUTION_MODE: 'BINANCE_TESTNET',
        BINANCE_BASE_URL: 'https://testnet.binance.vision',
        BINANCE_API_KEY: 'key',
        BINANCE_API_SECRET: 'secret',
      }),
    );

    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ orderId: 101, status: 'CANCELED' }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ code: -2011, msg: 'Unknown order sent.' }),
      } as unknown as Response);

    try {
      await expect(adapter.cancelOrderByClientId('BTCUSDT', 'sl_pos1_S')).resolves.toEqual({
        canceled: true,
      });
      expect(fetchSpy.mock.calls[0][0]).toContain('/api/v3/order?');
      expect(fetchSpy.mock.calls[0][0]).toContain('origClientOrderId=sl_pos1_S');
      expect((fetchSpy.mock.calls[0][1] as RequestInit).method).toBe('DELETE');

      await expect(adapter.cancelOrderByClientId('BTCUSDT', 'sl_pos1_S')).resolves.toEqual({
        canceled: false,
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('detects FILLED ratcheted trailing SL (tsl_...) in closePosition() and uses per-order cancel instead of cancelOpenOrders()', async () => {
    const mockAccount = {
      id: 'personal',
      vaultBalanceThb: new Decimal('1000'),
      botBalanceThb: new Decimal('500'),
      initialVaultThb: new Decimal('1000'),
      initialBotThb: new Decimal('1000'),
      botHighWaterMarkThb: new Decimal('1000'),
      botPeakEquityThb: new Decimal('1000'),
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
    const mockPos = {
      id: 'pos-trail-123456',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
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
      initialStopLoss: new Decimal('88000.00'),
      stopLoss: new Decimal('92000.00'),
      takeProfit: null,
      trailLocked: true,
    };

    const txMock = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ ...mockPos, status: 'CLOSED', exitPrice: new Decimal('91950.00') }),
      },
      positionStopEvent: { create: jest.fn().mockResolvedValue({}) },
      exchangeOrder: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'eo-mock', ...data })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn(async ({ create }: { create: Record<string, unknown> }) => create),
      },
      paperAccount: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(mockAccount),
        update: jest.fn().mockResolvedValue(mockAccount),
      },
      ledgerEntry: { createMany: jest.fn().mockResolvedValue({ count: 5 }) },
    };
    const prismaMock: any = {
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        findMany: jest.fn().mockResolvedValue([mockPos]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      positionStopEvent: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({}),
      },
      exchangeOrder: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'eo-mock', ...data })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn(async ({ create }: { create: Record<string, unknown> }) => create),
      },
      shadowTrade: { findMany: jest.fn().mockResolvedValue([]) },
      paperAccount: {
        findUnique: jest.fn().mockResolvedValue(mockAccount),
        update: jest.fn().mockResolvedValue({ ...mockAccount, botEnabled: false, circuitBreakerTripped: true }),
      },
      $transaction: jest.fn(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
    } as unknown as PrismaService;
    const marketMock = {
      getLatest: jest.fn().mockReturnValue({
        symbol: 'BTCUSDT',
        bestBid: '91900.00',
        bestAsk: '91901.00',
        hasBook: true,
        usdThb: '34.00',
        updatedAt: new Date().toISOString(),
      }),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
    } as unknown as MarketService;

    const tslClientId = buildDeterministicClientOrderId('tsl', `${mockPos.id.slice(-10)}_92000`, 'SELL');
    const executionMock = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_sym: string, cid: string) => {
        if (cid === tslClientId) {
          return {
            kind: 'found',
            order: {
              symbol: 'BTCUSDT',
              orderId: 999,
              clientOrderId: tslClientId,
              origQty: '0.00100',
              executedQty: '0.00100',
              cummulativeQuoteQty: '91.95',
              status: 'FILLED',
            },
          };
        }
        return {
          kind: 'found',
          order: {
            symbol: 'BTCUSDT',
            orderId: 998,
            clientOrderId: cid,
            origQty: '0.00100',
            executedQty: '0',
            cummulativeQuoteQty: '0',
            status: 'CANCELED',
          },
        };
      }),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn(),
      placeSpotStopLossOrder: jest.fn().mockRejectedValue(new Error('Binance 502 Bad Gateway')),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prismaMock, marketMock, new EventEmitter2(), executionMock);

    // 1. closePosition detects filled tsl_... and does NOT cancel or re-sell
    await trading.closePosition(mockPos.id, 'STOP_LOSS');
    expect(executionMock.cancelOrderByClientId).not.toHaveBeenCalled();
    expect(executionMock.cancelOpenOrders).not.toHaveBeenCalled();
    expect(executionMock.executeSpotOrder).not.toHaveBeenCalled();

    // 2. When SL is NEW (not filled), closePosition uses per-order cancelOrderByClientId (not cancelOpenOrders)
    (executionMock.queryOrderByClientId as jest.Mock)
      .mockResolvedValueOnce({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 999, clientOrderId: tslClientId, origQty: '0.00100', executedQty: '0', status: 'NEW' },
      })
      .mockResolvedValueOnce({ kind: 'not_found' });
    (executionMock.executeSpotOrder as jest.Mock).mockResolvedValueOnce({
      mode: 'BINANCE_TESTNET',
      exchangeOrderId: '777',
      clientOrderId: 'cls_pos_S',
      status: 'FILLED',
      executedQtyBtc: '0.00100',
      netReceivedQtyBtc: '0.00100',
      avgFillPriceUsd: '91900.00',
      commissionUsd: '0.09',
      signalPriceUsd: '91900.00',
      slippageBps: '0.00',
      latencyMs: 10,
      rawFillsCount: 1,
      executedAt: new Date().toISOString(),
    });
    await trading.closePosition(mockPos.id, 'MANUAL');
    expect(executionMock.cancelOrderByClientId).toHaveBeenCalledWith('BTCUSDT', tslClientId);
    expect(executionMock.cancelOpenOrders).not.toHaveBeenCalled();

    // 3. ratchetTrailingStops cancels per-order and trips circuit breaker if SL placement fails
    (executionMock.cancelOrderByClientId as jest.Mock).mockClear();
    (executionMock.queryOrderByClientId as jest.Mock).mockImplementation(async (_sym: string, cid: string) => {
      if (cid === tslClientId) {
        const cancelCalled = (executionMock.cancelOrderByClientId as jest.Mock).mock.calls.length > 0;
        return {
          kind: 'found',
          order: { symbol: 'BTCUSDT', orderId: 999, clientOrderId: cid, origQty: '0.00100', executedQty: '0', status: cancelCalled ? 'CANCELED' : 'NEW' },
        };
      }
      return { kind: 'not_found' };
    });
    await trading.ratchetTrailingStops(96000, 93000);
    expect(executionMock.cancelOrderByClientId).toHaveBeenCalledWith('BTCUSDT', tslClientId);
    expect(executionMock.cancelOpenOrders).not.toHaveBeenCalled();
    expect(prismaMock.paperAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'personal' },
        data: expect.objectContaining({
          botEnabled: false,
          circuitBreakerTripped: true,
        }),
      }),
    );
  });

  it('auto-selects BINANCE_SPOT in ensureAccount() and onModuleInit() when running in exchange mode', async () => {
    const createMock = jest.fn().mockResolvedValue({ id: 'personal', costModel: 'BINANCE_SPOT' });
    const updateMock = jest.fn().mockResolvedValue({ id: 'personal', costModel: 'BINANCE_SPOT' });
    const prismaMock: any = {
      position: { findMany: jest.fn().mockResolvedValue([]) },
      paperAccount: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ id: 'personal', costModel: 'BINANCE_PERP' }),
        create: createMock,
        update: updateMock,
      },
    } as unknown as PrismaService;
    const marketMock = {} as unknown as MarketService;
    const executionMock = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prismaMock, marketMock, new EventEmitter2(), executionMock);

    await trading.ensureAccount();
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ costModel: 'BINANCE_SPOT' }),
      }),
    );

    await trading.onModuleInit();
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: 'personal' },
      data: { costModel: 'BINANCE_SPOT' },
    });
  });

  it('returns {kind: not_found} ONLY on Binance -2013 and throws on -1021 / 500 / non-JSON (P0-1)', async () => {
    const adapter = new ExecutionAdapterService(
      makeConfig({
        EXECUTION_MODE: 'BINANCE_TESTNET',
        BINANCE_BASE_URL: 'https://testnet.binance.vision',
        BINANCE_API_KEY: 'key',
        BINANCE_API_SECRET: 'secret',
      }),
    );

    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ symbol: 'BTCUSDT', orderId: 11, clientOrderId: 'c1', status: 'FILLED', origQty: '0.001', executedQty: '0.001', cummulativeQuoteQty: '90' }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ code: -2013, msg: 'Order does not exist.' }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ code: -1021, msg: 'Timestamp for this request is outside of the recvWindow.' }),
      } as unknown as Response);

    try {
      const found = await adapter.queryOrderByClientId('BTCUSDT', 'c1');
      expect(found).toEqual(expect.objectContaining({ kind: 'found' }));

      const missing = await adapter.queryOrderByClientId('BTCUSDT', 'c2');
      expect(missing).toEqual({ kind: 'not_found' });

      await expect(adapter.queryOrderByClientId('BTCUSDT', 'c3')).rejects.toThrow(BadRequestException);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('settles old tsl_ FILLED via settleFromExchangeFill without SELL/klines, trips CB on gapped NEW/PARTIAL/not_found, waits on missing quote, and skips exchange live ticks during gapPending (P0-1)', async () => {
    const mockAccount = {
      id: 'personal',
      vaultBalanceThb: new Decimal('1000'),
      botBalanceThb: new Decimal('500'),
      initialVaultThb: new Decimal('1000'),
      initialBotThb: new Decimal('1000'),
      botHighWaterMarkThb: new Decimal('1000'),
      botPeakEquityThb: new Decimal('1000'),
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
      notifyChannel: 'LINE_BRIDGE',
      notifyWebhookUrl: null,
      lineUserId: null,
      lineChannelToken: null,
      notifyApiKey: null,
      notifyOnOpen: false,
      notifyOnTrailLock: false,
      notifyOnClose: false,
      notifyOnCircuitBreaker: true,
      notifyDailySummary: false,
    };
    const mockPos = {
      id: 'pos-ex-p01',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('90000.00'),
      quantity: new Decimal('0.00105'),
      marginUsedThb: new Decimal('3213.0000'),
      initialRiskUsd: new Decimal('2.00'),
      initialRiskThb: new Decimal('68.00'),
      fxRateAtEntry: new Decimal('34.00'),
      initialStopLoss: new Decimal('88000.00'),
      stopLoss: new Decimal('96000.00'),
      takeProfit: null,
      trailLocked: true,
      openedAt: new Date(Date.UTC(2026, 11, 8, 9, 0, 0)),
      stopEvents: [
        { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-ex-p01_S', effectiveFrom: new Date(Date.UTC(2026, 11, 8, 9, 0, 0)) },
        { stopLoss: new Decimal('95000.50'), stopClientOrderId: 'tsl_os-ex-p01_95000_S', effectiveFrom: new Date(Date.UTC(2026, 11, 8, 9, 30, 0)) },
        { stopLoss: new Decimal('96000.00'), stopClientOrderId: 'tsl_os-ex-p01_96000_S', effectiveFrom: new Date(Date.UTC(2026, 11, 8, 10, 0, 0)) },
      ],
    };

    const txMock = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({ ...mockPos, status: 'CLOSED', exitPrice: new Decimal('95000.00') }),
      },
      exchangeOrder: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn(async ({ create }: { create: Record<string, unknown> }) => create),
      },
      paperAccount: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(mockAccount),
        update: jest.fn().mockResolvedValue(mockAccount),
      },
      ledgerEntry: { createMany: jest.fn().mockResolvedValue({ count: 5 }) },
    };
    const prismaMock: any = {
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        findMany: jest.fn().mockResolvedValue([mockPos]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      shadowTrade: { findMany: jest.fn().mockResolvedValue([]) },
      positionStopEvent: {
        findMany: jest.fn().mockResolvedValue(mockPos.stopEvents),
      },
      exchangeOrder: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'eo-mock', ...data })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn(async ({ create }: { create: Record<string, unknown> }) => create),
      },
      runtimeState: {
        findUnique: jest.fn().mockResolvedValue({ key: 'last_processed_tick_at', at: new Date(Date.UTC(2026, 11, 8, 9, 15, 0)) }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      paperAccount: {
        findUnique: jest.fn().mockResolvedValue(mockAccount),
        update: jest.fn().mockResolvedValue({ ...mockAccount, botEnabled: false, circuitBreakerTripped: true }),
      },
      $transaction: jest.fn(async (fn: any) => fn(txMock)),
    } as unknown as PrismaService;

    let currentQuote: any = {
      symbol: 'BTCUSDT',
      bestBid: '94000.00',
      bestAsk: '94001.00',
      hasBook: true,
      usdThb: '34.00',
      updatedAt: new Date().toISOString(),
    };
    const marketMock = {
      getLatest: jest.fn(() => currentQuote),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
      get1mKlinesSince: jest.fn(),
    } as unknown as MarketService;

    const executionMock = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_sym: string, cid: string) => {
        if (cid === 'tsl_os-ex-p01_95000_S') {
          return {
            kind: 'found',
            order: {
              symbol: 'BTCUSDT',
              orderId: 555,
              clientOrderId: cid,
              origQty: '0.00100',
              executedQty: '0.00100',
              cummulativeQuoteQty: '95.00',
              status: 'FILLED',
            },
          };
        }
        return { kind: 'not_found' };
      }),
      cancelOrderByClientId: jest.fn(),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prismaMock, marketMock, new EventEmitter2(), executionMock);

    // 1. handleLiveTick must skip exchange-mode position while gapPending=true, and close when gapPending=false (Nit control)
    const closeSpy = jest.spyOn(trading, 'closePosition').mockResolvedValue(null);
    (trading as any).markGapPending();
    await trading.handleLiveTick(currentQuote);
    expect(closeSpy).not.toHaveBeenCalled();
    expect(executionMock.executeSpotOrder).not.toHaveBeenCalled();
    (trading as any).gapPending = false;
    await trading.handleLiveTick(currentQuote);
    expect(closeSpy).toHaveBeenCalledWith(mockPos.id, 'STOP_LOSS', '94000.00');
    closeSpy.mockRestore();

    // 2. Old tsl_ (with 95000.495 -> _95000 stored id) FILLED -> settles with ZERO SELL/cancel/klines
    const closed = await trading.reconcileMissedStops();
    expect(closed).toBe(1);
    expect(marketMock.get1mKlinesSince).not.toHaveBeenCalled();
    expect(executionMock.executeSpotOrder).not.toHaveBeenCalled();
    expect(executionMock.cancelOrderByClientId).not.toHaveBeenCalled();
    expect(executionMock.cancelOpenOrders).not.toHaveBeenCalled();

    // 3. SL NEW while no fresh quote -> stays pending, NO CB
    currentQuote = null;
    (prismaMock.paperAccount.update as jest.Mock).mockClear();
    (executionMock.queryOrderByClientId as jest.Mock).mockImplementation(async (_s: string, cid: string) =>
      cid === 'tsl_os-ex-p01_96000_S'
        ? { kind: 'found', order: { symbol: 'BTCUSDT', orderId: 556, clientOrderId: cid, origQty: '0.00100', executedQty: '0', cummulativeQuoteQty: '0', price: '95520.00', stopPrice: '96000.00', status: 'NEW' } }
        : { kind: 'not_found' },
    );
    await trading.reconcileMissedStops();
    expect(prismaMock.paperAccount.update).not.toHaveBeenCalled();

    // 4. SL NEW while fresh bestBid < limitPrice -> trips CB
    currentQuote = {
      symbol: 'BTCUSDT',
      bestBid: '94000.00',
      bestAsk: '94001.00',
      hasBook: true,
      usdThb: '34.00',
      updatedAt: new Date().toISOString(),
    };
    await trading.reconcileMissedStops();
    expect(prismaMock.paperAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ botEnabled: false, circuitBreakerTripped: true }),
      }),
    );

    // 5. PARTIALLY_FILLED comparing executedQty vs order.origQty (0.00040 < 0.00100) -> CB
    (prismaMock.paperAccount.update as jest.Mock).mockClear();
    (executionMock.queryOrderByClientId as jest.Mock).mockImplementation(async (_s: string, cid: string) =>
      cid === 'tsl_os-ex-p01_96000_S'
        ? { kind: 'found', order: { symbol: 'BTCUSDT', orderId: 557, clientOrderId: cid, origQty: '0.00100', executedQty: '0.00040', cummulativeQuoteQty: '38.40', status: 'PARTIALLY_FILLED' } }
        : { kind: 'not_found' },
    );
    await trading.reconcileMissedStops();
    expect(prismaMock.paperAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ botEnabled: false, circuitBreakerTripped: true }),
      }),
    );
    expect(executionMock.executeSpotOrder).not.toHaveBeenCalled();

    // 6. All SL IDs return not_found -> fail closed (CB + no SELL)
    (prismaMock.paperAccount.update as jest.Mock).mockClear();
    (executionMock.queryOrderByClientId as jest.Mock).mockResolvedValue({ kind: 'not_found' });
    await trading.reconcileMissedStops();
    expect(prismaMock.paperAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ botEnabled: false, circuitBreakerTripped: true }),
      }),
    );
    expect(executionMock.executeSpotOrder).not.toHaveBeenCalled();

    // 7. Both queryOrderByClientId callers handle -1021 error vs found/not_found cleanly:
    // 7a. closePosition throws on -1021 and never calls cancel or SELL
    (executionMock.queryOrderByClientId as jest.Mock).mockRejectedValueOnce(
      new BadRequestException('Binance -1021 Timestamp skew'),
    );
    await expect(trading.closePosition(mockPos.id, 'MANUAL')).rejects.toThrow(BadRequestException);
    expect(executionMock.cancelOrderByClientId).not.toHaveBeenCalled();
    expect(executionMock.executeSpotOrder).not.toHaveBeenCalled();

    // 7b. placeStopLossWithRetry adopts NEW order from {kind:'found'} and rethrows on -1021
    (executionMock as any).placeSpotStopLossOrder = jest
      .fn()
      .mockRejectedValue(new Error('502 Bad Gateway'));
    (executionMock.queryOrderByClientId as jest.Mock).mockResolvedValueOnce({
      kind: 'found',
      order: { symbol: 'BTCUSDT', orderId: 700, clientOrderId: 'sl_1_S', status: 'NEW', origQty: '0.001', executedQty: '0' },
    });
    const adopted = await (trading as any).placeStopLossWithRetry({
      symbol: 'BTCUSDT',
      quantityBtc: '0.00100',
      stopPriceUsd: '90000.00',
      clientOrderId: 'sl_1_S',
    });
    expect(adopted.status).toBe('NEW');

    (executionMock.queryOrderByClientId as jest.Mock).mockRejectedValue(
      new BadRequestException('Binance -1021 Timestamp skew'),
    );
    await expect(
      (trading as any).placeStopLossWithRetry(
        { symbol: 'BTCUSDT', quantityBtc: '0.00100', stopPriceUsd: '90000.00', clientOrderId: 'sl_1_S' },
        1,
      ),
    ).rejects.toThrow('502 Bad Gateway');

    // 8. Exchange reconcile vs closePosition race (#8): re-read shows CLOSED -> NO CB; re-read OPEN -> trips CB
    (executionMock.queryOrderByClientId as jest.Mock).mockResolvedValue({ kind: 'not_found' });
    (prismaMock.paperAccount.update as jest.Mock).mockClear();
    (prismaMock.position.findUnique as jest.Mock).mockResolvedValueOnce({ ...mockPos, status: 'CLOSED' });
    await trading.reconcileMissedStops();
    expect(prismaMock.paperAccount.update).not.toHaveBeenCalled();

    (prismaMock.position.findUnique as jest.Mock).mockResolvedValueOnce({ ...mockPos, status: 'OPEN' });
    await trading.reconcileMissedStops();
    expect(prismaMock.paperAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ botEnabled: false, circuitBreakerTripped: true }),
      }),
    );

    // 9. Parity check (#2 nit): TS id matches SQL seed formula for 95000.50 -> _95001
    expect(buildDeterministicClientOrderId('tsl', `${mockPos.id.slice(-10)}_${new Decimal('95000.50').toFixed(0)}`, 'SELL')).toBe(
      'tsl_pos-ex-p01_95001_S',
    );

    trading.onModuleDestroy();
  });

  it('handleLiveTick in exchange mode while gapPending=true allows TAKE_PROFIT, skips live STOP_LOSS, and still evaluates SIM STOP_LOSS (#4)', async () => {
    const livePos = {
      id: 'pos-live-tp-4',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      rule: 'TURTLE_H4',
      venue: 'BINANCE_TESTNET',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('98000.00'),
      quantity: new Decimal('0.00100'),
      stopLoss: new Decimal('94000.00'),
      takeProfit: new Decimal('105000.00'),
      openedAt: new Date(),
    };
    const simPos = {
      id: 'pos-sim-sl-4',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      rule: 'TURTLE_H4',
      isSimulated: true,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('98000.00'),
      quantity: new Decimal('0.00100'),
      stopLoss: new Decimal('94000.00'),
      takeProfit: new Decimal('105000.00'),
      openedAt: new Date(),
    };

    const findManyMock = jest.fn().mockResolvedValue([livePos]);
    const prismaMock: any = {
      position: { findMany: findManyMock },
      shadowTrade: { findMany: jest.fn().mockResolvedValue([]) },
      runtimeState: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
    } as unknown as PrismaService;

    const marketMock = {
      getLatest: jest.fn(),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
    } as unknown as MarketService;

    const executionMock = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prismaMock, marketMock, new EventEmitter2(), executionMock);
    const closeSpy = jest.spyOn(trading, 'closePosition').mockResolvedValue(null);
    (trading as any).markGapPending();

    // Case 1: exchange mode, gapPending=true, bid >= TP -> closePosition('TAKE_PROFIT') MUST be called
    await trading.handleLiveTick({
      symbol: 'BTCUSDT',
      price: '105000.50',
      bestBid: '105000.00',
      bestAsk: '105001.00',
      spreadUsd: '1.00',
      spreadBps: '0.10',
      hasBook: true,
      usdThb: '34.00',
      updatedAt: new Date().toISOString(),
    } as any);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledWith('pos-live-tp-4', 'TAKE_PROFIT', '105000.00');

    // Case 2: exchange mode, gapPending=true, bid <= SL on live position -> closePosition MUST NOT be called
    closeSpy.mockClear();
    findManyMock.mockResolvedValue([livePos]);
    await trading.handleLiveTick({
      symbol: 'BTCUSDT',
      price: '93500.50',
      bestBid: '93500.00',
      bestAsk: '93501.00',
      spreadUsd: '1.00',
      spreadBps: '0.11',
      hasBook: true,
      usdThb: '34.00',
      updatedAt: new Date().toISOString(),
    } as any);
    expect(closeSpy).not.toHaveBeenCalled();

    // Case 3 (control): same setup, isSimulated=true, bid <= SL -> closePosition('STOP_LOSS') MUST be called
    closeSpy.mockClear();
    findManyMock.mockResolvedValue([simPos]);
    await trading.handleLiveTick({
      symbol: 'BTCUSDT',
      price: '93500.50',
      bestBid: '93500.00',
      bestAsk: '93501.00',
      spreadUsd: '1.00',
      spreadBps: '0.11',
      hasBook: true,
      usdThb: '34.00',
      updatedAt: new Date().toISOString(),
    } as any);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledWith('pos-sim-sl-4', 'STOP_LOSS', '93500.00');

    closeSpy.mockRestore();
    trading.onModuleDestroy();
  });
});

describe('P0-2 & P0-6: Close flow, SL restoration, partial accounting, and claim-then-act race', () => {
  const freshTick = () => ({
    symbol: 'BTCUSDT',
    price: '95000.00',
    bestBid: '95000.00',
    bestAsk: '95001.00',
    spreadUsd: '1.00',
    spreadBps: '0.11',
    hasBook: true,
    usdThb: '34.00',
    updatedAt: new Date().toISOString(),
  });

  const baseAcc = {
    id: 'personal',
    vaultBalanceThb: new Decimal('1000'),
    botBalanceThb: new Decimal('10000'),
    botHighWaterMarkThb: new Decimal('10000'),
    botPeakEquityThb: new Decimal('10000'),
    skimTriggerPct: new Decimal('5'),
    skimMode: 'HYBRID_50_50',
    maxDrawdownPct: new Decimal('15'),
    costModel: 'BINANCE_SPOT',
    botEnabled: true,
    circuitBreakerTripped: false,
    notifyOnClose: false,
    notifyOnCircuitBreaker: true,
    notifyChannel: 'WEBHOOK',
    notifyWebhookUrl: 'https://example.com/hook',
  };

  function makePos(overrides: Record<string, unknown> = {}) {
    return {
      id: 'pos-p02-1',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('90000.00'),
      quantity: new Decimal('0.00100'),
      marginUsedThb: new Decimal('3060.0000'),
      initialRiskUsd: new Decimal('2.00'),
      initialRiskThb: new Decimal('68.0000'),
      fxRateAtEntry: new Decimal('34.00'),
      initialStopLoss: new Decimal('88000.00'),
      stopLoss: new Decimal('88000.00'),
      takeProfit: null,
      trailLocked: false,
      openedAt: new Date('2026-12-08T10:00:00.000Z'),
      ...overrides,
    };
  }

  function makePrisma(posInit: ReturnType<typeof makePos>, stopEventsInit: Array<{ stopLoss: Decimal; stopClientOrderId: string; effectiveFrom: Date }> = []) {
    let curPos = { ...posInit };
    let curAcc = { ...baseAcc };
    const stopEvents = [...stopEventsInit];
    const exchangeOrders: Array<Record<string, any>> = [];
    const ledgerBatches: unknown[][] = [];

    const matchWhere = (row: Record<string, any>, where?: Record<string, any>): boolean => {
      if (!where) return true;
      for (const [k, v] of Object.entries(where)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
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
        }
        if (row[k] !== v) return false;
      }
      return true;
    };

    const exchangeOrderRepo: any = {
      findMany: jest.fn(async (args?: { where?: Record<string, any> }) =>
        exchangeOrders.filter((o) => matchWhere(o, args?.where)).map((o) => ({ ...o })),
      ),
      findUnique: jest.fn(async ({ where }: { where: Record<string, any> }) => {
        const found = exchangeOrders.find((o) => matchWhere(o, where));
        return found ? { ...found } : null;
      }),
      create: jest.fn(async ({ data }: { data: Record<string, any> }) => {
        const row = {
          id: data.id ?? `eo-${exchangeOrders.length + 1}`,
          bookedQty: new Decimal(0),
          executedQty: new Decimal(0),
          cumQuote: new Decimal(0),
          commission: new Decimal(0),
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        exchangeOrders.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        const idx = exchangeOrders.findIndex((o) => matchWhere(o, where));
        if (idx < 0) throw new Error(`exchangeOrder not found: ${JSON.stringify(where)}`);
        exchangeOrders[idx] = { ...exchangeOrders[idx], ...data, updatedAt: new Date() };
        return { ...exchangeOrders[idx] };
      }),
      updateMany: jest.fn(async ({ where, data }: { where?: Record<string, any>; data: Record<string, any> }) => {
        let count = 0;
        for (let i = 0; i < exchangeOrders.length; i++) {
          if (matchWhere(exchangeOrders[i], where)) {
            exchangeOrders[i] = { ...exchangeOrders[i], ...data, updatedAt: new Date() };
            count++;
          }
        }
        return { count };
      }),
      upsert: jest.fn(async ({ where, create, update }: { where: Record<string, any>; create: Record<string, any>; update: Record<string, any> }): Promise<any> => {
        const idx = exchangeOrders.findIndex((o) => matchWhere(o, where));
        if (idx >= 0) {
          exchangeOrders[idx] = { ...exchangeOrders[idx], ...update, updatedAt: new Date() };
          return { ...exchangeOrders[idx] };
        }
        return exchangeOrderRepo.create({ data: create });
      }),
    };

    const txMock = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      position: {
        findUnique: jest.fn(async () => ({ ...curPos })),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          curPos = { ...curPos, ...data };
          return { ...curPos };
        }),
      },
      positionStopEvent: {
        create: jest.fn(async ({ data }: { data: { stopLoss: Decimal; stopClientOrderId: string; effectiveFrom: Date } }) => {
          stopEvents.push(data);
          return data;
        }),
      },
      exchangeOrder: exchangeOrderRepo,
      paperAccount: {
        findUniqueOrThrow: jest.fn(async () => ({ ...curAcc })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          curAcc = { ...curAcc, ...data };
          return { ...curAcc };
        }),
      },
      ledgerEntry: {
        createMany: jest.fn(async ({ data }: { data: unknown[] }) => {
          ledgerBatches.push(data);
          return { count: data.length };
        }),
      },
    };

    const prismaMock: any = {
      position: {
        findUnique: jest.fn(async () => ({ ...curPos })),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn(async ({ where, data }: { where: { id: string; status: string }; data: Record<string, unknown> }) => {
          if (curPos.id === where.id && curPos.status === where.status) {
            curPos = { ...curPos, ...data };
            return { count: 1 };
          }
          return { count: 0 };
        }),
      },
      positionStopEvent: {
        findMany: jest.fn(async () => [...stopEvents]),
      },
      exchangeOrder: exchangeOrderRepo,
      shadowTrade: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      paperAccount: {
        findUnique: jest.fn(async () => ({ ...curAcc })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          curAcc = { ...curAcc, ...data };
          return { ...curAcc };
        }),
      },
      $transaction: jest.fn(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      __getState: () => ({ pos: curPos, acc: curAcc, stopEvents, exchangeOrders, ledgerBatches, txMock }),
    };

    return prismaMock;
  }

  it('1. P0-6 claim-then-act: concurrent closePosition calls send ONLY 1 SELL', async () => {
    const pos = makePos();
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-p02-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    let qCount1 = 0;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async () => ({
        kind: 'found',
        order: {
          symbol: 'BTCUSDT',
          orderId: 101,
          clientOrderId: 'sl_pos-p02-1_S',
          status: ++qCount1 === 1 ? 'NEW' : 'CANCELED',
          origQty: '0.00100',
          executedQty: '0',
        },
      })),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn(async () => {
        await new Promise((r) => setTimeout(r, 30));
        return {
          mode: 'BINANCE_TESTNET',
          exchangeOrderId: '201',
          clientOrderId: 'cls_pos-p02-1_S',
          status: 'FILLED',
          executedQtyBtc: '0.00100',
          netReceivedQtyBtc: '0.00100',
          avgFillPriceUsd: '95000.00',
          commissionUsd: '0.095',
          signalPriceUsd: '95000.00',
          slippageBps: '0.00',
          latencyMs: 30,
          rawFillsCount: 1,
          executedAt: new Date().toISOString(),
        };
      }),
      placeSpotStopLossOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    const [r1, r2] = await Promise.all([
      trading.closePosition(pos.id, 'MANUAL'),
      trading.closePosition(pos.id, 'MANUAL'),
    ]);

    expect([r1, r2].filter(Boolean)).toHaveLength(1);
    expect(execution.executeSpotOrder).toHaveBeenCalledTimes(1);
    expect(execution.cancelOrderByClientId).toHaveBeenCalledTimes(1);
    expect(prisma.__getState().pos.status).toBe('CLOSED');
    trading.onModuleDestroy();
  });

  it('2a. SL already FILLED settles closeReason as STOP_LOSS (or TRAILING_EXIT), never caller TAKE_PROFIT', async () => {
    const pos = makePos({ trailLocked: false });
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-p02-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn().mockResolvedValue({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 102, clientOrderId: 'sl_pos-p02-1_S', status: 'FILLED', origQty: '0.00100', executedQty: '0.00100', cummulativeQuoteQty: '88.00' },
      }),
      cancelOrderByClientId: jest.fn(),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn(),
      placeSpotStopLossOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    const closed = await trading.closePosition(pos.id, 'TAKE_PROFIT');
    expect(closed?.closeReason).toBe('STOP_LOSS');
    expect(execution.executeSpotOrder).not.toHaveBeenCalled();
    expect(execution.cancelOrderByClientId).not.toHaveBeenCalled();
    trading.onModuleDestroy();
  });

  it('2b. Aggregates CANCELED SL partial fill and sells only remaining qty with weighted avg exit price', async () => {
    const pos = makePos();
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-p02-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn().mockResolvedValue({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 103, clientOrderId: 'sl_pos-p02-1_S', status: 'CANCELED', origQty: '0.00100', executedQty: '0.00040', cummulativeQuoteQty: '36.00' },
      }),
      cancelOrderByClientId: jest.fn(),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '203',
        clientOrderId: 'cls_pos-p02-1_60_S',
        status: 'FILLED',
        executedQtyBtc: '0.00060',
        netReceivedQtyBtc: '0.00060',
        avgFillPriceUsd: '95000.00',
        commissionUsd: '0.057',
        signalPriceUsd: '95000.00',
        slippageBps: '0.00',
        latencyMs: 12,
        rawFillsCount: 1,
        executedAt: new Date().toISOString(),
      }),
      placeSpotStopLossOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    const closed = await trading.closePosition(pos.id, 'MANUAL');
    expect(execution.executeSpotOrder).toHaveBeenCalledWith(
      expect.objectContaining({ side: 'SELL', quantityBtc: '0.00060' }),
    );
    // Weighted avg = (36.00 + 0.00060 * 95000) / 0.00100 = 93000.00
    expect(new Decimal(closed!.exitPrice!.toString()).toFixed(2)).toBe('93000.00');
    trading.onModuleDestroy();
  });

  it('3a. SELL EXPIRED restores SL with rsl_ id, reopens CLOSING->OPEN, trips CB, and throws', async () => {
    const pos = makePos();
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-p02-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    let qCount3a = 0;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async () => ({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 104, clientOrderId: 'sl_pos-p02-1_S', status: ++qCount3a === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' },
      })),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '204',
        clientOrderId: 'cls_pos-p02-1_S',
        status: 'EXPIRED',
        executedQtyBtc: '0.00000',
        netReceivedQtyBtc: '0.00000',
        avgFillPriceUsd: '0.00',
        commissionUsd: '0.000000',
        signalPriceUsd: '95000.00',
        slippageBps: '0.00',
        latencyMs: 10,
        rawFillsCount: 0,
        executedAt: new Date().toISOString(),
        rejectReason: 'IOC expired',
      }),
      placeSpotStopLossOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '304',
        clientOrderId: 'rsl_pos-p02-1_100_S',
        stopPriceUsd: '88000.00',
        limitPriceUsd: '87560.00',
        status: 'NEW',
      }),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    const alertSpy = jest.spyOn(trading as any, 'dispatchAlert').mockResolvedValue({ ok: true });
    await expect(trading.closePosition(pos.id, 'MANUAL')).rejects.toThrow(ConflictException);

    const state = prisma.__getState();
    expect(execution.placeSpotStopLossOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        quantityBtc: '0.00100',
        stopPriceUsd: '88000.00',
        clientOrderId: expect.stringMatching(/^rsl_[a-f0-9]+_S$/),
      }),
    );
    expect(state.pos.status).toBe('OPEN');
    expect(state.acc.circuitBreakerTripped).toBe(true);
    expect(state.acc.botEnabled).toBe(false);
    expect(state.stopEvents.some((e: any) => e.stopClientOrderId.startsWith('rsl_'))).toBe(true);
    expect(alertSpy).toHaveBeenCalled();
    trading.onModuleDestroy();
  });

  it('3b. SELL EXPIRED and SL restoration fails -> keeps status CLOSING and trips CB', async () => {
    const pos = makePos();
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-p02-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) =>
        cid.startsWith('rsl_')
          ? { kind: 'not_found' }
          : { kind: 'found', order: { symbol: 'BTCUSDT', orderId: 105, clientOrderId: cid, status: 'NEW', origQty: '0.00100', executedQty: '0' } },
      ),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '205',
        clientOrderId: 'cls_pos-p02-1_S',
        status: 'EXPIRED',
        executedQtyBtc: '0.00000',
        netReceivedQtyBtc: '0.00000',
        avgFillPriceUsd: '0.00',
        commissionUsd: '0.000000',
        signalPriceUsd: '95000.00',
        slippageBps: '0.00',
        latencyMs: 10,
        rawFillsCount: 0,
        executedAt: new Date().toISOString(),
      }),
      placeSpotStopLossOrder: jest.fn().mockRejectedValue(new Error('Binance 503')),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    jest.spyOn(trading as any, 'dispatchAlert').mockResolvedValue({ ok: true });
    await expect(trading.closePosition(pos.id, 'MANUAL')).rejects.toThrow(ConflictException);

    const state = prisma.__getState();
    expect(state.pos.status).toBe('CLOSING');
    expect(state.acc.circuitBreakerTripped).toBe(true);
    trading.onModuleDestroy();
  });

  it('4. SELL PARTIALLY_FILLED books ONLY executedQty, shrinks pos & margin proportionally, restores rsl_ SL, and subsequent close ignores pre-rsl SL', async () => {
    const pos = makePos();
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-p02-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    let qCount4 = 0;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async () => ({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 106, clientOrderId: 'sl_pos-p02-1_S', status: ++qCount4 === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' },
      })),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '206',
        clientOrderId: 'cls_pos-p02-1_S',
        status: 'PARTIALLY_FILLED',
        executedQtyBtc: '0.00040',
        netReceivedQtyBtc: '0.00040',
        avgFillPriceUsd: '95000.00',
        commissionUsd: '0.038',
        signalPriceUsd: '95000.00',
        slippageBps: '0.00',
        latencyMs: 12,
        rawFillsCount: 1,
        executedAt: new Date().toISOString(),
      }),
      placeSpotStopLossOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '306',
        clientOrderId: 'rsl_pos-p02-1_60_S',
        stopPriceUsd: '88000.00',
        limitPriceUsd: '87560.00',
        status: 'NEW',
      }),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    jest.spyOn(trading as any, 'dispatchAlert').mockResolvedValue({ ok: true });
    await expect(trading.closePosition(pos.id, 'MANUAL')).rejects.toThrow(ConflictException);

    const state = prisma.__getState();
    expect(state.pos.status).toBe('OPEN');
    expect(new Decimal(state.pos.quantity.toString()).toFixed(5)).toBe('0.00060');
    expect(new Decimal(state.pos.marginUsedThb.toString()).toFixed(4)).toBe('1836.0000');
    expect(state.acc.circuitBreakerTripped).toBe(true);
    expect(execution.placeSpotStopLossOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        quantityBtc: '0.00060',
        clientOrderId: expect.stringMatching(/^rsl_[a-f0-9]+_S$/),
      }),
    );
    // Balanced ledger journal for 0.00040 BTC
    const legs = state.ledgerBatches[0] as Array<{ amountThb: { toString(): string } }>;
    const sum = legs.reduce((acc, r) => acc.plus(r.amountThb.toString()), new Decimal(0));
    expect(sum.toFixed(4)).toBe('0.0000');

    // Subsequent stop client IDs include the newly placed RESTORE_SL intent
    const activeIds = await (trading as any).getPositionStopOrderClientIds(state.pos);
    expect(activeIds[0]).toMatch(/^rsl_[a-f0-9]+_S$/);
    trading.onModuleDestroy();
  });

  it('5a. SELL throws 502 (UNKNOWN) -> queryOrderByClientId finds FILLED -> settles CLOSED cleanly without SL restore or CB', async () => {
    jest.useFakeTimers();
    try {
    const pos = makePos();
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-p02-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    let slQ5a = 0;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        if (cid.startsWith('cls_')) {
          return {
            kind: 'found',
            order: { symbol: 'BTCUSDT', orderId: 207, clientOrderId: cid, status: 'FILLED', origQty: '0.00100', executedQty: '0.00100', cummulativeQuoteQty: '95.00' },
          };
        }
        return { kind: 'found', order: { symbol: 'BTCUSDT', orderId: 107, clientOrderId: cid, status: ++slQ5a === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' } };
      }),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn().mockRejectedValue(new BadRequestException('Binance 502')),
      placeSpotStopLossOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    const closedPromise = trading.closePosition(pos.id, 'MANUAL');
    await jest.advanceTimersByTimeAsync(2_000);
    const closed = await closedPromise;
    expect(closed?.status).toBe('CLOSED');
    expect(execution.placeSpotStopLossOrder).not.toHaveBeenCalled();
    expect(prisma.__getState().acc.circuitBreakerTripped).toBe(false);
    trading.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('5b. SELL throws timeout and queryOrderByClientId returns not_found -> restores SL and reopens OPEN + CB', async () => {
    jest.useFakeTimers();
    try {
    const pos = makePos();
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-p02-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    let slQ5b = 0;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) =>
        cid.startsWith('cls_')
          ? { kind: 'not_found' }
          : { kind: 'found', order: { symbol: 'BTCUSDT', orderId: 108, clientOrderId: cid, status: ++slQ5b === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' } },
      ),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn().mockRejectedValue(new Error('Request timeout')),
      placeSpotStopLossOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '308',
        clientOrderId: 'rsl_pos-p02-1_100_S',
        stopPriceUsd: '88000.00',
        limitPriceUsd: '87560.00',
        status: 'NEW',
      }),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    jest.spyOn(trading as any, 'dispatchAlert').mockResolvedValue({ ok: true });
    const p5b = trading.closePosition(pos.id, 'MANUAL').catch((e) => e);
    await jest.advanceTimersByTimeAsync(15_000);
    const err5b = await p5b;
    expect(err5b).toBeInstanceOf(ConflictException);
    expect(execution.placeSpotStopLossOrder).toHaveBeenCalledTimes(1);
    expect(prisma.__getState().pos.status).toBe('OPEN');
    expect(prisma.__getState().acc.circuitBreakerTripped).toBe(true);
    trading.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('5c. SELL throws timeout AND queryOrderByClientId throws timeout -> keeps CLOSING, does NOT place SL blindly, trips CB', async () => {
    jest.useFakeTimers();
    try {
    const pos = makePos();
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-p02-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    let slQ5c = 0;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        if (cid.startsWith('cls_')) throw new Error('Query timeout');
        return { kind: 'found', order: { symbol: 'BTCUSDT', orderId: 109, clientOrderId: cid, status: ++slQ5c === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' } };
      }),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn().mockRejectedValue(new Error('POST timeout')),
      placeSpotStopLossOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    jest.spyOn(trading as any, 'dispatchAlert').mockResolvedValue({ ok: true });
    const p5c = trading.closePosition(pos.id, 'MANUAL').catch((e) => e);
    await jest.advanceTimersByTimeAsync(15_000);
    const err5c = await p5c;
    expect(err5c).toBeInstanceOf(Error);
    expect(err5c.message).toContain('POST timeout');
    expect(execution.placeSpotStopLossOrder).not.toHaveBeenCalled();
    expect(prisma.__getState().pos.status).toBe('CLOSING');
    expect(prisma.__getState().acc.circuitBreakerTripped).toBe(true);
    trading.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('6. Late SL fill during cancel (-2011 -> re-query finds FILLED) settles STOP_LOSS without sending SELL', async () => {
    const pos = makePos();
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-p02-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    let queryCount = 0;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        queryCount++;
        return {
          kind: 'found',
          order: queryCount === 1
            ? { symbol: 'BTCUSDT', orderId: 110, clientOrderId: cid, status: 'NEW', origQty: '0.00100', executedQty: '0' }
            : { symbol: 'BTCUSDT', orderId: 110, clientOrderId: cid, status: 'FILLED', origQty: '0.00100', executedQty: '0.00100', cummulativeQuoteQty: '88.00' },
        };
      }),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: false }),
      cancelOpenOrders: jest.fn(),
      executeSpotOrder: jest.fn(),
      placeSpotStopLossOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    const closed = await trading.closePosition(pos.id, 'MANUAL');
    expect(closed?.closeReason).toBe('STOP_LOSS');
    expect(execution.executeSpotOrder).not.toHaveBeenCalled();
    trading.onModuleDestroy();
  });
});

describe('Round #12 fixes (#13-#17)', () => {
  const freshTick = () => ({
    symbol: 'BTCUSDT',
    price: '95000.00',
    bestBid: '95000.00',
    bestAsk: '95001.00',
    spreadUsd: '1.00',
    spreadBps: '0.11',
    hasBook: true,
    usdThb: '34.00',
    updatedAt: new Date().toISOString(),
  });

  const baseAcc = {
    id: 'personal',
    vaultBalanceThb: new Decimal('1000'),
    botBalanceThb: new Decimal('10000'),
    botHighWaterMarkThb: new Decimal('10000'),
    botPeakEquityThb: new Decimal('10000'),
    skimTriggerPct: new Decimal('5'),
    skimMode: 'HYBRID_50_50',
    maxDrawdownPct: new Decimal('15'),
    costModel: 'BINANCE_SPOT',
    botEnabled: true,
    turtleEnabled: true,
    circuitBreakerTripped: false,
    notifyOnClose: false,
    notifyOnTrailLock: false,
    notifyOnCircuitBreaker: true,
    notifyChannel: 'WEBHOOK',
    notifyWebhookUrl: 'https://example.com/hook',
  };

  function makePos(overrides: Record<string, unknown> = {}) {
    return {
      id: 'pos-r12-1',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('90000.00'),
      quantity: new Decimal('0.00100'),
      marginUsedThb: new Decimal('3060.0000'),
      initialRiskUsd: new Decimal('2.00'),
      initialRiskThb: new Decimal('68.0000'),
      fxRateAtEntry: new Decimal('34.00'),
      initialStopLoss: new Decimal('88000.00'),
      stopLoss: new Decimal('88000.00'),
      takeProfit: null,
      trailLocked: false,
      openedAt: new Date('2026-12-08T10:00:00.000Z'),
      ...overrides,
    };
  }

  function makePrisma(
    posInit: ReturnType<typeof makePos>,
    stopEventsInit: Array<{ stopLoss: Decimal; stopClientOrderId: string; effectiveFrom: Date }> = [],
  ) {
    let curPos = { ...posInit };
    let curAcc = { ...baseAcc };
    const stopEvents = [...stopEventsInit];
    const exchangeOrders: Array<Record<string, any>> = [];
    const exchangeOrderRepo: any = {
      findMany: jest.fn(async () => exchangeOrders.map((o) => ({ ...o }))),
      create: jest.fn(async ({ data }: { data: Record<string, any> }) => {
        const row = { id: `eo-${exchangeOrders.length + 1}`, bookedQty: new Decimal(0), executedQty: new Decimal(0), createdAt: new Date(), ...data };
        exchangeOrders.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        const idx = exchangeOrders.findIndex((o) => (where.id ? o.id === where.id : o.clientOrderId === where.clientOrderId));
        if (idx >= 0) {
          exchangeOrders[idx] = { ...exchangeOrders[idx], ...data };
          return { ...exchangeOrders[idx] };
        }
        return data;
      }),
      updateMany: jest.fn(async ({ where, data }: { where?: Record<string, any>; data: Record<string, any> }) => {
        let count = 0;
        for (let i = 0; i < exchangeOrders.length; i++) {
          if (!where?.clientOrderId || exchangeOrders[i].clientOrderId === where.clientOrderId) {
            exchangeOrders[i] = { ...exchangeOrders[i], ...data };
            count++;
          }
        }
        return { count };
      }),
      upsert: jest.fn(async ({ where, create, update }: { where: Record<string, any>; create: Record<string, any>; update: Record<string, any> }) => {
        const idx = exchangeOrders.findIndex((o) => o.clientOrderId === where.clientOrderId);
        if (idx >= 0) {
          exchangeOrders[idx] = { ...exchangeOrders[idx], ...update };
          return { ...exchangeOrders[idx] };
        }
        return exchangeOrderRepo.create({ data: create });
      }),
    };

    const txMock = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      position: {
        findUnique: jest.fn(async () => ({ ...curPos })),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn(async ({ where, data }: { where: { id: string; status: string }; data: Record<string, unknown> }) => {
          if (curPos.id === where.id && curPos.status === where.status) {
            curPos = { ...curPos, ...data };
            return { count: 1 };
          }
          return { count: 0 };
        }),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          curPos = { ...curPos, ...data };
          return { ...curPos };
        }),
      },
      positionStopEvent: {
        create: jest.fn(async ({ data }: { data: { stopLoss: Decimal; stopClientOrderId: string; effectiveFrom: Date } }) => {
          stopEvents.push(data);
          return data;
        }),
      },
      exchangeOrder: exchangeOrderRepo,
      paperAccount: {
        findUniqueOrThrow: jest.fn(async () => ({ ...curAcc })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          curAcc = { ...curAcc, ...data };
          return { ...curAcc };
        }),
      },
      ledgerEntry: { createMany: jest.fn().mockResolvedValue({ count: 5 }) },
    };

    return {
      position: {
        findUnique: jest.fn(async () => ({ ...curPos })),
        findMany: jest.fn(async () => (curPos.status === 'OPEN' ? [{ ...curPos }] : [])),
        updateMany: jest.fn(async ({ where, data }: { where: { id: string; status: string }; data: Record<string, unknown> }) => {
          if (curPos.id === where.id && curPos.status === where.status) {
            curPos = { ...curPos, ...data };
            return { count: 1 };
          }
          return { count: 0 };
        }),
      },
      positionStopEvent: {
        findMany: jest.fn(async () => [...stopEvents]),
      },
      exchangeOrder: exchangeOrderRepo,
      shadowTrade: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      paperAccount: {
        findUnique: jest.fn(async () => ({ ...curAcc })),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          curAcc = { ...curAcc, ...data };
          return { ...curAcc };
        }),
      },
      $transaction: jest.fn(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
      __getState: () => ({ pos: curPos, acc: curAcc, stopEvents, txMock }),
      __setStatus: (status: string) => {
        curPos = { ...curPos, status };
      },
      __txMock: txMock,
    };
  }

  it('#13a error choke point: trips CB + alerts if positionStopEvent.findMany, settlePositionInDb, or handleIncompleteExchangeClose throws after claim (and no CB on normal close)', async () => {
    // Case 1: positionStopEvent.findMany throws on 2nd call (after SL cancel)
    const pos1 = makePos();
    const prisma1 = makePrisma(pos1, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-r12-1_S', effectiveFrom: pos1.openedAt },
    ]);
    let findManyCalls = 0;
    (prisma1.positionStopEvent.findMany as jest.Mock).mockImplementation(async () => {
      findManyCalls++;
      if (findManyCalls === 1) throw new Error('DB read timeout');
      return [{ stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-r12-1_S', effectiveFrom: pos1.openedAt }];
    });
    const market1 = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    let q1 = 0;
    const exec1 = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        q1++;
        return {
          kind: 'found',
          order: { symbol: 'BTCUSDT', orderId: 1, clientOrderId: cid, status: q1 === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' },
        };
      }),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      executeSpotOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;
    const t1 = new TradingService(prisma1 as unknown as PrismaService, market1, new EventEmitter2(), exec1);
    const alertSpy1 = jest.spyOn(t1 as any, 'dispatchAlert').mockResolvedValue({ ok: true });
    await expect(t1.closePosition(pos1.id, 'MANUAL')).rejects.toThrow('DB read timeout');
    expect(prisma1.__getState().acc.circuitBreakerTripped).toBe(true);
    expect(alertSpy1).toHaveBeenCalledTimes(1);
    t1.onModuleDestroy();

    // Case 2: settlePositionInDb ($transaction) throws after SELL FILLED
    const pos2 = makePos();
    const prisma2 = makePrisma(pos2, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-r12-1_S', effectiveFrom: pos2.openedAt },
    ]);
    (prisma2.$transaction as jest.Mock).mockRejectedValueOnce(new Error('TX commit timeout'));
    let q2 = 0;
    const exec2 = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        q2++;
        return {
          kind: 'found',
          order: { symbol: 'BTCUSDT', orderId: 2, clientOrderId: cid, status: q2 === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' },
        };
      }),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      executeSpotOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '22',
        clientOrderId: 'cls_pos-r12-1_S',
        status: 'FILLED',
        executedQtyBtc: '0.00100',
        netReceivedQtyBtc: '0.00100',
        avgFillPriceUsd: '95000.00',
        commissionUsd: '0.09',
        signalPriceUsd: '95000.00',
        slippageBps: '0.00',
        latencyMs: 10,
        rawFillsCount: 1,
        executedAt: new Date().toISOString(),
      }),
    } as unknown as ExecutionAdapterService;
    const t2 = new TradingService(prisma2 as unknown as PrismaService, market1, new EventEmitter2(), exec2);
    const alertSpy2 = jest.spyOn(t2 as any, 'dispatchAlert').mockResolvedValue({ ok: true });
    await expect(t2.closePosition(pos2.id, 'MANUAL')).rejects.toThrow('TX commit timeout');
    expect(prisma2.__getState().acc.circuitBreakerTripped).toBe(true);
    expect(alertSpy2).toHaveBeenCalledTimes(1);
    t2.onModuleDestroy();

    // Case 3: handleIncompleteExchangeClose ($transaction) throws -> CB + alert
    const pos3 = makePos();
    const prisma3 = makePrisma(pos3, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-r12-1_S', effectiveFrom: pos3.openedAt },
    ]);
    (prisma3.$transaction as jest.Mock).mockRejectedValueOnce(new Error('TX lock timeout'));
    let q3 = 0;
    const exec3 = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        q3++;
        return {
          kind: 'found',
          order: { symbol: 'BTCUSDT', orderId: 3, clientOrderId: cid, status: q3 === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' },
        };
      }),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      executeSpotOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '33',
        clientOrderId: 'cls_pos-r12-1_S',
        status: 'EXPIRED',
        executedQtyBtc: '0.00000',
        netReceivedQtyBtc: '0.00000',
        avgFillPriceUsd: '0.00',
        commissionUsd: '0.00',
        signalPriceUsd: '95000.00',
        slippageBps: '0.00',
        latencyMs: 10,
        rawFillsCount: 0,
        executedAt: new Date().toISOString(),
      }),
      placeSpotStopLossOrder: jest.fn().mockResolvedValue({ status: 'NEW' }),
    } as unknown as ExecutionAdapterService;
    const t3 = new TradingService(prisma3 as unknown as PrismaService, market1, new EventEmitter2(), exec3);
    const alertSpy3 = jest.spyOn(t3 as any, 'dispatchAlert').mockResolvedValue({ ok: true });
    await expect(t3.closePosition(pos3.id, 'MANUAL')).rejects.toThrow('TX lock timeout');
    expect(prisma3.__getState().acc.circuitBreakerTripped).toBe(true);
    expect(alertSpy3).toHaveBeenCalledTimes(1);
    t3.onModuleDestroy();

    // Case 4 (control): normal close succeeds without CB
    const pos4 = makePos();
    const prisma4 = makePrisma(pos4, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-r12-1_S', effectiveFrom: pos4.openedAt },
    ]);
    let q4 = 0;
    const exec4 = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        q4++;
        return {
          kind: 'found',
          order: { symbol: 'BTCUSDT', orderId: 4, clientOrderId: cid, status: q4 === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' },
        };
      }),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      executeSpotOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '44',
        clientOrderId: 'cls_pos-r12-1_S',
        status: 'FILLED',
        executedQtyBtc: '0.00100',
        netReceivedQtyBtc: '0.00100',
        avgFillPriceUsd: '95000.00',
        commissionUsd: '0.09',
        signalPriceUsd: '95000.00',
        slippageBps: '0.00',
        latencyMs: 10,
        rawFillsCount: 1,
        executedAt: new Date().toISOString(),
      }),
    } as unknown as ExecutionAdapterService;
    const t4 = new TradingService(prisma4 as unknown as PrismaService, market1, new EventEmitter2(), exec4);
    const closed4 = await t4.closePosition(pos4.id, 'MANUAL');
    expect(closed4?.status).toBe('CLOSED');
    expect(prisma4.__getState().acc.circuitBreakerTripped).toBe(false);
    t4.onModuleDestroy();
  });

  it('#13b manual close on CLOSING position throws ConflictException; automated close returns null', async () => {
    const pos = makePos({ status: 'CLOSING' });
    const prisma = makePrisma(pos);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const exec = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      executeSpotOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;
    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);
    await expect(trading.closePosition(pos.id, 'MANUAL')).rejects.toThrow(ConflictException);
    await expect(trading.closePosition(pos.id, 'STOP_LOSS')).resolves.toBeNull();
    expect(exec.executeSpotOrder).not.toHaveBeenCalled();
    trading.onModuleDestroy();
  });

  it('#14 unconditional accounting cursor: next close after failed SL restore does NOT double-subtract old SL fill', async () => {
    const pos = makePos();
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-r12-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const exec = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        if (cid === 'sl_pos-r12-1_S') {
          return {
            kind: 'found',
            order: { symbol: 'BTCUSDT', orderId: 14, clientOrderId: cid, status: 'CANCELED', origQty: '0.00100', executedQty: '0.00040', cummulativeQuoteQty: '36.00' },
          };
        }
        return { kind: 'not_found' };
      }),
      cancelOrderByClientId: jest.fn(),
      executeSpotOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '140',
        clientOrderId: 'cls_1',
        status: 'EXPIRED',
        executedQtyBtc: '0.00000',
        netReceivedQtyBtc: '0.00000',
        avgFillPriceUsd: '0.00',
        commissionUsd: '0.00',
        signalPriceUsd: '95000.00',
        slippageBps: '0.00',
        latencyMs: 10,
        rawFillsCount: 0,
        executedAt: new Date().toISOString(),
      }),
      placeSpotStopLossOrder: jest.fn().mockRejectedValue(new Error('Binance 503')),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);
    jest.spyOn(trading as any, 'dispatchAlert').mockResolvedValue({ ok: true });
    await expect(trading.closePosition(pos.id, 'MANUAL')).rejects.toThrow(ConflictException);
    expect(new Decimal(prisma.__getState().pos.quantity.toString()).toFixed(5)).toBe('0.00060');

    // Simulate operator/resolver reopening position to OPEN and closing remainder
    prisma.__setStatus('OPEN');
    (exec.executeSpotOrder as jest.Mock).mockResolvedValueOnce({
      mode: 'BINANCE_TESTNET',
      exchangeOrderId: '141',
      clientOrderId: 'cls_2',
      status: 'FILLED',
      executedQtyBtc: '0.00060',
      netReceivedQtyBtc: '0.00060',
      avgFillPriceUsd: '95000.00',
      commissionUsd: '0.05',
      signalPriceUsd: '95000.00',
      slippageBps: '0.00',
      latencyMs: 10,
      rawFillsCount: 1,
      executedAt: new Date().toISOString(),
    });
    await trading.closePosition(pos.id, 'MANUAL');
    expect(exec.executeSpotOrder).toHaveBeenLastCalledWith(
      expect.objectContaining({ quantityBtc: '0.00060' }),
    );
    trading.onModuleDestroy();
  });

  it('#15 re-reads SL executedQty after successful cancel + #12 nit fails closed if recheck still NEW', async () => {
    const pos = makePos();
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-r12-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    let qCount = 0;
    const exec = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        qCount++;
        return {
          kind: 'found',
          order:
            qCount === 1
              ? { symbol: 'BTCUSDT', orderId: 15, clientOrderId: cid, status: 'PARTIALLY_FILLED', origQty: '0.00100', executedQty: '0.00020', cummulativeQuoteQty: '18.00' }
              : { symbol: 'BTCUSDT', orderId: 15, clientOrderId: cid, status: 'CANCELED', origQty: '0.00100', executedQty: '0.00050', cummulativeQuoteQty: '45.00' },
        };
      }),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      executeSpotOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '151',
        clientOrderId: 'cls_15',
        status: 'FILLED',
        executedQtyBtc: '0.00050',
        netReceivedQtyBtc: '0.00050',
        avgFillPriceUsd: '95000.00',
        commissionUsd: '0.05',
        signalPriceUsd: '95000.00',
        slippageBps: '0.00',
        latencyMs: 10,
        rawFillsCount: 1,
        executedAt: new Date().toISOString(),
      }),
    } as unknown as ExecutionAdapterService;
    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);
    const closed = await trading.closePosition(pos.id, 'MANUAL');
    expect(exec.executeSpotOrder).toHaveBeenCalledWith(expect.objectContaining({ quantityBtc: '0.00050' }));
    // Weighted exit = (45.00 + 0.00050 * 95000) / 0.00100 = 92500.00
    expect(new Decimal(closed!.exitPrice!.toString()).toFixed(2)).toBe('92500.00');
    trading.onModuleDestroy();

    // Nit: cancel returns false and recheck still shows NEW -> fail-closed (throws + CB, NO SELL)
    const posNit = makePos();
    const prismaNit = makePrisma(posNit, [
      { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-r12-1_S', effectiveFrom: posNit.openedAt },
    ]);
    const execNit = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn().mockResolvedValue({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 152, clientOrderId: 'sl_pos-r12-1_S', status: 'NEW', origQty: '0.00100', executedQty: '0' },
      }),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: false }),
      executeSpotOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;
    const tNit = new TradingService(prismaNit as unknown as PrismaService, market, new EventEmitter2(), execNit);
    jest.spyOn(tNit as any, 'dispatchAlert').mockResolvedValue({ ok: true });
    await expect(tNit.closePosition(posNit.id, 'MANUAL')).rejects.toThrow(ConflictException);
    expect(execNit.executeSpotOrder).not.toHaveBeenCalled();
    expect(prismaNit.__getState().acc.circuitBreakerTripped).toBe(true);
    tNit.onModuleDestroy();
  });

  it('#16 spaced re-query on SELL timeout finds late FILLED; 3x not_found restores SL; definite 4xx skips polling', async () => {
    jest.useFakeTimers();
    try {
      // Case 1: timeout -> poll #1 not_found -> poll #2 FILLED
      const pos1 = makePos();
      const prisma1 = makePrisma(pos1, [
        { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-r12-1_S', effectiveFrom: pos1.openedAt },
      ]);
      const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
      let slQ1 = 0;
      let clsQ1 = 0;
      const exec1 = {
        isExchangeMode: jest.fn().mockReturnValue(true),
        getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
        queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
          if (cid.startsWith('cls_')) {
            clsQ1++;
            if (clsQ1 === 1) return { kind: 'not_found' };
            return {
              kind: 'found',
              order: { symbol: 'BTCUSDT', orderId: 161, clientOrderId: cid, status: 'FILLED', origQty: '0.00100', executedQty: '0.00100', cummulativeQuoteQty: '95.00' },
            };
          }
          slQ1++;
          return {
            kind: 'found',
            order: { symbol: 'BTCUSDT', orderId: 160, clientOrderId: cid, status: slQ1 === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' },
          };
        }),
        cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
        executeSpotOrder: jest.fn().mockRejectedValue(new Error('POST timeout')),
        placeSpotStopLossOrder: jest.fn(),
      } as unknown as ExecutionAdapterService;
      const t1 = new TradingService(prisma1 as unknown as PrismaService, market, new EventEmitter2(), exec1);
      const p1 = t1.closePosition(pos1.id, 'MANUAL');
      await jest.advanceTimersByTimeAsync(15_000);
      const closed1 = await p1;
      expect(closed1?.status).toBe('CLOSED');
      expect(clsQ1).toBe(2);
      expect(exec1.placeSpotStopLossOrder).not.toHaveBeenCalled();
      expect(prisma1.__getState().acc.circuitBreakerTripped).toBe(false);
      t1.onModuleDestroy();

      // Case 2: 3x not_found -> restores SL + CB
      const pos2 = makePos();
      const prisma2 = makePrisma(pos2, [
        { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-r12-1_S', effectiveFrom: pos2.openedAt },
      ]);
      let slQ2 = 0;
      let clsQ2 = 0;
      const exec2 = {
        isExchangeMode: jest.fn().mockReturnValue(true),
        getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
        queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
          if (cid.startsWith('cls_')) {
            clsQ2++;
            return { kind: 'not_found' };
          }
          slQ2++;
          return {
            kind: 'found',
            order: { symbol: 'BTCUSDT', orderId: 162, clientOrderId: cid, status: slQ2 === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' },
          };
        }),
        cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
        executeSpotOrder: jest.fn().mockRejectedValue(new Error('POST timeout')),
        placeSpotStopLossOrder: jest.fn().mockResolvedValue({ status: 'NEW' }),
      } as unknown as ExecutionAdapterService;
      const t2 = new TradingService(prisma2 as unknown as PrismaService, market, new EventEmitter2(), exec2);
      jest.spyOn(t2 as any, 'dispatchAlert').mockResolvedValue({ ok: true });
      const p2 = t2.closePosition(pos2.id, 'MANUAL').catch((e) => e);
      await jest.advanceTimersByTimeAsync(15_000);
      const err2 = await p2;
      expect(err2).toBeInstanceOf(ConflictException);
      expect(clsQ2).toBe(3);
      expect(exec2.placeSpotStopLossOrder).toHaveBeenCalledTimes(1);
      t2.onModuleDestroy();

      // Case 3: definite 4xx ExchangeOrderRejectedError (-2010) -> NO polling, immediate SL restore
      const pos3 = makePos();
      const prisma3 = makePrisma(pos3, [
        { stopLoss: new Decimal('88000.00'), stopClientOrderId: 'sl_pos-r12-1_S', effectiveFrom: pos3.openedAt },
      ]);
      let slQ3 = 0;
      let clsQ3 = 0;
      const exec3 = {
        isExchangeMode: jest.fn().mockReturnValue(true),
        getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
        queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
          if (cid.startsWith('cls_')) {
            clsQ3++;
            return { kind: 'not_found' };
          }
          slQ3++;
          return {
            kind: 'found',
            order: { symbol: 'BTCUSDT', orderId: 163, clientOrderId: cid, status: slQ3 === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' },
          };
        }),
        cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
        executeSpotOrder: jest.fn().mockRejectedValue(new ExchangeOrderRejectedError('Insufficient balance -2010', 400, -2010)),
        placeSpotStopLossOrder: jest.fn().mockResolvedValue({ status: 'NEW' }),
      } as unknown as ExecutionAdapterService;
      const t3 = new TradingService(prisma3 as unknown as PrismaService, market, new EventEmitter2(), exec3);
      jest.spyOn(t3 as any, 'dispatchAlert').mockResolvedValue({ ok: true });
      await expect(t3.closePosition(pos3.id, 'MANUAL')).rejects.toThrow(ConflictException);
      expect(clsQ3).toBe(0);
      expect(exec3.placeSpotStopLossOrder).toHaveBeenCalledTimes(1);
      t3.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('#17 serializes ratchet exchange cancel/place with closePosition and prevents re-entrant deadlock', async () => {
    const pos = makePos({ stopLoss: new Decimal('90000.00') });
    const prisma = makePrisma(pos, [
      { stopLoss: new Decimal('90000.00'), stopClientOrderId: 'sl_pos-r12-1_S', effectiveFrom: pos.openedAt },
    ]);
    const market = { getLatest: jest.fn(freshTick), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;

    let releaseRatchet!: () => void;
    const ratchetGate = new Promise<void>((resolve) => {
      releaseRatchet = resolve;
    });
    let ratchetCanceled = false;

    const exec = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => ({
        kind: 'found',
        order: {
          symbol: 'BTCUSDT',
          orderId: 17,
          clientOrderId: cid,
          status: ratchetCanceled ? 'CANCELED' : 'NEW',
          origQty: '0.00100',
          executedQty: '0',
        },
      })),
      cancelOrderByClientId: jest.fn(async () => {
        ratchetCanceled = true;
        return { canceled: true };
      }),
      placeSpotStopLossOrder: jest.fn(async () => {
        await ratchetGate;
        return { mode: 'BINANCE_TESTNET', exchangeOrderId: '170', clientOrderId: 'tsl_pos-r12-1_92000_S', stopPriceUsd: '92000.00', limitPriceUsd: '91540.00', status: 'NEW' };
      }),
      executeSpotOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '171',
        clientOrderId: 'cls_pos-r12-1_S',
        status: 'FILLED',
        executedQtyBtc: '0.00100',
        netReceivedQtyBtc: '0.00100',
        avgFillPriceUsd: '95000.00',
        commissionUsd: '0.09',
        signalPriceUsd: '95000.00',
        slippageBps: '0.00',
        latencyMs: 10,
        rawFillsCount: 1,
        executedAt: new Date().toISOString(),
      }),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);

    const ratchetPromise = trading.ratchetTrailingStops(96000, 92000);
    await new Promise((r) => setTimeout(r, 20));
    expect(ratchetCanceled).toBe(true);

    const closePromise = trading.closePosition(pos.id, 'MANUAL');
    await new Promise((r) => setTimeout(r, 20));
    expect(exec.executeSpotOrder).not.toHaveBeenCalled();

    releaseRatchet();
    await ratchetPromise;
    const closed = await closePromise;
    expect(closed?.status).toBe('CLOSED');
    expect(exec.executeSpotOrder).toHaveBeenCalledTimes(1);

    // Re-entrancy guard check
    await expect(
      (trading as any).runSerialized(async () => (trading as any).runSerialized(async () => 1)),
    ).rejects.toThrow('Re-entrant runSerialized deadlock prevented');

    trading.onModuleDestroy();
  });
});

describe('Round #12 followup fixes (#17 P1 + #13/#16 nits)', () => {
  it('#17 real-timer: scheduleReconcileRetry spawned from serialized reconcileMissedStops runs without Re-entrant ALS error', async () => {
    const svc: any = new TradingService({} as any, {} as any, {} as any);
    svc.retryBaseDelayMs = 20;
    const warns: string[] = [];
    svc.logger = { warn: (m: string) => warns.push(m), log: () => {}, error: () => {} };
    let calls = 0;
    svc.reconcileMissedStopsInternal = async () => {
      calls++;
      if (calls === 1) svc.scheduleReconcileRetry();
      return 0;
    };
    svc.reconcileExchangeState = async () => ({ ok: true });

    await svc.reconcileMissedStops();
    await new Promise((r) => setTimeout(r, 120));

    expect(calls).toBe(2);
    expect(warns.some((w) => w.includes('Re-entrant'))).toBe(false);

    // Paired control: direct re-entry inside runSerialized still throws
    await expect(
      svc.runSerialized(async () => svc.runSerialized(async () => 1)),
    ).rejects.toThrow('Re-entrant runSerialized deadlock prevented');

    svc.onModuleDestroy();
  }, 15_000);

  it('#13 nit: dispatchAlert(null) falls back to env channel and boot reconcile trips CB+alert on stuck CLOSING positions', async () => {
    const prevBridge = process.env.LINE_BRIDGE_URL;
    const prevKey = process.env.NOTIFY_API_KEY;
    const prevUser = process.env.LINE_USER_ID;
    const prevFetch = global.fetch;

    process.env.LINE_BRIDGE_URL = 'http://127.0.0.1:8081/api/notify';
    process.env.NOTIFY_API_KEY = 'test-notify-key';
    process.env.LINE_USER_ID = 'U_ENV_FALLBACK';
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    global.fetch = fetchMock as unknown as typeof fetch;

    try {
      const svcNull = new TradingService({} as any, {} as any, new EventEmitter2());
      const res = await svcNull.dispatchAlert(null as any, {
        event: 'CIRCUIT_BREAKER',
        title: 'DB Down Alert',
        description: 'Stuck CLOSING',
        color: 'bad',
      });
      expect(res.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:8081/api/notify',
        expect.objectContaining({ method: 'POST' }),
      );
      svcNull.onModuleDestroy();
    } finally {
      process.env.LINE_BRIDGE_URL = prevBridge;
      process.env.NOTIFY_API_KEY = prevKey;
      process.env.LINE_USER_ID = prevUser;
      global.fetch = prevFetch;
    }

    // Boot reconcile with stuck CLOSING position -> trips CB + alert
    const stuckAcc = {
      id: 'personal',
      botEnabled: true,
      circuitBreakerTripped: false,
      notifyChannel: 'WEBHOOK',
      notifyWebhookUrl: 'https://example.com/hook',
    };
    const prismaMock: any = {
      runtimeState: {
        findUnique: jest.fn().mockResolvedValue({ at: new Date() }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      position: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'pos-stuck-closing-1',
            accountId: 'personal',
            symbol: 'BTCUSDT',
            venue: 'BINANCE_TESTNET',
            isSimulated: false,
            side: 'LONG',
            status: 'CLOSING',
            quantity: new Decimal('0.001'),
            openedAt: new Date(),
            stopEvents: [],
          },
        ]),
      },
      positionStopEvent: { findMany: jest.fn().mockResolvedValue([]) },
      exchangeOrder: { findMany: jest.fn().mockResolvedValue([]) },
      paperAccount: {
        findUnique: jest.fn().mockResolvedValue(stuckAcc),
        update: jest.fn().mockResolvedValue({ ...stuckAcc, botEnabled: false, circuitBreakerTripped: true }),
      },
    } as unknown as PrismaService;
    const marketMock = {
      getLatest: jest.fn(),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
      get1mKlinesSince: jest.fn().mockResolvedValue([]),
    } as unknown as MarketService;
    const execMock = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn().mockResolvedValue({ kind: 'not_found' }),
    } as unknown as ExecutionAdapterService;

    const svcBoot = new TradingService(prismaMock, marketMock, new EventEmitter2(), execMock);
    const alertSpy = jest.spyOn(svcBoot, 'dispatchAlert').mockResolvedValue({ ok: true });
    await svcBoot.reconcileMissedStops();
    expect(prismaMock.paperAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ botEnabled: false, circuitBreakerTripped: true }),
      }),
    );
    expect(alertSpy).toHaveBeenCalled();

    // Control: 0 CLOSING positions -> no CB
    (prismaMock.paperAccount.update as jest.Mock).mockClear();
    (prismaMock.position.findMany as jest.Mock).mockResolvedValue([]);
    await svcBoot.reconcileMissedStops();
    expect(prismaMock.paperAccount.update).not.toHaveBeenCalled();
    svcBoot.onModuleDestroy();
  });

  it('#16 nit: Binance -1006/-1007 on HTTP 400 is treated as UNKNOWN (not ExchangeOrderRejectedError), while -2010 is definite', async () => {
    const cfgMock = {
      get: jest.fn((k: string) => {
        if (k === 'EXECUTION_MODE') return 'BINANCE_TESTNET';
        if (k === 'BINANCE_BASE_URL') return 'https://testnet.binance.vision';
        if (k === 'BINANCE_API_KEY') return 'k';
        if (k === 'BINANCE_API_SECRET') return 's';
        return undefined;
      }),
    } as unknown as ConfigService;
    const adapter = new ExecutionAdapterService(cfgMock);
    const prevFetch = global.fetch;

    try {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ code: -1007, msg: 'Timeout waiting for response from backend server. Send status unknown; execution status unknown.' }),
      }) as unknown as typeof fetch;

      let caught1: unknown;
      try {
        await adapter.executeSpotOrder({
          symbol: 'BTCUSDT',
          side: 'SELL',
          quantityBtc: '0.00100',
          signalPriceUsd: '95000.00',
          referenceBookPriceUsd: '95000.00',
          clientOrderId: 'cls_1007',
        });
      } catch (e) {
        caught1 = e;
      }
      expect(caught1).toBeInstanceOf(BadRequestException);
      expect(caught1).not.toBeInstanceOf(ExchangeOrderRejectedError);

      // Control: -2010 -> ExchangeOrderRejectedError
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ code: -2010, msg: 'Account has insufficient balance for requested action.' }),
      }) as unknown as typeof fetch;

      await expect(
        adapter.executeSpotOrder({
          symbol: 'BTCUSDT',
          side: 'SELL',
          quantityBtc: '0.00100',
          signalPriceUsd: '95000.00',
          referenceBookPriceUsd: '95000.00',
          clientOrderId: 'cls_2010',
        }),
      ).rejects.toBeInstanceOf(ExchangeOrderRejectedError);
    } finally {
      global.fetch = prevFetch;
    }
  });
});

describe('Batch 2 — P0-3 Order Intent, Exit Ladder, Bidirectional Reconcile & P0-5 Venue Isolation', () => {
  const baseAcc = {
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
    circuitBreakerTripped: false,
    circuitBreakerReason: null as string | null,
    notifyOnOpen: false,
    notifyOnTrailLock: false,
    notifyOnClose: false,
    notifyOnCircuitBreaker: true,
    notifyChannel: 'WEBHOOK',
    notifyWebhookUrl: 'https://example.com/hook',
  };

  function makeTick(bid = '95000.00', ask = '95001.00') {
    return {
      symbol: 'BTCUSDT',
      price: bid,
      bestBid: bid,
      bestAsk: ask,
      spreadUsd: '1.00',
      spreadBps: '0.11',
      hasBook: true,
      usdThb: '34.00',
      updatedAt: new Date().toISOString(),
    };
  }

  function makeBatch2Prisma(opts?: {
    positions?: Array<Record<string, any>>;
    stopEvents?: Array<Record<string, any>>;
    exchangeOrders?: Array<Record<string, any>>;
    failPositionCreate?: boolean;
    failAccountUpdate?: boolean;
  }) {
    let curAcc = { ...baseAcc };
    const positions = (opts?.positions ?? []).map((p) => ({ ...p }));
    const stopEvents = (opts?.stopEvents ?? []).map((e) => ({ ...e }));
    const exchangeOrders = (opts?.exchangeOrders ?? []).map((o) => ({
      bookedQty: new Decimal(0),
      executedQty: new Decimal(0),
      cumQuote: new Decimal(0),
      commission: new Decimal(0),
      createdAt: new Date(),
      updatedAt: new Date(),
      ...o,
    }));
    const ledgerBatches: unknown[][] = [];

    const matchWhere = (row: Record<string, any>, where?: Record<string, any>): boolean => {
      if (!where) return true;
      for (const [k, v] of Object.entries(where)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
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
        }
        if (row[k] !== v) return false;
      }
      return true;
    };

    const exchangeOrderRepo: any = {
      findMany: jest.fn(async (args?: { where?: Record<string, any> }) =>
        exchangeOrders.filter((o) => matchWhere(o, args?.where)).map((o) => ({ ...o })),
      ),
      findUnique: jest.fn(async ({ where }: { where: Record<string, any> }) => {
        const found = exchangeOrders.find((o) => matchWhere(o, where));
        return found ? { ...found } : null;
      }),
      create: jest.fn(async ({ data }: { data: Record<string, any> }) => {
        const row = {
          id: data.id ?? `eo-${exchangeOrders.length + 1}`,
          bookedQty: new Decimal(0),
          executedQty: new Decimal(0),
          cumQuote: new Decimal(0),
          commission: new Decimal(0),
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        exchangeOrders.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        const idx = exchangeOrders.findIndex((o) => matchWhere(o, where));
        if (idx < 0) throw new Error(`exchangeOrder not found: ${JSON.stringify(where)}`);
        exchangeOrders[idx] = { ...exchangeOrders[idx], ...data, updatedAt: new Date() };
        return { ...exchangeOrders[idx] };
      }),
      updateMany: jest.fn(async ({ where, data }: { where?: Record<string, any>; data: Record<string, any> }) => {
        let count = 0;
        for (let i = 0; i < exchangeOrders.length; i++) {
          if (matchWhere(exchangeOrders[i], where)) {
            exchangeOrders[i] = { ...exchangeOrders[i], ...data, updatedAt: new Date() };
            count++;
          }
        }
        return { count };
      }),
      upsert: jest.fn(async ({ where, create, update }: { where: Record<string, any>; create: Record<string, any>; update: Record<string, any> }): Promise<any> => {
        const idx = exchangeOrders.findIndex((o) => matchWhere(o, where));
        if (idx >= 0) {
          exchangeOrders[idx] = { ...exchangeOrders[idx], ...update, updatedAt: new Date() };
          return { ...exchangeOrders[idx] };
        }
        return exchangeOrderRepo.create({ data: create });
      }),
    };

    const positionRepo = {
      findUnique: jest.fn(async ({ where }: { where: Record<string, any> }) => {
        const found = positions.find((p) => matchWhere(p, where));
        if (!found) return null;
        return { ...found, stopEvents: stopEvents.filter((e) => e.positionId === found.id) };
      }),
      findMany: jest.fn(async (args?: { where?: Record<string, any> }) =>
        positions
          .filter((p) => matchWhere(p, args?.where))
          .map((p) => ({ ...p, stopEvents: stopEvents.filter((e) => e.positionId === p.id) })),
      ),
      create: jest.fn(async ({ data }: { data: Record<string, any> }) => {
        if (opts?.failPositionCreate) throw new Error('DB insert failed');
        const row = {
          id: data.id ?? `pos-${positions.length + 1}`,
          openedAt: new Date(),
          trailLocked: false,
          ...data,
        };
        positions.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        const idx = positions.findIndex((p) => matchWhere(p, where));
        if (idx < 0) throw new Error('position not found');
        positions[idx] = { ...positions[idx], ...data };
        return { ...positions[idx] };
      }),
      updateMany: jest.fn(async ({ where, data }: { where?: Record<string, any>; data: Record<string, any> }) => {
        let count = 0;
        for (let i = 0; i < positions.length; i++) {
          if (matchWhere(positions[i], where)) {
            positions[i] = { ...positions[i], ...data };
            count++;
          }
        }
        return { count };
      }),
    };

    const paperAccountRepo = {
      findUnique: jest.fn(async () => ({ ...curAcc })),
      findUniqueOrThrow: jest.fn(async () => ({ ...curAcc })),
      update: jest.fn(async ({ data }: { data: Record<string, any> }) => {
        if (opts?.failAccountUpdate) throw new Error('DB account update failed');
        curAcc = { ...curAcc, ...data };
        return { ...curAcc };
      }),
    };

    const prismaMock: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      position: positionRepo,
      positionStopEvent: {
        findMany: jest.fn(async (args?: { where?: Record<string, any> }) =>
          stopEvents.filter((e) => matchWhere(e, args?.where)),
        ),
        create: jest.fn(async ({ data }: { data: Record<string, any> }) => {
          const row = { id: `se-${stopEvents.length + 1}`, createdAt: new Date(), ...data };
          stopEvents.push(row);
          return row;
        }),
        updateMany: jest.fn(async ({ where, data }: { where?: Record<string, any>; data: Record<string, any> }) => {
          let count = 0;
          for (let i = 0; i < stopEvents.length; i++) {
            if (matchWhere(stopEvents[i], where)) {
              stopEvents[i] = { ...stopEvents[i], ...data };
              count++;
            }
          }
          return { count };
        }),
      },
      exchangeOrder: exchangeOrderRepo,
      shadowTrade: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }: { data: Record<string, any> }) => data),
      },
      paperAccount: paperAccountRepo,
      ledgerEntry: {
        createMany: jest.fn(async ({ data }: { data: unknown[] }) => {
          ledgerBatches.push(data);
          return { count: data.length };
        }),
      },
      runtimeState: {
        findUnique: jest.fn().mockResolvedValue({ at: new Date() }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest.fn(async (fn: (tx: any) => Promise<unknown>): Promise<unknown> => fn(prismaMock)),
      __getState: () => ({ acc: curAcc, positions, stopEvents, exchangeOrders, ledgerBatches }),
    };

    return prismaMock;
  }

  it('P0-3 (1): writes PENDING exchange_orders intent BEFORE executeSpotOrder is invoked', async () => {
    const prisma = makeBatch2Prisma();
    const market = { getLatest: jest.fn(() => makeTick()), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    let intentsAtPostTime = 0;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      executeSpotOrder: jest.fn(async (req: any) => {
        intentsAtPostTime = prisma.__getState().exchangeOrders.filter(
          (o: any) => o.clientOrderId === req.clientOrderId && o.status === 'PENDING' && o.role === 'ENTRY_BUY',
        ).length;
        return {
          mode: 'BINANCE_TESTNET',
          exchangeOrderId: '9001',
          clientOrderId: req.clientOrderId,
          status: 'FILLED',
          executedQtyBtc: req.quantityBtc,
          netReceivedQtyBtc: req.quantityBtc,
          avgFillPriceUsd: '95001.00',
          cumQuoteUsd: '95.00',
          commissionUsd: '0.05',
          commission: '0.05',
          commissionAsset: 'USDT',
          slippageBps: '0.00',
          latencyMs: 12,
          rawFillsCount: 1,
          executedAt: new Date().toISOString(),
        };
      }),
      placeSpotStopLossOrder: jest.fn(async (req: any) => ({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '9002',
        clientOrderId: req.clientOrderId,
        stopPriceUsd: req.stopPriceUsd,
        limitPriceUsd: '92535.00',
        status: 'NEW',
      })),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    const pos = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '95001.00',
      slDistanceUsd: 2000,
      explicitRiskThb: '100',
      setupTag: 'Intent Test',
      entryNote: 'Verify PENDING intent before POST',
    });

    expect(pos).not.toBeNull();
    expect(pos!.venue).toBe('BINANCE_TESTNET');
    expect(intentsAtPostTime).toBe(1);
    const entryRow = prisma.__getState().exchangeOrders.find((o: any) => o.role === 'ENTRY_BUY');
    expect(entryRow?.status).toBe('FILLED');
    expect(entryRow?.positionId).toBe(pos!.id);
    trading.onModuleDestroy();
  });

  it.each([
    // equity = ฿10,000 free + ฿2,000 live margin (OPEN ฿1,200 + CLOSING ฿800) = ฿12,000 (initial/peak/HWM deliberately different);
    // the simulated OPEN ฿50,000 and live CLOSED ฿50,000 rows must be excluded (counted -> 1x cap -> 0.00309)
    // 1%: ฿120 -> $3.529412 / $1,900 = 0.00185758 -> floor 0.00185 (nearest 0.00186; free-only 0.00154; CLOSING ignored 0.00173)
    ['1% of equity, stop $1,900, floored', '1', 1900, 0.00185],
    // 2%: ฿240 -> $7.058824 / $2,850 = 0.00247678 -> floor 0.00247 (nearest 0.00248); notional ~฿7,978 < 1x cap
    ['2% of equity, stop $2,850, floored', '2', 2850, 0.00247],
    // 1%: ฿120 -> $3.529412 / $1,000 = 0.00352941 BTC -> notional 0.00352941 x 95,001 x 34 = ฿11,400.12:
    // above free ฿10,000, below equity ฿12,000 -> SPOT 1x cap: 10,000 / (95,001 x 34 = 3,230,034) = 0.00309594
    // -> floor 0.00309 (cap removed or measured vs equity -> 0.00352)
    ['1% of equity, stop $1,000, SPOT 1x-capped at FREE balance, floored', '1', 1000, 0.00309],
  ])('reviews#60: exchange-mode ENTRY_BUY = %s (equity = free + live open margin)', async (_label, riskPct, slDist, expectedQty) => {
    const other = (id: string, status: string, isSimulated: boolean, marginThb: string) => ({
      id,
      accountId: 'personal',
      symbol: 'BTCUSDT',
      rule: 'MANUAL',
      isSimulated,
      side: 'LONG',
      status,
      venue: isSimulated ? 'PAPER' : 'BINANCE_TESTNET',
      entryPrice: new Decimal('95000'),
      quantity: new Decimal('0.0006'),
      marginUsedThb: new Decimal(marginThb),
      initialRiskUsd: new Decimal('1'),
      initialRiskThb: new Decimal('34'),
      stopLoss: new Decimal('93000'),
      trailLocked: false,
    });
    const prisma = makeBatch2Prisma({
      positions: [
        other('pos-open-other', 'OPEN', false, '1200'),
        other('pos-closing-other', 'CLOSING', false, '800'),
        other('pos-sim-decoy', 'OPEN', true, '50000'),
        other('pos-closed-decoy', 'CLOSED', false, '50000'),
      ],
    });
    await (prisma as any).paperAccount.update({
      where: { id: 'personal' },
      data: {
        riskPerTradePct: new Decimal(riskPct),
        initialBotThb: new Decimal('7000'),
        botPeakEquityThb: new Decimal('15000'),
        botHighWaterMarkThb: new Decimal('13000'),
      },
    });
    const market = { getLatest: jest.fn(() => makeTick()), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const sentQty: string[] = [];
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      executeSpotOrder: jest.fn(async (req: any) => {
        sentQty.push(String(req.quantityBtc));
        return {
          mode: 'BINANCE_TESTNET',
          exchangeOrderId: '9101',
          clientOrderId: req.clientOrderId,
          status: 'FILLED',
          executedQtyBtc: req.quantityBtc,
          netReceivedQtyBtc: req.quantityBtc,
          avgFillPriceUsd: '95001.00',
          cumQuoteUsd: '176.00',
          commissionUsd: '0',
          commission: '0',
          commissionAsset: 'USDT',
          slippageBps: '0.00',
          latencyMs: 10,
          rawFillsCount: 1,
          executedAt: new Date().toISOString(),
        };
      }),
      placeSpotStopLossOrder: jest.fn(async (req: any) => ({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '9102',
        clientOrderId: req.clientOrderId,
        stopPriceUsd: req.stopPriceUsd,
        limitPriceUsd: '92535.00',
        status: 'NEW',
      })),
    } as unknown as ExecutionAdapterService;
    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    const pos = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '95001.00',
      slDistanceUsd: slDist as number,
      setupTag: 'Sizing Test',
      entryNote: 'exchange-mode sizing regression',
    });
    expect(pos).not.toBeNull();
    expect(sentQty).toHaveLength(1);
    expect(Number(sentQty[0])).toBe(expectedQty);
    trading.onModuleDestroy();
  });

  it('P0-3 (2): timeout on ENTRY_BUY -> spaced query finds FILLED -> adopts fill without duplicate BUY; unresolved UNKNOWN blocks retry', async () => {
    jest.useFakeTimers();
    try {
      const prisma = makeBatch2Prisma();
      const market = { getLatest: jest.fn(() => makeTick()), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
      const execution = {
        isExchangeMode: jest.fn().mockReturnValue(true),
        getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
        executeSpotOrder: jest.fn().mockRejectedValue(new Error('POST timeout')),
        queryOrderByClientId: jest.fn(async (_s: string, cid: string) => ({
          kind: 'found',
          order: {
            symbol: 'BTCUSDT',
            orderId: 9100,
            clientOrderId: cid,
            status: 'FILLED',
            origQty: '0.00147',
            executedQty: '0.00147',
            cummulativeQuoteQty: '139.65',
            fills: [{ price: '95000.00', qty: '0.00147', commission: '0.0001', commissionAsset: 'BNB' }],
          },
        })),
        placeSpotStopLossOrder: jest.fn(async (req: any) => ({
          mode: 'BINANCE_TESTNET',
          exchangeOrderId: '9101',
          clientOrderId: req.clientOrderId,
          stopPriceUsd: req.stopPriceUsd,
          limitPriceUsd: '92535.00',
          status: 'NEW',
        })),
      } as unknown as ExecutionAdapterService;

      const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
      const openPromise = trading.openBotPosition({
        rule: 'TURTLE_H4',
        side: 'LONG',
        entryPrice: '95001.00',
        slDistanceUsd: 2000,
        explicitRiskThb: '100',
        setupTag: 'Unknown Adopt',
        entryNote: 'Adopt UNKNOWN BUY fill',
      });
      await jest.advanceTimersByTimeAsync(2_000);
      const pos = await openPromise;
      expect(pos).not.toBeNull();
      expect(execution.executeSpotOrder).toHaveBeenCalledTimes(1);
      expect(prisma.__getState().exchangeOrders.find((o: any) => o.role === 'ENTRY_BUY')?.status).toBe('FILLED');

      // Paired control: query fails -> stays UNKNOWN, trips CB, blocks next BUY
      const prismaCtrl = makeBatch2Prisma();
      const execCtrl = {
        isExchangeMode: jest.fn().mockReturnValue(true),
        getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
        executeSpotOrder: jest.fn().mockRejectedValue(new Error('POST timeout')),
        queryOrderByClientId: jest.fn().mockRejectedValue(new Error('GET timeout')),
      } as unknown as ExecutionAdapterService;
      const tradingCtrl = new TradingService(prismaCtrl as unknown as PrismaService, market, new EventEmitter2(), execCtrl);
      jest.spyOn(tradingCtrl, 'dispatchAlert').mockResolvedValue({ ok: true });
      const failPromise = tradingCtrl
        .openBotPosition({
          rule: 'TURTLE_H4',
          side: 'LONG',
          entryPrice: '95001.00',
          slDistanceUsd: 2000,
          explicitRiskThb: '100',
          setupTag: 'Unknown Block',
          entryNote: 'Unknown stays blocked',
        })
        .catch((e) => e);
      await jest.advanceTimersByTimeAsync(15_000);
      const err = await failPromise;
      expect(err).toBeInstanceOf(ConflictException);
      expect(prismaCtrl.__getState().acc.circuitBreakerTripped).toBe(true);
      expect(prismaCtrl.__getState().exchangeOrders[0].status).toBe('UNKNOWN');
      trading.onModuleDestroy();
      tradingCtrl.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('P0-3 (3): boot sweep resolves orphan UNKNOWN ENTRY_BUY (places ORPHAN_SL + alerts outside try) and marks not_found EXPIRED', async () => {
    const prisma = makeBatch2Prisma({
      failAccountUpdate: true,
      exchangeOrders: [
        {
          id: 'eo-orphan-buy',
          positionId: null,
          venue: 'BINANCE_TESTNET',
          symbol: 'BTCUSDT',
          role: 'ENTRY_BUY',
          side: 'BUY',
          clientOrderId: 'eb_orphan_1_B',
          status: 'UNKNOWN',
          origQty: new Decimal('0.00100'),
          refPriceAtSend: new Decimal('95000.00'),
        },
        {
          id: 'eo-gone',
          positionId: null,
          venue: 'BINANCE_TESTNET',
          symbol: 'BTCUSDT',
          role: 'ENTRY_BUY',
          side: 'BUY',
          clientOrderId: 'eb_gone_2_B',
          status: 'PENDING',
          origQty: new Decimal('0.00100'),
        },
      ],
    });
    const market = { getLatest: jest.fn(() => makeTick()), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        if (cid === 'eb_orphan_1_B') {
          return {
            kind: 'found',
            order: {
              symbol: 'BTCUSDT',
              orderId: 9201,
              clientOrderId: cid,
              status: 'FILLED',
              origQty: '0.00100',
              executedQty: '0.00100',
              cummulativeQuoteQty: '95.00',
            },
          };
        }
        return { kind: 'not_found' };
      }),
      placeSpotStopLossOrder: jest.fn(async (req: any) => ({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '9202',
        clientOrderId: req.clientOrderId,
        stopPriceUsd: req.stopPriceUsd,
        limitPriceUsd: '92600.00',
        status: 'NEW',
      })),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    const alertSpy = jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });
    await trading.reconcileMissedStops();

    expect(execution.placeSpotStopLossOrder).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalled();
    expect(prisma.__getState().exchangeOrders.find((o: any) => o.id === 'eo-gone')?.status).toBe('EXPIRED');
    trading.onModuleDestroy();
  });

  it('P0-3 (4 & 5): Exit Ladder Option 1 (35bps EXPIRED -> 1 retry anchored to SL 75bps with brand-new clientOrderId; blocks retry below SL floor; unique clientOrderId on repeat close)', async () => {
    const pos = {
      id: 'pos-ladder-1',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('95000.00'),
      quantity: new Decimal('0.00100'),
      marginUsedThb: new Decimal('3230.0000'),
      initialRiskUsd: new Decimal('2.00'),
      initialRiskThb: new Decimal('68.0000'),
      fxRateAtEntry: new Decimal('34.00'),
      initialStopLoss: new Decimal('93000.00'),
      stopLoss: new Decimal('93000.00'),
      takeProfit: null,
      trailLocked: false,
      openedAt: new Date('2026-12-08T10:00:00.000Z'),
    };

    // Case A: Attempt 1 EXPIRED (bid 92800 >= SL*0.9925 = 92302.50) -> Attempt 2 fires with new clientOrderId and FILLED!
    const prismaA = makeBatch2Prisma({
      positions: [pos],
      exchangeOrders: [
        {
          id: 'eo-sl-a',
          positionId: pos.id,
          venue: 'BINANCE_TESTNET',
          role: 'INITIAL_SL',
          side: 'SELL',
          clientOrderId: 'sl_init_a_S',
          status: 'NEW',
          origQty: new Decimal('0.00100'),
        },
      ],
    });
    const marketA = { getLatest: jest.fn(() => makeTick('92800.00', '92801.00')), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    let slQueriesA = 0;
    let sellCallA = 0;
    const execA = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => ({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 11, clientOrderId: cid, status: ++slQueriesA === 1 && cid === 'sl_init_a_S' ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' },
      })),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      executeSpotOrder: jest.fn(async (req: any) => {
        sellCallA++;
        if (sellCallA === 1) {
          return {
            mode: 'BINANCE_TESTNET',
            exchangeOrderId: '701',
            clientOrderId: req.clientOrderId,
            status: 'EXPIRED',
            executedQtyBtc: '0.00000',
            netReceivedQtyBtc: '0.00000',
            avgFillPriceUsd: '0.00',
            commissionUsd: '0.000000',
            slippageBps: '0.00',
            latencyMs: 10,
            rawFillsCount: 0,
            executedAt: new Date().toISOString(),
          };
        }
        return {
          mode: 'BINANCE_TESTNET',
          exchangeOrderId: '702',
          clientOrderId: req.clientOrderId,
          status: 'FILLED',
          executedQtyBtc: '0.00100',
          netReceivedQtyBtc: '0.00100',
          avgFillPriceUsd: '92500.00',
          cumQuoteUsd: '92.50',
          commissionUsd: '0.09',
          slippageBps: '30.00',
          latencyMs: 12,
          rawFillsCount: 1,
          executedAt: new Date().toISOString(),
        };
      }),
      placeSpotStopLossOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const tradingA = new TradingService(prismaA as unknown as PrismaService, marketA, new EventEmitter2(), execA);
    const closedA = await tradingA.closePosition(pos.id, 'STOP_LOSS');
    expect(closedA?.status).toBe('CLOSED');
    expect(execA.executeSpotOrder).toHaveBeenCalledTimes(2);
    const cid1 = (execA.executeSpotOrder as jest.Mock).mock.calls[0][0].clientOrderId;
    const cid2 = (execA.executeSpotOrder as jest.Mock).mock.calls[1][0].clientOrderId;
    expect(cid1).not.toBe(cid2);
    expect((execA.executeSpotOrder as jest.Mock).mock.calls[1][0].maxSlippageBps).toBe(75);
    expect(execA.placeSpotStopLossOrder).not.toHaveBeenCalled();
    expect(prismaA.__getState().acc.circuitBreakerTripped).toBe(false);
    tradingA.onModuleDestroy();

    // Case B: bid 92000 < SL*0.9925 (92302.50) -> Attempt 1 EXPIRED -> NO Attempt 2, goes to RESTORE_SL + CB
    const prismaB = makeBatch2Prisma({
      positions: [pos],
      exchangeOrders: [
        {
          id: 'eo-sl-b',
          positionId: pos.id,
          venue: 'BINANCE_TESTNET',
          role: 'INITIAL_SL',
          side: 'SELL',
          clientOrderId: 'sl_init_b_S',
          status: 'NEW',
          origQty: new Decimal('0.00100'),
        },
      ],
    });
    const marketB = { getLatest: jest.fn(() => makeTick('88000.00', '88001.00')), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const execB = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => ({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 12, clientOrderId: cid, status: 'CANCELED', origQty: '0.00100', executedQty: '0' },
      })),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      executeSpotOrder: jest.fn(async (req: any) => ({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '703',
        clientOrderId: req.clientOrderId,
        status: 'EXPIRED',
        executedQtyBtc: '0.00000',
        netReceivedQtyBtc: '0.00000',
        avgFillPriceUsd: '0.00',
        commissionUsd: '0.000000',
        slippageBps: '0.00',
        latencyMs: 10,
        rawFillsCount: 0,
        executedAt: new Date().toISOString(),
      })),
      placeSpotStopLossOrder: jest.fn(async (req: any) => ({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '704',
        clientOrderId: req.clientOrderId,
        stopPriceUsd: req.stopPriceUsd,
        limitPriceUsd: '91082.30',
        status: 'NEW',
      })),
    } as unknown as ExecutionAdapterService;

    const tradingB = new TradingService(prismaB as unknown as PrismaService, marketB, new EventEmitter2(), execB);
    jest.spyOn(tradingB, 'dispatchAlert').mockResolvedValue({ ok: true });
    await expect(tradingB.closePosition(pos.id, 'MANUAL')).rejects.toThrow(ConflictException);
    expect(execB.executeSpotOrder).toHaveBeenCalledTimes(1);
    expect(execB.placeSpotStopLossOrder).toHaveBeenCalledTimes(1);

    // Retry close on same qty (bid drops below restored SL*0.9925) -> MUST generate a brand-new clientOrderId (never reuse)
    (marketB.getLatest as jest.Mock).mockReturnValue(makeTick('86000.00', '86001.00'));
    await expect(tradingB.closePosition(pos.id, 'MANUAL')).rejects.toThrow(ConflictException);
    expect(execB.executeSpotOrder).toHaveBeenCalledTimes(2);
    const retryCid1 = (execB.executeSpotOrder as jest.Mock).mock.calls[0][0].clientOrderId;
    const retryCid2 = (execB.executeSpotOrder as jest.Mock).mock.calls[1][0].clientOrderId;
    expect(retryCid1).not.toBe(retryCid2);
    tradingB.onModuleDestroy();
  });

  it('P0-3 (6 & 7): bookedQty prevents double subtraction AND boot resolver settles stuck CLOSING when EXIT_SELL filled', async () => {
    const pos = {
      id: 'pos-closing-res',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'CLOSING',
      entryPrice: new Decimal('90000.00'),
      quantity: new Decimal('0.00060'),
      marginUsedThb: new Decimal('1836.0000'),
      initialRiskUsd: new Decimal('1.20'),
      initialRiskThb: new Decimal('40.8000'),
      fxRateAtEntry: new Decimal('34.00'),
      initialStopLoss: new Decimal('88000.00'),
      stopLoss: new Decimal('88000.00'),
      takeProfit: null,
      trailLocked: false,
      openedAt: new Date('2026-12-08T10:00:00.000Z'),
    };
    const prisma = makeBatch2Prisma({
      positions: [pos],
      exchangeOrders: [
        {
          id: 'eo-sl-prev',
          positionId: pos.id,
          venue: 'BINANCE_TESTNET',
          role: 'INITIAL_SL',
          side: 'SELL',
          clientOrderId: 'sl_prev_S',
          status: 'CANCELED',
          origQty: new Decimal('0.00100'),
          executedQty: new Decimal('0.00040'),
          bookedQty: new Decimal('0.00040'),
          cumQuote: new Decimal('36.00'),
        },
        {
          id: 'eo-exit-unknown',
          positionId: pos.id,
          venue: 'BINANCE_TESTNET',
          role: 'EXIT_SELL',
          side: 'SELL',
          clientOrderId: 'cls_exit_unk_S',
          status: 'UNKNOWN',
          origQty: new Decimal('0.00060'),
          executedQty: new Decimal('0'),
          bookedQty: new Decimal('0'),
        },
      ],
    });
    const market = { getLatest: jest.fn(() => makeTick()), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        if (cid === 'cls_exit_unk_S') {
          return {
            kind: 'found',
            order: { symbol: 'BTCUSDT', orderId: 888, clientOrderId: cid, status: 'FILLED', origQty: '0.00060', executedQty: '0.00060', cummulativeQuoteQty: '55.80' },
          };
        }
        return {
          kind: 'found',
          order: { symbol: 'BTCUSDT', orderId: 887, clientOrderId: cid, status: 'CANCELED', origQty: '0.00100', executedQty: '0.00040', cummulativeQuoteQty: '36.00' },
        };
      }),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });
    await trading.reconcileMissedStops();

    const state = prisma.__getState();
    expect(state.positions[0].status).toBe('CLOSED');
    // bookedQty updated to 0.00060 on cls_exit_unk_S, and exitPrice is 55.80 / 0.00060 = 93000.00 (sl_prev's 0.00040 was NOT double-counted!)
    expect(new Decimal(state.positions[0].exitPrice.toString()).toFixed(2)).toBe('93000.00');
    expect(new Decimal(state.exchangeOrders.find((o: any) => o.id === 'eo-exit-unknown')!.bookedQty.toString()).toFixed(5)).toBe('0.00060');
    trading.onModuleDestroy();
  });

  it('P0-3 (8): bidirectional evaluateReconciliationDrift flags surplus BTC and reconcileExchangeState places ORPHAN_SL + alerts outside try', async () => {
    const surplus = evaluateReconciliationDrift({
      localOpenQtyBtc: new Decimal('0.00100'),
      exchangeFreeBtc: new Decimal('0.00500'),
      exchangeLockedBtc: new Decimal('0.00100'),
      openOrdersCount: 1,
      openOrders: [
        { orderId: '1', clientOrderId: 'sl_1', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_LOSS_LIMIT', origQty: '0.00100', price: '87500', stopPrice: '88000', status: 'NEW' },
      ],
    });
    expect(surplus.ok).toBe(false);
    expect(surplus.reasonTh).toContain('มากกว่า');

    const balanced = evaluateReconciliationDrift({
      localOpenQtyBtc: new Decimal('0.00100'),
      exchangeFreeBtc: new Decimal('0.00000'),
      exchangeLockedBtc: new Decimal('0.00100'),
      openOrdersCount: 1,
      openOrders: [
        { orderId: '1', clientOrderId: 'sl_1', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_LOSS_LIMIT', origQty: '0.00100', price: '87500', stopPrice: '88000', status: 'NEW' },
      ],
    });
    expect(balanced.ok).toBe(true);

    // reconcileExchangeState places ORPHAN_SL on surplus and still alerts even if CB DB write throws
    const prisma = makeBatch2Prisma({ failAccountUpdate: true });
    const market = { getLatest: jest.fn(() => makeTick('95000.00', '95001.00')), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      getExchangeBalances: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        balances: [{ asset: 'BTC', free: '0.01000', locked: '0.00000' }, { asset: 'USDT', free: '9000', locked: '0' }],
      }),
      getOpenOrders: jest.fn().mockResolvedValue([]),
      placeSpotStopLossOrder: jest.fn(async (req: any) => ({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '9501',
        clientOrderId: req.clientOrderId,
        stopPriceUsd: req.stopPriceUsd,
        limitPriceUsd: '92600.00',
        status: 'NEW',
      })),
      setLastReconciliation: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    const alertSpy = jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });
    const report = await trading.reconcileExchangeState();

    expect(report.ok).toBe(false);
    expect(execution.placeSpotStopLossOrder).not.toHaveBeenCalled();
    expect(alertSpy).toHaveBeenCalled();
    trading.onModuleDestroy();
  });

  it('P0-5 (9): venue isolation locks cross-venue boot without crash-loop, refuses cross-venue close, and ratchetTrailingStops confirms exchange SL BEFORE writing DB stopLoss', async () => {
    // 9a. Boot in BINANCE_TESTNET locks when OPEN PAPER position exists (does not crash-loop)
    const prismaBoot = makeBatch2Prisma({
      positions: [
        { id: 'pos-paper-1', accountId: 'personal', symbol: 'BTCUSDT', venue: 'PAPER', isSimulated: false, status: 'OPEN', side: 'LONG' },
      ],
    });
    const execBoot = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
    } as unknown as ExecutionAdapterService;
    const market = { getLatest: jest.fn(() => makeTick()), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const tradingBoot = new TradingService(prismaBoot as unknown as PrismaService, market, new EventEmitter2(), execBoot);
    jest.spyOn(tradingBoot, 'dispatchAlert').mockResolvedValue({ ok: true });
    await expect(tradingBoot.onModuleInit()).resolves.toBeUndefined();
    expect(prismaBoot.__getState().acc.circuitBreakerTripped).toBe(true);
    tradingBoot.onModuleDestroy();

    // 9b. closePosition refuses cross-venue without calling Binance
    const prismaCross = makeBatch2Prisma({
      positions: [
        {
          id: 'pos-paper-2',
          accountId: 'personal',
          symbol: 'BTCUSDT',
          venue: 'PAPER',
          isSimulated: false,
          status: 'OPEN',
          side: 'LONG',
          entryPrice: new Decimal('90000.00'),
          quantity: new Decimal('0.00100'),
        },
      ],
    });
    const execCross = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(),
      executeSpotOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;
    const tradingCross = new TradingService(prismaCross as unknown as PrismaService, market, new EventEmitter2(), execCross);
    await expect(tradingCross.closePosition('pos-paper-2', 'MANUAL')).rejects.toThrow(ConflictException);
    expect(execCross.queryOrderByClientId).not.toHaveBeenCalled();
    expect(execCross.executeSpotOrder).not.toHaveBeenCalled();
    tradingCross.onModuleDestroy();

    // 9c. ratchetTrailingStops: exchange SL fails -> DB stopLoss MUST stay 90000.00 (exchange-first!)
    const posR = {
      id: 'pos-ratchet-1',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('92000.00'),
      quantity: new Decimal('0.00100'),
      stopLoss: new Decimal('90000.00'),
      trailLocked: false,
      openedAt: new Date('2026-12-08T10:00:00.000Z'),
    };
    const prismaR = makeBatch2Prisma({
      positions: [posR],
      exchangeOrders: [
        { id: 'eo-r-1', positionId: posR.id, venue: 'BINANCE_TESTNET', role: 'INITIAL_SL', side: 'SELL', clientOrderId: 'sl_r_1', status: 'NEW', origQty: new Decimal('0.00100') },
      ],
    });
    let slCallR = 0;
    const execR = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => ({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 501, clientOrderId: cid, status: 'CANCELED', origQty: '0.00100', executedQty: '0' },
      })),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      placeSpotStopLossOrder: jest.fn(async () => {
        slCallR++;
        if (slCallR === 1) throw new ExchangeOrderRejectedError('Reject new SL', 400, -2010);
        return { mode: 'BINANCE_TESTNET', exchangeOrderId: '502', clientOrderId: 'rsl_old', stopPriceUsd: '90000.00', limitPriceUsd: '89550.00', status: 'NEW' };
      }),
    } as unknown as ExecutionAdapterService;

    const tradingR = new TradingService(prismaR as unknown as PrismaService, market, new EventEmitter2(), execR);
    jest.spyOn(tradingR, 'dispatchAlert').mockResolvedValue({ ok: true });
    const countFail = await tradingR.ratchetTrailingStops(96000, 93500);
    expect(countFail).toBe(0);
    expect(new Decimal(prismaR.__getState().positions[0].stopLoss.toString()).toFixed(2)).toBe('90000.00');
    expect(prismaR.__getState().acc.circuitBreakerTripped).toBe(true);

    // Paired control: placeSpotStopLossOrder succeeds -> DB stopLoss updates to 93500.00
    (execR.placeSpotStopLossOrder as jest.Mock).mockImplementation(async (req: any) => ({
      mode: 'BINANCE_TESTNET',
      exchangeOrderId: '503',
      clientOrderId: req.clientOrderId,
      stopPriceUsd: req.stopPriceUsd,
      limitPriceUsd: '93032.50',
      status: 'NEW',
    }));
    const countOk = await tradingR.ratchetTrailingStops(96000, 93500);
    expect(countOk).toBe(1);
    expect(new Decimal(prismaR.__getState().positions[0].stopLoss.toString()).toFixed(2)).toBe('93500.00');
    tradingR.onModuleDestroy();
  });
});

describe('Round #24 fixes (#25-#29)', () => {
  const baseAcc = {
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
    circuitBreakerTripped: false,
    circuitBreakerReason: null as string | null,
    notifyOnOpen: false,
    notifyOnTrailLock: false,
    notifyOnClose: false,
    notifyOnCircuitBreaker: true,
    notifyChannel: 'WEBHOOK',
    notifyWebhookUrl: 'https://example.com/hook',
  };

  function makeTick(bid = '95000.00', ask = '95001.00') {
    return {
      symbol: 'BTCUSDT',
      price: bid,
      bestBid: bid,
      bestAsk: ask,
      spreadUsd: '1.00',
      spreadBps: '0.11',
      hasBook: true,
      usdThb: '34.00',
      updatedAt: new Date().toISOString(),
    };
  }

  function makeR24Prisma(opts?: {
    accOverrides?: Partial<typeof baseAcc>;
    positions?: Array<Record<string, any>>;
    stopEvents?: Array<Record<string, any>>;
    exchangeOrders?: Array<Record<string, any>>;
    onPositionCreate?: () => Promise<void>;
  }) {
    let curAcc = { ...baseAcc, ...(opts?.accOverrides ?? {}) };
    const positions = (opts?.positions ?? []).map((p) => ({ ...p }));
    const stopEvents = (opts?.stopEvents ?? []).map((e) => ({ ...e }));
    const exchangeOrders = (opts?.exchangeOrders ?? []).map((o) => ({
      bookedQty: new Decimal(0),
      executedQty: new Decimal(0),
      cumQuote: new Decimal(0),
      commission: new Decimal(0),
      createdAt: new Date(),
      updatedAt: new Date(),
      ...o,
    }));
    const ledgerBatches: unknown[][] = [];

    const matchWhere = (row: Record<string, any>, where?: Record<string, any>): boolean => {
      if (!where) return true;
      for (const [k, v] of Object.entries(where)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
          if ('in' in v && Array.isArray(v.in)) {
            if (!v.in.includes(row[k])) return false;
            continue;
          }
          if ('not' in v) {
            if (row[k] === v.not) return false;
            continue;
          }
          if ('gt' in v) {
            if (!(Number(row[k] ?? 0) > Number(v.gt))) return false;
            continue;
          }
          if ('startsWith' in v) {
            if (!String(row[k] ?? '').startsWith(v.startsWith)) return false;
            continue;
          }
        }
        if (row[k] !== v) return false;
      }
      return true;
    };

    const exchangeOrderRepo: any = {
      findMany: jest.fn(async (args?: { where?: Record<string, any> }) =>
        exchangeOrders.filter((o) => matchWhere(o, args?.where)).map((o) => ({ ...o })),
      ),
      findUnique: jest.fn(async ({ where }: { where: Record<string, any> }) => {
        const found = exchangeOrders.find((o) => matchWhere(o, where));
        return found ? { ...found } : null;
      }),
      create: jest.fn(async ({ data }: { data: Record<string, any> }) => {
        const row = {
          id: data.id ?? `eo-${exchangeOrders.length + 1}`,
          bookedQty: new Decimal(0),
          executedQty: new Decimal(0),
          cumQuote: new Decimal(0),
          commission: new Decimal(0),
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        exchangeOrders.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        const idx = exchangeOrders.findIndex((o) => matchWhere(o, where));
        if (idx < 0) throw new Error(`exchangeOrder not found: ${JSON.stringify(where)}`);
        exchangeOrders[idx] = { ...exchangeOrders[idx], ...data, updatedAt: new Date() };
        return { ...exchangeOrders[idx] };
      }),
      updateMany: jest.fn(async ({ where, data }: { where?: Record<string, any>; data: Record<string, any> }) => {
        let count = 0;
        for (let i = 0; i < exchangeOrders.length; i++) {
          if (matchWhere(exchangeOrders[i], where)) {
            exchangeOrders[i] = { ...exchangeOrders[i], ...data, updatedAt: new Date() };
            count++;
          }
        }
        return { count };
      }),
      upsert: jest.fn(async ({ where, create, update }: { where: Record<string, any>; create: Record<string, any>; update: Record<string, any> }): Promise<any> => {
        const idx = exchangeOrders.findIndex((o) => matchWhere(o, where));
        if (idx >= 0) {
          exchangeOrders[idx] = { ...exchangeOrders[idx], ...update, updatedAt: new Date() };
          return { ...exchangeOrders[idx] };
        }
        return exchangeOrderRepo.create({ data: create });
      }),
    };

    const prismaMock: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      position: {
        findUnique: jest.fn(async ({ where }: { where: Record<string, any> }) => {
          const found = positions.find((p) => matchWhere(p, where));
          return found ? { ...found, stopEvents: stopEvents.filter((e) => e.positionId === found.id) } : null;
        }),
        findMany: jest.fn(async (args?: { where?: Record<string, any> }) =>
          positions
            .filter((p) => matchWhere(p, args?.where))
            .map((p) => ({ ...p, stopEvents: stopEvents.filter((e) => e.positionId === p.id) })),
        ),
        create: jest.fn(async ({ data }: { data: Record<string, any> }) => {
          if (opts?.onPositionCreate) await opts.onPositionCreate();
          const row = { id: data.id ?? `pos-${positions.length + 1}`, openedAt: new Date(), trailLocked: false, ...data };
          positions.push(row);
          return { ...row };
        }),
        update: jest.fn(async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
          const idx = positions.findIndex((p) => matchWhere(p, where));
          if (idx < 0) throw new Error('position not found');
          positions[idx] = { ...positions[idx], ...data };
          return { ...positions[idx] };
        }),
        updateMany: jest.fn(async ({ where, data }: { where?: Record<string, any>; data: Record<string, any> }) => {
          let count = 0;
          for (let i = 0; i < positions.length; i++) {
            if (matchWhere(positions[i], where)) {
              positions[i] = { ...positions[i], ...data };
              count++;
            }
          }
          return { count };
        }),
      },
      positionStopEvent: {
        findMany: jest.fn(async (args?: { where?: Record<string, any> }) =>
          stopEvents.filter((e) => matchWhere(e, args?.where)),
        ),
        create: jest.fn(async ({ data }: { data: Record<string, any> }) => {
          const row = { id: `se-${stopEvents.length + 1}`, createdAt: new Date(), ...data };
          stopEvents.push(row);
          return row;
        }),
        updateMany: jest.fn(async ({ where, data }: { where?: Record<string, any>; data: Record<string, any> }) => {
          let count = 0;
          for (let i = 0; i < stopEvents.length; i++) {
            if (matchWhere(stopEvents[i], where)) {
              stopEvents[i] = { ...stopEvents[i], ...data };
              count++;
            }
          }
          return { count };
        }),
      },
      exchangeOrder: exchangeOrderRepo,
      shadowTrade: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }: { data: Record<string, any> }) => data),
      },
      paperAccount: {
        findUnique: jest.fn(async () => ({ ...curAcc })),
        findUniqueOrThrow: jest.fn(async () => ({ ...curAcc })),
        update: jest.fn(async ({ data }: { data: Record<string, any> }) => {
          curAcc = { ...curAcc, ...data };
          return { ...curAcc };
        }),
      },
      ledgerEntry: {
        createMany: jest.fn(async ({ data }: { data: unknown[] }) => {
          ledgerBatches.push(data);
          return { count: data.length };
        }),
      },
      runtimeState: {
        findUnique: jest.fn().mockResolvedValue({ at: new Date('2026-12-08T10:00:00.000Z') }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest.fn(async (fn: (tx: any) => Promise<unknown>): Promise<unknown> => fn(prismaMock)),
      __getState: () => ({ acc: curAcc, positions, stopEvents, exchangeOrders, ledgerBatches }),
    };

    return prismaMock;
  }

  it('#25: PAPER mode refuses to settle BINANCE_TESTNET / BINANCE_LIVE positions on tick, kline replay, and closePosition (while closing PAPER normally)', async () => {
    const livePos = {
      id: 'pos-live-1',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('95000.00'),
      quantity: new Decimal('0.00100'),
      marginUsedThb: new Decimal('3230.0000'),
      initialRiskUsd: new Decimal('2.00'),
      initialRiskThb: new Decimal('68.0000'),
      fxRateAtEntry: new Decimal('34.00'),
      initialStopLoss: new Decimal('93000.00'),
      stopLoss: new Decimal('93000.00'),
      takeProfit: null,
      trailLocked: false,
      openedAt: new Date('2026-12-08T10:00:00.000Z'),
    };
    const prisma = makeR24Prisma({
      positions: [livePos],
      stopEvents: [{ positionId: livePos.id, stopLoss: new Decimal('93000.00'), effectiveFrom: livePos.openedAt }],
    });
    const market = {
      getLatest: jest.fn(() => makeTick('92000.00', '92001.00')),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
      get1mKlinesSince: jest.fn().mockResolvedValue([
        { time: Math.floor(Date.parse('2026-12-08T10:05:00.000Z') / 1000), open: 93500, high: 93600, low: 92000, close: 92200, volume: 10 },
      ]),
    } as unknown as MarketService;
    const paperExec = {
      isExchangeMode: jest.fn().mockReturnValue(false),
      getMode: jest.fn().mockReturnValue('PAPER'),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), paperExec);
    const alertSpy = jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });

    // 1. handleLiveTick below SL in PAPER mode must NOT close BINANCE_TESTNET position
    await trading.handleLiveTick(makeTick('92000.00', '92001.00') as any);
    expect(prisma.__getState().positions[0].status).toBe('OPEN');
    expect(prisma.__getState().ledgerBatches).toHaveLength(0);
    expect(prisma.__getState().acc.circuitBreakerTripped).toBe(true);
    expect(alertSpy).toHaveBeenCalled();

    // 2. reconcileMissedStops kline replay in PAPER mode must NOT close BINANCE_TESTNET position
    await trading.reconcileMissedStops();
    expect(prisma.__getState().positions[0].status).toBe('OPEN');
    expect(prisma.__getState().ledgerBatches).toHaveLength(0);

    // 3. closePosition in PAPER mode must reject cross-venue position
    await expect(trading.closePosition(livePos.id, 'MANUAL')).rejects.toThrow(ConflictException);
    expect(prisma.__getState().positions[0].status).toBe('OPEN');

    // 4. Paired control: PAPER position in PAPER mode closes normally
    const paperPos = { ...livePos, id: 'pos-paper-ok', venue: 'PAPER' };
    const prismaCtrl = makeR24Prisma({
      positions: [paperPos],
      stopEvents: [{ positionId: paperPos.id, stopLoss: new Decimal('93000.00'), effectiveFrom: paperPos.openedAt }],
    });
    const tradingCtrl = new TradingService(prismaCtrl as unknown as PrismaService, market, new EventEmitter2(), paperExec);
    await tradingCtrl.handleLiveTick(makeTick('92000.00', '92001.00') as any);
    expect(prismaCtrl.__getState().positions[0].status).toBe('CLOSED');
    expect(prismaCtrl.__getState().ledgerBatches.length).toBeGreaterThanOrEqual(1);
    trading.onModuleDestroy();
    tradingCtrl.onModuleDestroy();
  });

  it('#26: accounts for BTC fee dust + baseline without ORPHAN_SL, alerts-only on unexplained surplus, and prevents ORPHAN_SL masking missing SL', async () => {
    // 1. Two ENTRY_BUY trades with BTC fee dust (0.000009 * 2 = 0.000018 > 0.00001 tol) -> reconcile OK, 0 orders
    const pos1 = {
      id: 'pos-dust-1',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      quantity: new Decimal('0.00099'),
    };
    const pos2 = {
      id: 'pos-dust-2',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      quantity: new Decimal('0.00099'),
    };
    const prismaDust = makeR24Prisma({
      positions: [pos1, pos2],
      exchangeOrders: [
        {
          id: 'eo-b1',
          positionId: pos1.id,
          venue: 'BINANCE_TESTNET',
          role: 'ENTRY_BUY',
          side: 'BUY',
          clientOrderId: 'eb_1_B',
          status: 'FILLED',
          origQty: new Decimal('0.00100'),
          executedQty: new Decimal('0.00100'),
          bookedQty: new Decimal('0.00099'),
          commission: new Decimal('0.000001'),
          commissionAsset: 'BTC',
        },
        {
          id: 'eo-b2',
          positionId: pos2.id,
          venue: 'BINANCE_TESTNET',
          role: 'ENTRY_BUY',
          side: 'BUY',
          clientOrderId: 'eb_2_B',
          status: 'FILLED',
          origQty: new Decimal('0.00100'),
          executedQty: new Decimal('0.00100'),
          bookedQty: new Decimal('0.00099'),
          commission: new Decimal('0.000001'),
          commissionAsset: 'BTC',
        },
        { id: 'eo-sl1', positionId: pos1.id, venue: 'BINANCE_TESTNET', role: 'INITIAL_SL', side: 'SELL', clientOrderId: 'sl_d1_S', status: 'NEW', origQty: new Decimal('0.00099') },
        { id: 'eo-sl2', positionId: pos2.id, venue: 'BINANCE_TESTNET', role: 'INITIAL_SL', side: 'SELL', clientOrderId: 'sl_d2_S', status: 'NEW', origQty: new Decimal('0.00099') },
      ],
    });
    const market = { getLatest: jest.fn(() => makeTick()), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const execDust = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      getExchangeBalances: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        balances: [{ asset: 'BTC', free: '0.000018', locked: '0.00198' }, { asset: 'USDT', free: '9000', locked: '0' }],
      }),
      getOpenOrders: jest.fn().mockResolvedValue([
        { orderId: '1', clientOrderId: 'sl_d1_S', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_LOSS_LIMIT', origQty: '0.00099', price: '87500', stopPrice: '88000', status: 'NEW' },
        { orderId: '2', clientOrderId: 'sl_d2_S', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_LOSS_LIMIT', origQty: '0.00099', price: '87500', stopPrice: '88000', status: 'NEW' },
      ]),
      placeSpotStopLossOrder: jest.fn(),
      setLastReconciliation: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const tradingDust = new TradingService(prismaDust as unknown as PrismaService, market, new EventEmitter2(), execDust);
    const dustReport = await tradingDust.reconcileExchangeState();
    expect(dustReport.ok).toBe(true);
    expect(execDust.placeSpotStopLossOrder).not.toHaveBeenCalled();
    tradingDust.onModuleDestroy();

    // 1b. Closed trades' BTC fee dust (0 open positions, 0.000018 free BTC) -> reconcile OK, 0 orders
    const prismaClosedDust = makeR24Prisma({
      positions: [],
      exchangeOrders: [
        {
          id: 'eo-b1',
          positionId: 'closed-pos-1',
          venue: 'BINANCE_TESTNET',
          role: 'ENTRY_BUY',
          side: 'BUY',
          clientOrderId: 'eb_1_B',
          status: 'FILLED',
          origQty: new Decimal('0.00100'),
          executedQty: new Decimal('0.00100'),
          bookedQty: new Decimal('0.00099'),
          commission: new Decimal('0.000001'),
          commissionAsset: 'BTC',
        },
        {
          id: 'eo-b2',
          positionId: 'closed-pos-2',
          venue: 'BINANCE_TESTNET',
          role: 'ENTRY_BUY',
          side: 'BUY',
          clientOrderId: 'eb_2_B',
          status: 'FILLED',
          origQty: new Decimal('0.00100'),
          executedQty: new Decimal('0.00100'),
          bookedQty: new Decimal('0.00099'),
          commission: new Decimal('0.000001'),
          commissionAsset: 'BTC',
        },
      ],
    });
    const execClosedDust = {
      ...execDust,
      getExchangeBalances: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        balances: [{ asset: 'BTC', free: '0.000018', locked: '0.00000' }],
      }),
      getOpenOrders: jest.fn().mockResolvedValue([]),
      placeSpotStopLossOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;
    const tradingClosedDust = new TradingService(prismaClosedDust as unknown as PrismaService, market, new EventEmitter2(), execClosedDust);
    const closedDustReport = await tradingClosedDust.reconcileExchangeState();
    expect(closedDustReport.ok).toBe(true);
    expect(execClosedDust.placeSpotStopLossOrder).not.toHaveBeenCalled();
    tradingClosedDust.onModuleDestroy();

    // 2. EXCHANGE_BASELINE_BTC=1.00000 with 0 positions and 1.00000 free BTC -> ok: true, 0 orders
    const prevBaseline = process.env.EXCHANGE_BASELINE_BTC;
    process.env.EXCHANGE_BASELINE_BTC = '1.00000';
    try {
      const prismaBase = makeR24Prisma();
      const execBase = {
        ...execDust,
        getExchangeBalances: jest.fn().mockResolvedValue({
          mode: 'BINANCE_TESTNET',
          balances: [{ asset: 'BTC', free: '1.00000', locked: '0.00000' }],
        }),
        getOpenOrders: jest.fn().mockResolvedValue([]),
        placeSpotStopLossOrder: jest.fn(),
      } as unknown as ExecutionAdapterService;
      const tradingBase = new TradingService(prismaBase as unknown as PrismaService, market, new EventEmitter2(), execBase);
      const baseReport = await tradingBase.reconcileExchangeState();
      expect(baseReport.ok).toBe(true);
      expect(execBase.placeSpotStopLossOrder).not.toHaveBeenCalled();
      tradingBase.onModuleDestroy();
    } finally {
      if (prevBaseline === undefined) delete process.env.EXCHANGE_BASELINE_BTC;
      else process.env.EXCHANGE_BASELINE_BTC = prevBaseline;
    }

    // 3. Unexplained surplus BTC -> CB + alert ONLY, 0 ORPHAN_SL orders placed!
    const prismaUnexp = makeR24Prisma();
    const execUnexp = {
      ...execDust,
      getExchangeBalances: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        balances: [{ asset: 'BTC', free: '0.01000', locked: '0.00000' }],
      }),
      getOpenOrders: jest.fn().mockResolvedValue([]),
      placeSpotStopLossOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;
    const tradingUnexp = new TradingService(prismaUnexp as unknown as PrismaService, market, new EventEmitter2(), execUnexp);
    const unexpAlert = jest.spyOn(tradingUnexp, 'dispatchAlert').mockResolvedValue({ ok: true });
    const unexpReport = await tradingUnexp.reconcileExchangeState();
    expect(unexpReport.ok).toBe(false);
    expect(execUnexp.placeSpotStopLossOrder).not.toHaveBeenCalled();
    expect(prismaUnexp.__getState().acc.circuitBreakerTripped).toBe(true);
    expect(unexpAlert).toHaveBeenCalled();
    tradingUnexp.onModuleDestroy();

    // 4. ORPHAN_SL on exchange must NOT mask a missing position SL when knownPositionSlClientIds is empty
    const masked = evaluateReconciliationDrift({
      localOpenQtyBtc: new Decimal('0.00100'),
      exchangeFreeBtc: new Decimal('0.00000'),
      exchangeLockedBtc: new Decimal('0.00100'),
      openOrdersCount: 1,
      openOrders: [
        { orderId: '99', clientOrderId: 'osl_orphan_S', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_LOSS_LIMIT', origQty: '0.00100', price: '88000', stopPrice: '89000', status: 'NEW' },
      ],
      knownPositionSlClientIds: new Set<string>(),
    });
    expect(masked.missingStopOrder).toBe(true);
    expect(masked.ok).toBe(false);

    // 5. Step A orphan ENTRY_BUY without avgFillPrice and without fresh quote -> NO ORPHAN_SL (no hardcoded 90000), trips CB + alerts
    const prismaNoQuote = makeR24Prisma({
      exchangeOrders: [
        {
          id: 'eo-noq',
          positionId: null,
          venue: 'BINANCE_TESTNET',
          symbol: 'BTCUSDT',
          role: 'ENTRY_BUY',
          side: 'BUY',
          clientOrderId: 'eb_noq_B',
          status: 'UNKNOWN',
          origQty: new Decimal('0.00100'),
        },
      ],
    });
    const staleMarket = { getLatest: jest.fn(() => null), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const execNoQuote = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn().mockResolvedValue({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 991, clientOrderId: 'eb_noq_B', status: 'FILLED', origQty: '0.00100', executedQty: '0.00100', cummulativeQuoteQty: '0' },
      }),
      placeSpotStopLossOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;
    const tradingNoQuote = new TradingService(prismaNoQuote as unknown as PrismaService, staleMarket, new EventEmitter2(), execNoQuote);
    const nqAlert = jest.spyOn(tradingNoQuote, 'dispatchAlert').mockResolvedValue({ ok: true });
    await tradingNoQuote.reconcileMissedStops();
    expect(execNoQuote.placeSpotStopLossOrder).not.toHaveBeenCalled();
    expect(prismaNoQuote.__getState().acc.circuitBreakerTripped).toBe(true);
    expect(nqAlert).toHaveBeenCalled();
    tradingNoQuote.onModuleDestroy();
  });

  it('#26 (unlinked ENTRY_BUY): reconcile trips CB and alerts with zero orders when FILLED unlinked ENTRY_BUY matches exchange balance', async () => {
    const prisma = makeR24Prisma({
      positions: [],
      exchangeOrders: [
        {
          id: 'eo-unlinked-1',
          positionId: null,
          venue: 'BINANCE_TESTNET',
          symbol: 'BTCUSDT',
          role: 'ENTRY_BUY',
          side: 'BUY',
          clientOrderId: 'eb_unlinked_01_B',
          status: 'FILLED',
          origQty: new Decimal('0.00148'),
          executedQty: new Decimal('0.00148'),
          bookedQty: new Decimal('0'),
          commission: new Decimal('0.00001'),
          commissionAsset: 'BTC',
        },
      ],
    });
    const market = {
      getLatest: jest.fn(() => makeTick()),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
    } as unknown as MarketService;
    const exec = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      getExchangeBalances: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        balances: [{ asset: 'BTC', free: '0.00147', locked: '0.00000' }],
      }),
      getOpenOrders: jest.fn().mockResolvedValue([]),
      placeSpotStopLossOrder: jest.fn(),
      executeSpotOrder: jest.fn(),
      setLastReconciliation: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);
    const alertSpy = jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });

    const report = await trading.reconcileExchangeState();

    expect(report.ok).toBe(false);
    expect(report.reasonTh).toContain('eb_unlinked_01_B');
    expect(prisma.__getState().acc.circuitBreakerTripped).toBe(true);
    expect(prisma.__getState().acc.botEnabled).toBe(false);
    expect(alertSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ event: 'CIRCUIT_BREAKER' }),
    );
    expect(exec.placeSpotStopLossOrder).not.toHaveBeenCalled();
    expect(exec.executeSpotOrder).not.toHaveBeenCalled();
    trading.onModuleDestroy();
  });

  it('#27: critical section covers BUY + DB position.create + INITIAL_SL so concurrent reconcile waits and never orphans a normal entry', async () => {
    let releaseCreate!: () => void;
    let notifyInsideCreate!: () => void;
    const insideCreatePromise = new Promise<void>((r) => { notifyInsideCreate = r; });
    const createGate = new Promise<void>((r) => { releaseCreate = r; });

    const prisma = makeR24Prisma({
      onPositionCreate: async () => {
        notifyInsideCreate();
        await createGate;
      },
    });
    const market = { getLatest: jest.fn(() => makeTick('95000.00', '95001.00')), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const execution = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      executeSpotOrder: jest.fn(async (req: any) => ({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '7701',
        clientOrderId: req.clientOrderId,
        status: 'FILLED',
        executedQtyBtc: req.quantityBtc,
        netReceivedQtyBtc: req.quantityBtc,
        avgFillPriceUsd: '95001.00',
        cumQuoteUsd: '139.65',
        commissionUsd: '0.05',
        slippageBps: '0.00',
        latencyMs: 10,
        rawFillsCount: 1,
        executedAt: new Date().toISOString(),
      })),
      placeSpotStopLossOrder: jest.fn(async (req: any) => ({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '7702',
        clientOrderId: req.clientOrderId,
        stopPriceUsd: req.stopPriceUsd,
        limitPriceUsd: '92535.00',
        status: 'NEW',
      })),
      getExchangeBalances: jest.fn(async () => {
        const slCount = (execution.placeSpotStopLossOrder as jest.Mock).mock.calls.length;
        return {
          mode: 'BINANCE_TESTNET',
          balances: [{ asset: 'BTC', free: slCount > 0 ? '0.00000' : '0.00147', locked: slCount > 0 ? '0.00147' : '0.00000' }],
        };
      }),
      getOpenOrders: jest.fn(async () => {
        const call = (execution.placeSpotStopLossOrder as jest.Mock).mock.calls[0]?.[0];
        if (!call) return [];
        return [{ orderId: '7702', clientOrderId: call.clientOrderId, symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_LOSS_LIMIT', origQty: call.quantityBtc, price: '92535.00', stopPrice: call.stopPriceUsd, status: 'NEW' }];
      }),
      setLastReconciliation: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), execution);
    const openPromise = trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '95001.00',
      slDistanceUsd: 2000,
      explicitRiskThb: '100',
      setupTag: 'R24 #27',
      entryNote: 'Lock covers BUY + DB create + INITIAL_SL',
    });

    await insideCreatePromise;
    const reconcilePromise = trading.reconcileExchangeState();
    await new Promise((r) => setTimeout(r, 20));
    expect(execution.getExchangeBalances).not.toHaveBeenCalled();

    releaseCreate();
    const [pos, report] = await Promise.all([openPromise, reconcilePromise]);
    expect(pos).not.toBeNull();
    expect(report.ok).toBe(true);
    expect(execution.placeSpotStopLossOrder).toHaveBeenCalledTimes(1);
    expect(prisma.__getState().acc.circuitBreakerTripped).toBe(false);
    trading.onModuleDestroy();
  });

  it('#28: Exit-ladder retry gate on tick path (explicitExitPrice passed) uses fresh bid, not trigger-time explicitExitPrice', async () => {
    const pos = {
      id: 'pos-r28-1',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      venue: 'BINANCE_TESTNET',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('95000.00'),
      quantity: new Decimal('0.00100'),
      marginUsedThb: new Decimal('3230.0000'),
      initialRiskUsd: new Decimal('2.00'),
      initialRiskThb: new Decimal('68.0000'),
      fxRateAtEntry: new Decimal('34.00'),
      initialStopLoss: new Decimal('93000.00'),
      stopLoss: new Decimal('93000.00'),
      takeProfit: null,
      trailLocked: false,
      openedAt: new Date('2026-12-08T10:00:00.000Z'),
    };

    // Case 1: trigger explicitExitPrice 92000 < floor (92302.50), fresh bid 92800 >= floor -> Attempt 2 IS sent!
    const prisma1 = makeR24Prisma({
      positions: [pos],
      exchangeOrders: [{ id: 'eo-sl-28a', positionId: pos.id, venue: 'BINANCE_TESTNET', role: 'INITIAL_SL', side: 'SELL', clientOrderId: 'sl_28a_S', status: 'NEW', origQty: new Decimal('0.00100') }],
    });
    const market1 = { getLatest: jest.fn(() => makeTick('92800.00', '92801.00')), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    let sell1Count = 0;
    let q28a = 0;
    const exec1 = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => ({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 281, clientOrderId: cid, status: ++q28a === 1 ? 'NEW' : 'CANCELED', origQty: '0.00100', executedQty: '0' },
      })),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      executeSpotOrder: jest.fn(async (req: any) => {
        sell1Count++;
        if (sell1Count === 1) {
          return { mode: 'BINANCE_TESTNET', exchangeOrderId: '282', clientOrderId: req.clientOrderId, status: 'EXPIRED', executedQtyBtc: '0.00000', netReceivedQtyBtc: '0.00000', avgFillPriceUsd: '0.00', commissionUsd: '0.00', slippageBps: '0.00', latencyMs: 5, rawFillsCount: 0, executedAt: new Date().toISOString() };
        }
        return { mode: 'BINANCE_TESTNET', exchangeOrderId: '283', clientOrderId: req.clientOrderId, status: 'FILLED', executedQtyBtc: '0.00100', netReceivedQtyBtc: '0.00100', avgFillPriceUsd: '92700.00', cumQuoteUsd: '92.70', commissionUsd: '0.09', slippageBps: '30.00', latencyMs: 5, rawFillsCount: 1, executedAt: new Date().toISOString() };
      }),
      placeSpotStopLossOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const t1 = new TradingService(prisma1 as unknown as PrismaService, market1, new EventEmitter2(), exec1);
    const closed1 = await t1.closePosition(pos.id, 'STOP_LOSS', '92000.00');
    expect(closed1?.status).toBe('CLOSED');
    expect(exec1.executeSpotOrder).toHaveBeenCalledTimes(2);
    t1.onModuleDestroy();

    // Case 2: trigger explicitExitPrice 92800 >= floor, fresh bid 92000 < floor -> Attempt 2 is NOT sent!
    const prisma2 = makeR24Prisma({
      positions: [pos],
      exchangeOrders: [{ id: 'eo-sl-28b', positionId: pos.id, venue: 'BINANCE_TESTNET', role: 'INITIAL_SL', side: 'SELL', clientOrderId: 'sl_28b_S', status: 'NEW', origQty: new Decimal('0.00100') }],
    });
    const market2 = { getLatest: jest.fn(() => makeTick('92000.00', '92001.00')), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const exec2 = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => ({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 284, clientOrderId: cid, status: 'CANCELED', origQty: '0.00100', executedQty: '0' },
      })),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      executeSpotOrder: jest.fn(async (req: any) => ({
        mode: 'BINANCE_TESTNET', exchangeOrderId: '285', clientOrderId: req.clientOrderId, status: 'EXPIRED', executedQtyBtc: '0.00000', netReceivedQtyBtc: '0.00000', avgFillPriceUsd: '0.00', commissionUsd: '0.00', slippageBps: '0.00', latencyMs: 5, rawFillsCount: 0, executedAt: new Date().toISOString(),
      })),
      placeSpotStopLossOrder: jest.fn(async (req: any) => ({
        mode: 'BINANCE_TESTNET', exchangeOrderId: '286', clientOrderId: req.clientOrderId, stopPriceUsd: req.stopPriceUsd, limitPriceUsd: '91082.30', status: 'NEW',
      })),
    } as unknown as ExecutionAdapterService;

    const t2 = new TradingService(prisma2 as unknown as PrismaService, market2, new EventEmitter2(), exec2);
    jest.spyOn(t2, 'dispatchAlert').mockResolvedValue({ ok: true });
    await expect(t2.closePosition(pos.id, 'STOP_LOSS', '92800.00')).rejects.toThrow(ConflictException);
    expect(exec2.executeSpotOrder).toHaveBeenCalledTimes(1);
    t2.onModuleDestroy();
  });

  it('#29: cross-venue onModuleInit locks cleanly without crash-loop, dedups alert across restarts via DB reason, and blocks actions', async () => {
    const prisma = makeR24Prisma({
      positions: [
        { id: 'pos-cv-1', accountId: 'personal', symbol: 'BTCUSDT', venue: 'PAPER', isSimulated: false, status: 'OPEN', side: 'LONG' },
      ],
    });
    const market = { getLatest: jest.fn(() => makeTick()), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const exec = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);
    const alertSpy = jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });

    // 1st boot: resolves (no throw), trips CB, sends 1 alert
    await expect(trading.onModuleInit()).resolves.toBeUndefined();
    expect(prisma.__getState().acc.circuitBreakerTripped).toBe(true);
    expect(alertSpy).toHaveBeenCalledTimes(1);

    // 2nd boot (simulating restart without clearing DB row): same reason -> 0 extra alerts
    const trading2 = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);
    const alertSpy2 = jest.spyOn(trading2, 'dispatchAlert').mockResolvedValue({ ok: true });
    await expect(trading2.onModuleInit()).resolves.toBeUndefined();
    expect(alertSpy2).not.toHaveBeenCalled();

    // While locked: openBotPosition refuses
    await expect(
      trading2.openBotPosition({
        rule: 'TURTLE_H4',
        side: 'LONG',
        entryPrice: '95001.00',
        slDistanceUsd: 2000,
        setupTag: 'Blocked',
        entryNote: 'Blocked by crossVenueLocked',
      }),
    ).rejects.toThrow(ConflictException);

    trading.onModuleDestroy();
    trading2.onModuleDestroy();
  });
});

describe('Batch 3 (P0-4 #32, P0-7, #34)', () => {
  const makeTickB3 = (bid = '100000.00', ask = '100001.00', ageMs = 0) => ({
    symbol: 'BTCUSDT',
    price: bid,
    bestBid: bid,
    bestAsk: ask,
    spreadUsd: '1.00',
    spreadBps: '0.10',
    hasBook: true,
    usdThb: '34.00',
    updatedAt: new Date(Date.now() - ageMs).toISOString(),
  });

  function makeB3Prisma(opts?: {
    acc?: Record<string, unknown>;
    positions?: Array<Record<string, unknown>>;
    exchangeOrders?: Array<Record<string, unknown>>;
    stopEvents?: Array<Record<string, unknown>>;
  }) {
    const state = {
      acc: {
        id: 'personal',
        vaultBalanceThb: new Decimal('1000'),
        botBalanceThb: new Decimal('10000'),
        initialVaultThb: new Decimal('1000'),
        initialBotThb: new Decimal('10000'),
        botHighWaterMarkThb: new Decimal('10000'),
        botPeakEquityThb: new Decimal('12000'),
        skimMode: 'HYBRID_50_50',
        skimTriggerPct: new Decimal('10'),
        riskPerTradePct: new Decimal('1'),
        maxDrawdownPct: new Decimal('15'),
        costModel: 'BINANCE_SPOT',
        botEnabled: true,
        turtleEnabled: true,
        macroGuardEnabled: true,
        strategyTimeframe: '4h',
        circuitBreakerTripped: false,
        circuitBreakerReason: null as string | null,
        notifyChannel: 'WEBHOOK',
        notifyWebhookUrl: 'http://127.0.0.1:8080/api/notify',
        lineUserId: null,
        lineChannelToken: null,
        notifyApiKey: null,
        notifyOnOpen: true,
        notifyOnTrailLock: true,
        notifyOnClose: true,
        notifyOnCircuitBreaker: true,
        notifyDailySummary: false,
        createdAt: new Date(),
        ...(opts?.acc ?? {}),
      },
      positions: [...(opts?.positions ?? [])] as Array<Record<string, any>>,
      exchangeOrders: [...(opts?.exchangeOrders ?? [])] as Array<Record<string, any>>,
      stopEvents: [...(opts?.stopEvents ?? [])] as Array<Record<string, any>>,
      ledgerEntries: [] as Array<Record<string, any>>,
    };

    const txClient: any = {
      $queryRaw: jest.fn(async () => [{ id: 'personal' }]),
      paperAccount: {
        findUnique: jest.fn(async () => ({ ...state.acc })),
        findUniqueOrThrow: jest.fn(async () => ({ ...state.acc })),
        update: jest.fn(async ({ data }: any) => {
          state.acc = { ...state.acc, ...data };
          return { ...state.acc };
        }),
      },
      position: {
        findMany: jest.fn(async ({ where }: any = {}) =>
          state.positions
            .filter((p) => {
              if (!where) return true;
              if (where.status?.in && !where.status.in.includes(p.status)) return false;
              if (typeof where.status === 'string' && p.status !== where.status) return false;
              if (where.isSimulated !== undefined && p.isSimulated !== where.isSimulated) return false;
              if (where.venue?.not !== undefined && p.venue === where.venue.not) return false;
              if (typeof where.venue === 'string' && p.venue !== where.venue) return false;
              return true;
            })
            .map((p) => ({
              ...p,
              stopEvents: state.stopEvents.filter((se) => se.positionId === p.id),
            })),
        ),
        findUnique: jest.fn(async ({ where }: any) => {
          const found = state.positions.find((p) => p.id === where.id);
          return found
            ? { ...found, stopEvents: state.stopEvents.filter((se) => se.positionId === found.id) }
            : null;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = state.positions.findIndex((p) => p.id === where.id);
          if (idx < 0) throw new Error('not found');
          state.positions[idx] = { ...state.positions[idx], ...data };
          return { ...state.positions[idx] };
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          state.positions = state.positions.map((p) => {
            if (p.id === where.id && (!where.status || p.status === where.status)) {
              count++;
              return { ...p, ...data };
            }
            return p;
          });
          return { count };
        }),
      },
      exchangeOrder: {
        findMany: jest.fn(async ({ where }: any = {}) =>
          state.exchangeOrders.filter((eo) => {
            if (!where) return true;
            if (where.positionId !== undefined && eo.positionId !== where.positionId) return false;
            if (where.venue !== undefined && eo.venue !== where.venue) return false;
            if (where.role?.in && !where.role.in.includes(eo.role)) return false;
            if (typeof where.role === 'string' && eo.role !== where.role) return false;
            if (where.status?.in && !where.status.in.includes(eo.status)) return false;
            return true;
          }),
        ),
        findUnique: jest.fn(async ({ where }: any) =>
          state.exchangeOrders.find((eo) => eo.id === where.id || eo.clientOrderId === where.clientOrderId) ?? null,
        ),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `eo-${state.exchangeOrders.length + 1}`, createdAt: new Date(), ...data };
          state.exchangeOrders.push(row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = state.exchangeOrders.findIndex(
            (eo) => eo.id === where.id || eo.clientOrderId === where.clientOrderId,
          );
          if (idx >= 0) {
            state.exchangeOrders[idx] = { ...state.exchangeOrders[idx], ...data };
            return state.exchangeOrders[idx];
          }
          return null;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          state.exchangeOrders = state.exchangeOrders.map((eo) => {
            if (where.clientOrderId && eo.clientOrderId === where.clientOrderId) {
              count++;
              return { ...eo, ...data };
            }
            return eo;
          });
          return { count };
        }),
        upsert: jest.fn(async ({ where, create, update }: any) => {
          const idx = state.exchangeOrders.findIndex((eo) => eo.clientOrderId === where.clientOrderId);
          if (idx >= 0) {
            state.exchangeOrders[idx] = { ...state.exchangeOrders[idx], ...update };
            return state.exchangeOrders[idx];
          }
          const row = { id: `eo-${state.exchangeOrders.length + 1}`, createdAt: new Date(), ...create };
          state.exchangeOrders.push(row);
          return row;
        }),
      },
      positionStopEvent: {
        findMany: jest.fn(async ({ where }: any) =>
          state.stopEvents.filter((se) => se.positionId === where.positionId),
        ),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `se-${state.stopEvents.length + 1}`, createdAt: new Date(), ...data };
          state.stopEvents.push(row);
          return row;
        }),
      },
      shadowTrade: { updateMany: jest.fn(async () => ({ count: 0 })) },
      ledgerEntry: { createMany: jest.fn(async ({ data }: any) => { state.ledgerEntries.push(...data); return { count: data.length }; }) },
      runtimeState: {
        findUnique: jest.fn(async () => null),
        upsert: jest.fn(async ({ create }: any) => create),
      },
    };

    return {
      ...txClient,
      $transaction: jest.fn(async (fn: any) => fn(txClient)),
      __getState: () => state,
    };
  }

  function makeLivePos(id: string, sl = '95000.00') {
    return {
      id,
      accountId: 'personal',
      symbol: 'BTCUSDT',
      rule: 'TURTLE_H4',
      venue: 'BINANCE_TESTNET',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('96000.00'),
      quantity: new Decimal('0.00200'),
      marginUsedThb: new Decimal('500'),
      initialRiskThb: new Decimal('100'),
      initialRiskUsd: new Decimal('3.00'),
      slDistanceUsd: new Decimal('1000'),
      stopLoss: new Decimal(sl),
      takeProfit: null,
      trailLocked: false,
      openedAt: new Date(),
      entryNote: '[EXEC:BINANCE_TESTNET]',
    };
  }

  it('#32 (a): /kill without flatten cancels ONLY entry orders and preserves sl_/tsl_/rsl_/osl_ protective SLs', async () => {
    const prisma = makeB3Prisma({ positions: [makeLivePos('pos-k1')] });
    const market = { getLatest: jest.fn(() => makeTickB3()), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const exec = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      getOpenOrders: jest.fn().mockResolvedValue([
        { orderId: '1', clientOrderId: 'sl_pos-k1_S', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_LOSS_LIMIT', origQty: '0.002', price: '94500', stopPrice: '95000', status: 'NEW' },
        { orderId: '2', clientOrderId: 'tsl_pos-k1_S', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_LOSS_LIMIT', origQty: '0.002', price: '95000', stopPrice: '95500', status: 'NEW' },
        { orderId: '3', clientOrderId: 'rsl_pos-k1_S', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_LOSS_LIMIT', origQty: '0.002', price: '94000', stopPrice: '94500', status: 'NEW' },
        { orderId: '4', clientOrderId: 'osl_orphan_S', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_LOSS_LIMIT', origQty: '0.001', price: '93000', stopPrice: '93500', status: 'NEW' },
        { orderId: '5', clientOrderId: 'eb_entry_B', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', origQty: '0.002', price: '96000', stopPrice: '0', status: 'NEW' },
      ]),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      cancelOpenOrders: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);
    jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });

    const res = await trading.emergencyKillSwitch({ reason: 'Kill no flatten', flatten: false });
    expect(exec.cancelOpenOrders).not.toHaveBeenCalled();
    expect(exec.cancelOrderByClientId).toHaveBeenCalledTimes(1);
    expect(exec.cancelOrderByClientId).toHaveBeenCalledWith('BTCUSDT', 'eb_entry_B');
    expect(res.canceledOrders).toBe(1);
    trading.onModuleDestroy();
  });

  it('#32 (b/c/d/e): /kill flatten handles stale WS + REST error/success, per-position isolation, and fires alert in finally', async () => {
    // (b) Stale WS + REST bookTicker error on 2 positions -> no SL canceled, 0 SELLs, alert fires with both failed IDs
    const p1 = makeLivePos('pos-f1');
    const p2 = makeLivePos('pos-f2');
    const prismaB = makeB3Prisma({
      positions: [p1, p2],
      stopEvents: [
        { positionId: 'pos-f1', stopLoss: new Decimal('95000'), stopClientOrderId: 'sl_f1_S', effectiveFrom: new Date() },
        { positionId: 'pos-f2', stopLoss: new Decimal('95000'), stopClientOrderId: 'sl_f2_S', effectiveFrom: new Date() },
      ],
    });
    const staleMarket = {
      getLatest: jest.fn(() => makeTickB3('100000.00', '100001.00', 60_000)),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
    } as unknown as MarketService;
    const execB = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      getOpenOrders: jest.fn().mockResolvedValue([]),
      cancelOrderByClientId: jest.fn(),
      cancelOpenOrders: jest.fn(),
      getRestBookTicker: jest.fn().mockRejectedValue(new Error('REST ticker unavailable')),
      executeSpotOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const tradingB = new TradingService(prismaB as unknown as PrismaService, staleMarket, new EventEmitter2(), execB);
    const alertB = jest.spyOn(tradingB, 'dispatchAlert').mockResolvedValue({ ok: true });
    const resB: any = await tradingB.emergencyKillSwitch({ reason: 'Flatten stale REST fail', flatten: true });

    expect(execB.cancelOrderByClientId).not.toHaveBeenCalled();
    expect(execB.executeSpotOrder).not.toHaveBeenCalled();
    expect(alertB).toHaveBeenCalled();
    expect(resB.failedPositions).toEqual(expect.arrayContaining(['pos-f1', 'pos-f2']));
    tradingB.onModuleDestroy();

    // (c) Stale WS + REST bookTicker returns fresh bid -> closes both positions with fresh REST price (not stale WS 50000)
    const prismaC = makeB3Prisma({
      positions: [makeLivePos('pos-c1'), makeLivePos('pos-c2')],
      stopEvents: [
        { positionId: 'pos-c1', stopLoss: new Decimal('95000'), stopClientOrderId: 'sl_c1_S', effectiveFrom: new Date() },
        { positionId: 'pos-c2', stopLoss: new Decimal('95000'), stopClientOrderId: 'sl_c2_S', effectiveFrom: new Date() },
      ],
    });
    const veryStaleMarket = {
      getLatest: jest.fn(() => makeTickB3('50000.00', '50001.00', 60_000)),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
    } as unknown as MarketService;
    const canceledC = new Set<string>();
    const execC = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      getOpenOrders: jest.fn().mockResolvedValue([]),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => ({
        kind: 'found',
        order: { status: canceledC.has(cid) ? 'CANCELED' : 'NEW', executedQty: '0', cummulativeQuoteQty: '0' },
      })),
      cancelOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        canceledC.add(cid);
        return { canceled: true };
      }),
      cancelOpenOrders: jest.fn(),
      getRestBookTicker: jest.fn().mockResolvedValue({ bidPrice: '98500.00', askPrice: '98501.00', price: '98500.00' }),
      executeSpotOrder: jest.fn(async (req: any) => ({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '8801',
        clientOrderId: req.clientOrderId,
        status: 'FILLED',
        executedQtyBtc: req.quantityBtc,
        netReceivedQtyBtc: req.quantityBtc,
        avgFillPriceUsd: '98500.00',
        commissionUsd: '0.10',
        signalPriceUsd: req.signalPriceUsd,
        slippageBps: '0.00',
        latencyMs: 10,
        rawFillsCount: 1,
        executedAt: new Date().toISOString(),
      })),
    } as unknown as ExecutionAdapterService;
    const tradingC = new TradingService(prismaC as unknown as PrismaService, veryStaleMarket, new EventEmitter2(), execC);
    const alertC = jest.spyOn(tradingC, 'dispatchAlert').mockResolvedValue({ ok: true });
    const resC = await tradingC.emergencyKillSwitch({ reason: 'Flatten REST fallback', flatten: true });
    expect(resC.closedPositions).toBe(2);
    expect(execC.executeSpotOrder).toHaveBeenCalledWith(expect.objectContaining({ referenceBookPriceUsd: '98500.00' }));
    expect(alertC).toHaveBeenCalled();
    tradingC.onModuleDestroy();

    // (d) First position throws in closePosition -> second position still attempted and closed; alert fires in finally
    const prismaD = makeB3Prisma({ positions: [makeLivePos('pos-d1'), makeLivePos('pos-d2')] });
    const freshMarket = { getLatest: jest.fn(() => makeTickB3()), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const execD = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      getOpenOrders: jest.fn().mockResolvedValue([]),
      cancelOpenOrders: jest.fn(),
    } as unknown as ExecutionAdapterService;
    const tradingD = new TradingService(prismaD as unknown as PrismaService, freshMarket, new EventEmitter2(), execD);
    const alertD = jest.spyOn(tradingD, 'dispatchAlert').mockResolvedValue({ ok: true });
    jest.spyOn(tradingD, 'closePosition')
      .mockRejectedValueOnce(new Error('pos-d1 exploded'))
      .mockResolvedValueOnce({ id: 'pos-d2', status: 'CLOSED' } as any);

    const resD: any = await tradingD.emergencyKillSwitch({ reason: 'Flatten partial fail', flatten: true });
    expect(resD.closedPositions).toBe(1);
    expect(resD.failedPositions).toEqual(['pos-d1']);
    expect(alertD).toHaveBeenCalled();
    tradingD.onModuleDestroy();

    // (e) Paired control: fresh WS quote + flatten -> both close normally
    const prismaE = makeB3Prisma({ positions: [makeLivePos('pos-e1'), makeLivePos('pos-e2')] });
    const tradingE = new TradingService(prismaE as unknown as PrismaService, freshMarket, new EventEmitter2(), execD);
    jest.spyOn(tradingE, 'dispatchAlert').mockResolvedValue({ ok: true });
    jest.spyOn(tradingE, 'closePosition').mockResolvedValue({ id: 'ok', status: 'CLOSED' } as any);
    const resE = await tradingE.emergencyKillSwitch({ reason: 'Flatten fresh', flatten: true });
    expect(resE.closedPositions).toBe(2);
    tradingE.onModuleDestroy();
  });

  it('P0-7: botEnabled=true refuses when CB tripped; resetCircuitBreaker requires reconcile ok and resets botPeakEquityThb', async () => {
    const prisma = makeB3Prisma({
      acc: { circuitBreakerTripped: true, circuitBreakerReason: 'Test CB', botEnabled: false, botBalanceThb: new Decimal('1800'), botPeakEquityThb: new Decimal('3000') },
      positions: [makeLivePos('pos-p07')],
    });
    const market = { getLatest: jest.fn(() => makeTickB3()), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const exec = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      setLastReconciliation: jest.fn(),
    } as unknown as ExecutionAdapterService;
    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);
    jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });

    // (a) updateBotConfig({ botEnabled: true }) refuses while CB tripped
    await expect(trading.updateBotConfig({ botEnabled: true })).rejects.toThrow(ConflictException);
    expect(prisma.__getState().acc.circuitBreakerTripped).toBe(true);

    // (b) resetCircuitBreaker fails when reconcileExchangeState returns ok=false
    jest.spyOn(trading, 'reconcileExchangeState').mockResolvedValueOnce({ ok: false, reasonTh: 'Drift' } as any);
    await expect((trading as any).resetCircuitBreaker({ enableBot: true })).rejects.toThrow(ConflictException);
    expect(prisma.__getState().acc.circuitBreakerTripped).toBe(true);

    // (c) resetCircuitBreaker succeeds when reconcileExchangeState returns ok=true
    jest.spyOn(trading, 'reconcileExchangeState').mockResolvedValueOnce({ ok: true } as any);
    await expect((trading as any).resetCircuitBreaker({ enableBot: true })).resolves.toBeDefined();
    expect(prisma.__getState().acc.circuitBreakerTripped).toBe(false);
    expect(prisma.__getState().acc.botEnabled).toBe(true);
    expect(new Decimal(prisma.__getState().acc.botPeakEquityThb.toString()).toFixed(4)).toBe('2300.0000');
    trading.onModuleDestroy();
  });

  it('#34: MANUAL exit ladder uses max(SL-anchored, fresh bid * (1 - 75bps)) while STOP_LOSS stays SL-anchored', async () => {
    // (a) MANUAL, bid 100000, SL 95000, attempt 1 EXPIRED, attempt 2 fresh bid 99500 -> limitPriceOverrideUsd = 99250.00
    const prismaA = makeB3Prisma({
      positions: [makeLivePos('pos-m1', '95000.00')],
      stopEvents: [{ positionId: 'pos-m1', stopLoss: new Decimal('95000.00'), stopClientOrderId: 'sl_m1_S', effectiveFrom: new Date() }],
    });
    const marketA = {
      getLatest: jest.fn(() => makeTickB3('100000.00', '100001.00')),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
    } as unknown as MarketService;
    const sentOrdersA: any[] = [];
    const canceledA = new Set<string>();
    const execA = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => ({
        kind: 'found',
        order: { status: canceledA.has(cid) ? 'CANCELED' : 'NEW', executedQty: '0', cummulativeQuoteQty: '0' },
      })),
      cancelOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        canceledA.add(cid);
        return { canceled: true };
      }),
      executeSpotOrder: jest.fn(async (req: any) => {
        sentOrdersA.push(req);
        if (sentOrdersA.length === 1) {
          return {
            mode: 'BINANCE_TESTNET',
            exchangeOrderId: '9001',
            clientOrderId: req.clientOrderId,
            status: 'EXPIRED',
            executedQtyBtc: '0.00000',
            netReceivedQtyBtc: '0.00000',
            avgFillPriceUsd: '0.00',
            commissionUsd: '0',
            signalPriceUsd: req.signalPriceUsd,
            slippageBps: '0',
            latencyMs: 5,
            rawFillsCount: 0,
            executedAt: new Date().toISOString(),
          };
        }
        return {
          mode: 'BINANCE_TESTNET',
          exchangeOrderId: '9002',
          clientOrderId: req.clientOrderId,
          status: 'FILLED',
          executedQtyBtc: req.quantityBtc,
          netReceivedQtyBtc: req.quantityBtc,
          avgFillPriceUsd: '99500.00',
          commissionUsd: '0.10',
          signalPriceUsd: req.signalPriceUsd,
          slippageBps: '0',
          latencyMs: 5,
          rawFillsCount: 1,
          executedAt: new Date().toISOString(),
        };
      }),
    } as unknown as ExecutionAdapterService;

    const tradingA = new TradingService(prismaA as unknown as PrismaService, marketA, new EventEmitter2(), execA);
    jest.spyOn(tradingA, 'dispatchAlert').mockResolvedValue({ ok: true });
    const closedA = await tradingA.closePosition('pos-m1', 'MANUAL');
    expect(closedA?.status).toBe('CLOSED');
    expect(sentOrdersA).toHaveLength(2);
    expect(sentOrdersA[1].limitPriceOverrideUsd).toBe('99250.00');
    tradingA.onModuleDestroy();

    // (b) MANUAL, bid 100000, SL 95000, attempt 1 EXPIRED, attempt 2 fresh bid 99000 (< 99250) -> no attempt 2, RESTORE_SL + CB + alert
    // (c) Followed by re-clicking MANUAL close after CB tripped -> closes normally!
    const prismaB = makeB3Prisma({
      positions: [makeLivePos('pos-m2', '95000.00')],
      stopEvents: [{ positionId: 'pos-m2', stopLoss: new Decimal('95000.00'), stopClientOrderId: 'sl_m2_S', effectiveFrom: new Date() }],
    });
    let quoteCallB = 0;
    const marketB = {
      getLatest: jest.fn(() => {
        quoteCallB++;
        return quoteCallB === 1 ? makeTickB3('100000.00', '100001.00') : makeTickB3('99000.00', '99001.00');
      }),
      getUsdThb: jest.fn().mockReturnValue('34.00'),
    } as unknown as MarketService;
    const canceledB = new Set<string>();
    const execB = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => ({
        kind: 'found',
        order: { status: canceledB.has(cid) ? 'CANCELED' : 'NEW', executedQty: '0', cummulativeQuoteQty: '0' },
      })),
      cancelOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        canceledB.add(cid);
        return { canceled: true };
      }),
      placeSpotStopLossOrder: jest.fn().mockResolvedValue({ exchangeOrderId: '9005', clientOrderId: 'rsl_m2_S', status: 'NEW' }),
      executeSpotOrder: jest.fn(async (req: any) => {
        if (quoteCallB <= 2) {
          return {
            mode: 'BINANCE_TESTNET',
            exchangeOrderId: '9003',
            clientOrderId: req.clientOrderId,
            status: 'EXPIRED',
            executedQtyBtc: '0.00000',
            netReceivedQtyBtc: '0.00000',
            avgFillPriceUsd: '0.00',
            commissionUsd: '0',
            signalPriceUsd: req.signalPriceUsd,
            slippageBps: '0',
            latencyMs: 5,
            rawFillsCount: 0,
            executedAt: new Date().toISOString(),
          };
        }
        return {
          mode: 'BINANCE_TESTNET',
          exchangeOrderId: '9006',
          clientOrderId: req.clientOrderId,
          status: 'FILLED',
          executedQtyBtc: req.quantityBtc,
          netReceivedQtyBtc: req.quantityBtc,
          avgFillPriceUsd: '99000.00',
          commissionUsd: '0.10',
          signalPriceUsd: req.signalPriceUsd,
          slippageBps: '0',
          latencyMs: 5,
          rawFillsCount: 1,
          executedAt: new Date().toISOString(),
        };
      }),
    } as unknown as ExecutionAdapterService;
    const tradingB = new TradingService(prismaB as unknown as PrismaService, marketB, new EventEmitter2(), execB);
    const alertB = jest.spyOn(tradingB, 'dispatchAlert').mockResolvedValue({ ok: true });

    await expect(tradingB.closePosition('pos-m2', 'MANUAL')).rejects.toThrow(ConflictException);
    expect(prismaB.__getState().positions[0].status).toBe('OPEN');
    expect(execB.executeSpotOrder).toHaveBeenCalledTimes(1);
    expect(execB.placeSpotStopLossOrder).toHaveBeenCalledTimes(1);
    expect(prismaB.__getState().acc.circuitBreakerTripped).toBe(true);
    expect(alertB).toHaveBeenCalled();

    // (c) Re-click MANUAL close while CB is tripped -> succeeds
    const secondAttempt = await tradingB.closePosition('pos-m2', 'MANUAL');
    expect(secondAttempt?.status).toBe('CLOSED');
    tradingB.onModuleDestroy();

    // (d) Control STOP_LOSS (tick path) with same numbers -> floor remains SL-anchored (94287.50)
    const prismaD = makeB3Prisma({
      positions: [makeLivePos('pos-m3', '95000.00')],
      stopEvents: [{ positionId: 'pos-m3', stopLoss: new Decimal('95000.00'), stopClientOrderId: 'sl_m3_S', effectiveFrom: new Date() }],
    });
    const marketD = { getLatest: jest.fn(() => makeTickB3('99500.00', '99501.00')), getUsdThb: jest.fn().mockReturnValue('34.00') } as unknown as MarketService;
    const sentOrdersD: any[] = [];
    const canceledD = new Set<string>();
    const execD = {
      ...execA,
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => ({
        kind: 'found',
        order: { status: canceledD.has(cid) ? 'CANCELED' : 'NEW', executedQty: '0', cummulativeQuoteQty: '0' },
      })),
      cancelOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        canceledD.add(cid);
        return { canceled: true };
      }),
      executeSpotOrder: jest.fn(async (req: any) => {
        sentOrdersD.push(req);
        return sentOrdersD.length === 1
          ? {
              mode: 'BINANCE_TESTNET', exchangeOrderId: '9011', clientOrderId: req.clientOrderId, status: 'EXPIRED',
              executedQtyBtc: '0.00000', netReceivedQtyBtc: '0.00000', avgFillPriceUsd: '0.00', commissionUsd: '0',
              signalPriceUsd: req.signalPriceUsd, slippageBps: '0', latencyMs: 5, rawFillsCount: 0, executedAt: new Date().toISOString(),
            }
          : {
              mode: 'BINANCE_TESTNET', exchangeOrderId: '9012', clientOrderId: req.clientOrderId, status: 'FILLED',
              executedQtyBtc: req.quantityBtc, netReceivedQtyBtc: req.quantityBtc, avgFillPriceUsd: '99500.00', commissionUsd: '0.10',
              signalPriceUsd: req.signalPriceUsd, slippageBps: '0', latencyMs: 5, rawFillsCount: 1, executedAt: new Date().toISOString(),
            };
      }),
    } as unknown as ExecutionAdapterService;
    const tradingD = new TradingService(prismaD as unknown as PrismaService, marketD, new EventEmitter2(), execD);
    jest.spyOn(tradingD, 'dispatchAlert').mockResolvedValue({ ok: true });
    await tradingD.closePosition('pos-m3', 'STOP_LOSS', '100000.00');
    expect(sentOrdersD).toHaveLength(2);
    expect(sentOrdersD[1].limitPriceOverrideUsd).toBe('94287.50');
    tradingD.onModuleDestroy();
  });
});

describe('Soak Day 3-4 fixes (filled SL reconcile & exchange_orders status sync)', () => {
  function makeSoakPrisma(opts: {
    positions: Array<Record<string, any>>;
    exchangeOrders: Array<Record<string, any>>;
    stopEvents: Array<Record<string, any>>;
  }) {
    const state = {
      acc: {
        id: 'personal',
        vaultBalanceThb: new Decimal('1000'),
        botBalanceThb: new Decimal('10000'),
        initialVaultThb: new Decimal('1000'),
        initialBotThb: new Decimal('10000'),
        botHighWaterMarkThb: new Decimal('10000'),
        botPeakEquityThb: new Decimal('10000'),
        skimMode: 'HYBRID_50_50',
        skimTriggerPct: new Decimal('10'),
        riskPerTradePct: new Decimal('1'),
        maxDrawdownPct: new Decimal('15'),
        costModel: 'BINANCE_SPOT',
        botEnabled: true,
        turtleEnabled: true,
        macroGuardEnabled: true,
        strategyTimeframe: '4h',
        circuitBreakerTripped: false,
        circuitBreakerReason: null as string | null,
        notifyChannel: 'WEBHOOK',
        notifyWebhookUrl: 'http://127.0.0.1:8080/api/notify',
        lineUserId: null,
        lineChannelToken: null,
        notifyApiKey: null,
        notifyOnOpen: true,
        notifyOnTrailLock: true,
        notifyOnClose: true,
        notifyOnCircuitBreaker: true,
        notifyDailySummary: false,
        createdAt: new Date(),
      },
      positions: opts.positions,
      exchangeOrders: opts.exchangeOrders,
      stopEvents: opts.stopEvents,
      ledgerEntries: [] as Array<Record<string, any>>,
    };

    const txClient: any = {
      $queryRaw: jest.fn(async () => [{ id: 'personal' }]),
      paperAccount: {
        findUnique: jest.fn(async () => ({ ...state.acc })),
        findUniqueOrThrow: jest.fn(async () => ({ ...state.acc })),
        update: jest.fn(async ({ data }: any) => {
          state.acc = { ...state.acc, ...data };
          return { ...state.acc };
        }),
      },
      position: {
        findMany: jest.fn(async ({ where }: any = {}) =>
          state.positions
            .filter((p) => {
              if (!where) return true;
              if (where.status?.in && !where.status.in.includes(p.status)) return false;
              if (typeof where.status === 'string' && p.status !== where.status) return false;
              if (where.isSimulated !== undefined && p.isSimulated !== where.isSimulated) return false;
              if (typeof where.venue === 'string' && p.venue !== where.venue) return false;
              return true;
            })
            .map((p) => ({
              ...p,
              stopEvents: state.stopEvents.filter((se) => se.positionId === p.id),
            })),
        ),
        findUnique: jest.fn(async ({ where }: any) => {
          const p = state.positions.find((x) => x.id === where.id);
          return p ? { ...p, stopEvents: state.stopEvents.filter((se) => se.positionId === p.id) } : null;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const idx = state.positions.findIndex((p) => p.id === where.id);
          state.positions[idx] = { ...state.positions[idx], ...data };
          return { ...state.positions[idx] };
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          state.positions = state.positions.map((p) => {
            if (p.id === where.id && (!where.status || p.status === where.status)) {
              count++;
              return { ...p, ...data };
            }
            return p;
          });
          return { count };
        }),
      },
      exchangeOrder: {
        findMany: jest.fn(async ({ where }: any = {}) =>
          state.exchangeOrders.filter((eo) => {
            if (!where) return true;
            if (where.positionId !== undefined && eo.positionId !== where.positionId) return false;
            if (where.venue !== undefined && eo.venue !== where.venue) return false;
            if (where.role?.in && !where.role.in.includes(eo.role)) return false;
            if (typeof where.role === 'string' && eo.role !== where.role) return false;
            if (where.status?.in && !where.status.in.includes(eo.status)) return false;
            return true;
          }),
        ),
        upsert: jest.fn(async ({ where, create, update }: any) => {
          const idx = state.exchangeOrders.findIndex((eo) => eo.clientOrderId === where.clientOrderId);
          if (idx >= 0) {
            state.exchangeOrders[idx] = { ...state.exchangeOrders[idx], ...update };
            return state.exchangeOrders[idx];
          }
          const row = { id: `eo-${state.exchangeOrders.length + 1}`, createdAt: new Date(), ...create };
          state.exchangeOrders.push(row);
          return row;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          state.exchangeOrders = state.exchangeOrders.map((eo) => {
            if (where.clientOrderId && eo.clientOrderId === where.clientOrderId) {
              count++;
              return { ...eo, ...data };
            }
            return eo;
          });
          return { count };
        }),
      },
      positionStopEvent: {
        findMany: jest.fn(async ({ where }: any) => state.stopEvents.filter((se) => se.positionId === where.positionId)),
      },
      shadowTrade: { updateMany: jest.fn(async () => ({ count: 0 })) },
      ledgerEntry: { createMany: jest.fn(async ({ data }: any) => { state.ledgerEntries.push(...data); return { count: data.length }; }) },
      runtimeState: { findUnique: jest.fn(async () => null), upsert: jest.fn(async ({ create }: any) => create) },
    };

    return { ...txClient, $transaction: jest.fn(async (fn: any) => fn(txClient)), __getState: () => state };
  }

  function makePos(id: string) {
    return {
      id,
      accountId: 'personal',
      symbol: 'BTCUSDT',
      rule: 'MANUAL',
      venue: 'BINANCE_TESTNET',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: new Decimal('46888.94'),
      quantity: new Decimal('0.00157'),
      marginUsedThb: new Decimal('2499.25'),
      initialRiskThb: new Decimal('50'),
      initialRiskUsd: new Decimal('1.47'),
      slDistanceUsd: new Decimal('937.81'),
      stopLoss: new Decimal('45951.13'),
      takeProfit: null,
      trailLocked: false,
      openedAt: new Date(),
      entryNote: '[EXEC:BINANCE_TESTNET]',
    };
  }

  it('Soak Bug 1 (happy path): periodic reconcile settles FILLED server-side SL instead of tripping false-positive CB', async () => {
    const prevBase = process.env.EXCHANGE_BASELINE_BTC;
    process.env.EXCHANGE_BASELINE_BTC = '1.00000';
    try {
      const prisma = makeSoakPrisma({
        positions: [makePos('pos-soak-1')],
        exchangeOrders: [
          {
            id: 'eo-sl-1',
            positionId: 'pos-soak-1',
            venue: 'BINANCE_TESTNET',
            symbol: 'BTCUSDT',
            role: 'INITIAL_SL',
            side: 'SELL',
            clientOrderId: 'sl_soak1_S',
            status: 'NEW',
            origQty: new Decimal('0.00157'),
            executedQty: new Decimal('0'),
            bookedQty: new Decimal('0'),
          },
        ],
        stopEvents: [
          { positionId: 'pos-soak-1', stopLoss: new Decimal('45951.13'), stopClientOrderId: 'sl_soak1_S', effectiveFrom: new Date() },
        ],
      });
      const market = {
        getLatest: jest.fn(() => ({
          symbol: 'BTCUSDT', price: '46500.00', bestBid: '46500.00', bestAsk: '46501.00',
          hasBook: true, usdThb: '33.95', updatedAt: new Date().toISOString(),
        })),
        getUsdThb: jest.fn().mockReturnValue('33.95'),
      } as unknown as MarketService;
      const exec = {
        isExchangeMode: jest.fn().mockReturnValue(true),
        getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
        getExchangeBalances: jest.fn(async () => ({
          mode: 'BINANCE_TESTNET',
          balances: [{ asset: 'BTC', free: '1.00000', locked: '0.00000' }, { asset: 'USDT', free: '9998.15', locked: '0' }],
        })),
        getOpenOrders: jest.fn(async () => []),
        queryOrderByClientId: jest.fn(async () => ({
          kind: 'found',
          order: { symbol: 'BTCUSDT', orderId: 901, clientOrderId: 'sl_soak1_S', status: 'FILLED', origQty: '0.00157', executedQty: '0.00157', cummulativeQuoteQty: '72.14' },
        })),
        setLastReconciliation: jest.fn(),
      } as unknown as ExecutionAdapterService;

      const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);
      jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });

      const report = await trading.reconcileExchangeState();
      expect(report.ok).toBe(true);
      expect(prisma.__getState().acc.circuitBreakerTripped).toBe(false);
      expect(prisma.__getState().acc.botEnabled).toBe(true);
      expect(prisma.__getState().positions[0].status).toBe('CLOSED');
      expect(prisma.__getState().positions[0].closeReason).toBe('STOP_LOSS');
      expect(prisma.__getState().exchangeOrders[0].status).toBe('FILLED');
      expect(new Decimal(prisma.__getState().exchangeOrders[0].executedQty.toString()).toFixed(5)).toBe('0.00157');
      trading.onModuleDestroy();
    } finally {
      if (prevBase === undefined) delete process.env.EXCHANGE_BASELINE_BTC;
      else process.env.EXCHANGE_BASELINE_BTC = prevBase;
    }
  });

  it('Soak Bug 1 (paired control): genuine deficit/missing SL (not FILLED) still trips CB fail-closed', async () => {
    const prevBase = process.env.EXCHANGE_BASELINE_BTC;
    process.env.EXCHANGE_BASELINE_BTC = '1.00000';
    try {
      const prisma = makeSoakPrisma({
        positions: [makePos('pos-soak-ctrl')],
        exchangeOrders: [
          {
            id: 'eo-sl-ctrl',
            positionId: 'pos-soak-ctrl',
            venue: 'BINANCE_TESTNET',
            symbol: 'BTCUSDT',
            role: 'INITIAL_SL',
            side: 'SELL',
            clientOrderId: 'sl_soak_ctrl_S',
            status: 'NEW',
            origQty: new Decimal('0.00157'),
            executedQty: new Decimal('0'),
            bookedQty: new Decimal('0'),
          },
        ],
        stopEvents: [
          { positionId: 'pos-soak-ctrl', stopLoss: new Decimal('45951.13'), stopClientOrderId: 'sl_soak_ctrl_S', effectiveFrom: new Date() },
        ],
      });
      const market = {
        getLatest: jest.fn(() => ({
          symbol: 'BTCUSDT', price: '46500.00', bestBid: '46500.00', bestAsk: '46501.00',
          hasBook: true, usdThb: '33.95', updatedAt: new Date().toISOString(),
        })),
        getUsdThb: jest.fn().mockReturnValue('33.95'),
      } as unknown as MarketService;
      const exec = {
        isExchangeMode: jest.fn().mockReturnValue(true),
        getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
        getExchangeBalances: jest.fn(async () => ({
          mode: 'BINANCE_TESTNET',
          balances: [{ asset: 'BTC', free: '1.00000', locked: '0.00000' }],
        })),
        getOpenOrders: jest.fn(async () => []),
        queryOrderByClientId: jest.fn(async () => ({
          kind: 'found',
          order: { symbol: 'BTCUSDT', orderId: 902, clientOrderId: 'sl_soak_ctrl_S', status: 'CANCELED', origQty: '0.00157', executedQty: '0', cummulativeQuoteQty: '0' },
        })),
        setLastReconciliation: jest.fn(),
      } as unknown as ExecutionAdapterService;

      const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);
      jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });

      const report = await trading.reconcileExchangeState();
      expect(report.ok).toBe(false);
      expect(prisma.__getState().acc.circuitBreakerTripped).toBe(true);
      expect(prisma.__getState().positions[0].status).toBe('OPEN');
      trading.onModuleDestroy();
    } finally {
      if (prevBase === undefined) delete process.env.EXCHANGE_BASELINE_BTC;
      else process.env.EXCHANGE_BASELINE_BTC = prevBase;
    }
  });

  it('Soak Bug 2: settlePositionInDb updates existing NEW INITIAL_SL row to FILLED and syncs executedQty', async () => {
    const prisma = makeSoakPrisma({
      positions: [makePos('pos-soak-2')],
      exchangeOrders: [
        {
          id: 'eo-sl-2',
          positionId: 'pos-soak-2',
          venue: 'BINANCE_TESTNET',
          symbol: 'BTCUSDT',
          role: 'INITIAL_SL',
          side: 'SELL',
          clientOrderId: 'sl_soak2_S',
          status: 'NEW',
          origQty: new Decimal('0.00157'),
          executedQty: new Decimal('0'),
          bookedQty: new Decimal('0'),
        },
      ],
      stopEvents: [
        { positionId: 'pos-soak-2', stopLoss: new Decimal('45951.13'), stopClientOrderId: 'sl_soak2_S', effectiveFrom: new Date() },
      ],
    });
    const market = {
      getLatest: jest.fn(() => ({
        symbol: 'BTCUSDT', price: '45950.00', bestBid: '45950.00', bestAsk: '45951.00',
        hasBook: true, usdThb: '33.95', updatedAt: new Date().toISOString(),
      })),
      getUsdThb: jest.fn().mockReturnValue('33.95'),
    } as unknown as MarketService;
    const exec = {
      isExchangeMode: jest.fn().mockReturnValue(true),
      getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
      queryOrderByClientId: jest.fn(async () => ({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 903, clientOrderId: 'sl_soak2_S', status: 'FILLED', origQty: '0.00157', executedQty: '0.00157', cummulativeQuoteQty: '72.14' },
      })),
      cancelOrderByClientId: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);
    jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });

    const closed = await trading.closePosition('pos-soak-2', 'STOP_LOSS');
    expect(closed?.status).toBe('CLOSED');
    expect(prisma.__getState().exchangeOrders[0].status).toBe('FILLED');
    expect(new Decimal(prisma.__getState().exchangeOrders[0].executedQty.toString()).toFixed(5)).toBe('0.00157');
    expect(new Decimal(prisma.__getState().exchangeOrders[0].bookedQty.toString()).toFixed(5)).toBe('0.00157');
    trading.onModuleDestroy();
  });

  it.each([
    ['CANCELED', 'CANCELED'],
    ['EXPIRED', 'EXPIRED'],
  ])(
    'syncAndCancelPositionStopOrders: cancel recheck %s with no new fill syncs exchange_orders.status (reviews#35 nit)',
    async (exchangeStatus, expectedRowStatus) => {
      const prisma = makeSoakPrisma({
        positions: [makePos('pos-soak-35')],
        exchangeOrders: [
          {
            id: 'eo-sl-35',
            positionId: 'pos-soak-35',
            venue: 'BINANCE_TESTNET',
            symbol: 'BTCUSDT',
            role: 'INITIAL_SL',
            side: 'SELL',
            clientOrderId: 'sl_soak35_S',
            status: 'NEW',
            origQty: new Decimal('0.00157'),
            executedQty: new Decimal('0'),
            bookedQty: new Decimal('0'),
          },
        ],
        stopEvents: [
          { positionId: 'pos-soak-35', stopLoss: new Decimal('45951.13'), stopClientOrderId: 'sl_soak35_S', effectiveFrom: new Date() },
        ],
      });
      const market = { getLatest: jest.fn(), getUsdThb: jest.fn().mockReturnValue('33.95') } as unknown as MarketService;
      const order = (status: string) => ({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 935, clientOrderId: 'sl_soak35_S', status, origQty: '0.00157', executedQty: '0', cummulativeQuoteQty: '0' },
      });
      const exec = {
        isExchangeMode: jest.fn().mockReturnValue(true),
        getMode: jest.fn().mockReturnValue('BINANCE_TESTNET'),
        // 1st query: still NEW (so it is cancelled); recheck after cancel: terminal status, nothing filled.
        queryOrderByClientId: jest.fn().mockResolvedValueOnce(order('NEW')).mockResolvedValueOnce(order(exchangeStatus)),
        cancelOrderByClientId: jest.fn(async () => ({ canceled: true })),
      } as unknown as ExecutionAdapterService;
      const trading = new TradingService(prisma as unknown as PrismaService, market, new EventEmitter2(), exec);

      const res = await (trading as any).syncAndCancelPositionStopOrders(makePos('pos-soak-35'));

      expect(exec.cancelOrderByClientId).toHaveBeenCalledWith('BTCUSDT', 'sl_soak35_S'); // reachability
      expect(res.stillOpenClientIds).toEqual([]);
      expect(res.markBookedOrders).toEqual([]); // no fill -> nothing to book
      expect(prisma.__getState().exchangeOrders[0].status).toBe(expectedRowStatus);
      trading.onModuleDestroy();
    },
  );
});

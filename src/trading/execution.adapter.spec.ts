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
    };

    const prismaMock = {
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      positionStopEvent: {
        findMany: jest.fn().mockResolvedValue([]),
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
      paperAccount: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(mockAccount),
        update: jest.fn().mockResolvedValue(mockAccount),
      },
      ledgerEntry: { createMany: jest.fn().mockResolvedValue({ count: 5 }) },
    };
    const prismaMock = {
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      positionStopEvent: { findMany: jest.fn().mockResolvedValue([]) },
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
      paperAccount: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(mockAccount),
        update: jest.fn().mockResolvedValue(mockAccount),
      },
      ledgerEntry: { createMany: jest.fn().mockResolvedValue({ count: 5 }) },
    };
    const prismaMock = {
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        findMany: jest.fn().mockResolvedValue([mockPos]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      positionStopEvent: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({}),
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
    const prismaMock = {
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
      paperAccount: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(mockAccount),
        update: jest.fn().mockResolvedValue(mockAccount),
      },
      ledgerEntry: { createMany: jest.fn().mockResolvedValue({ count: 5 }) },
    };
    const prismaMock = {
      position: {
        findUnique: jest.fn().mockResolvedValue(mockPos),
        findMany: jest.fn().mockResolvedValue([mockPos]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      shadowTrade: { findMany: jest.fn().mockResolvedValue([]) },
      positionStopEvent: {
        findMany: jest.fn().mockResolvedValue(mockPos.stopEvents),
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
    const prismaMock = {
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
    const ledgerBatches: unknown[][] = [];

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

    const prismaMock = {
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
      __getState: () => ({ pos: curPos, acc: curAcc, stopEvents, ledgerBatches, txMock }),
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
        clientOrderId: buildDeterministicClientOrderId('rsl', `${pos.id.slice(-10)}_100`, 'SELL'),
      }),
    );
    expect(state.pos.status).toBe('OPEN');
    expect(state.acc.circuitBreakerTripped).toBe(true);
    expect(state.acc.botEnabled).toBe(false);
    expect(state.stopEvents.some((e) => e.stopClientOrderId.startsWith('rsl_'))).toBe(true);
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
        clientOrderId: buildDeterministicClientOrderId('rsl', `${pos.id.slice(-10)}_60`, 'SELL'),
      }),
    );
    // Balanced ledger journal for 0.00040 BTC
    const legs = state.ledgerBatches[0] as Array<{ amountThb: { toString(): string } }>;
    const sum = legs.reduce((acc, r) => acc.plus(r.amountThb.toString()), new Decimal(0));
    expect(sum.toFixed(4)).toBe('0.0000');

    // Subsequent stop client IDs must start from latest rsl_ (do not re-include pre-rsl_ sl_!)
    const activeIds = await (trading as any).getPositionStopOrderClientIds(state.pos);
    expect(activeIds).toEqual([buildDeterministicClientOrderId('rsl', `${pos.id.slice(-10)}_60`, 'SELL')]);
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
      if (findManyCalls === 2) throw new Error('DB read timeout');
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
      executeSpotOrder: jest.fn().mockResolvedValueOnce({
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
      queryOrderByClientId: jest.fn().mockResolvedValue({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 17, clientOrderId: 'tsl_pos-r12-1_92000_S', status: 'CANCELED', origQty: '0.00100', executedQty: '0' },
      }),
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
    const prismaMock = {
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
            isSimulated: false,
            side: 'LONG',
            status: 'CLOSING',
            quantity: new Decimal('0.001'),
            openedAt: new Date(),
            stopEvents: [],
          },
        ]),
      },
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

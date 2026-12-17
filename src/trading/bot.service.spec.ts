import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CandleBar } from '../market/indicators';
import { BtcTick, MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { BotService } from './bot.service';
import { TradingService } from './trading.service';

function makeClosedBars(
  count: number,
  endSec: number,
  stepSec: number,
  priceFn: (i: number) => number,
): CandleBar[] {
  const bars: CandleBar[] = [];
  const start = endSec - count * stepSec;
  for (let i = 0; i < count; i++) {
    const c = priceFn(i);
    bars.push({
      time: start + i * stepSec,
      open: c - 10,
      high: c + 100,
      low: c - 100,
      close: c,
      volume: 100,
    });
  }
  return bars;
}

function makeTick(overrides: Partial<BtcTick> = {}): BtcTick {
  return {
    symbol: 'BTCUSDT',
    price: '91100.00',
    bestBid: '91099.50',
    bestAsk: '91100.50',
    spreadUsd: '1.00',
    spreadBps: '0.11',
    hasBook: true,
    open24h: '90000.00',
    high24h: '91500.00',
    low24h: '89500.00',
    volume24hQuote: '100000000',
    changePct24h: '1.22',
    usdThb: '34.00',
    btcThbPrice: '3097400',
    session: 'NEW_YORK',
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function createHarness(
  opts: {
    account?: Record<string, unknown>;
    tick?: BtcTick | null;
    h4Bars?: CandleBar[];
    d1Bars?: CandleBar[];
    acquireOnceResult?: boolean;
    sendSummaryResult?: { ok: boolean; skipped?: boolean; error?: string };
  } = {},
) {
  const account = {
    id: 'personal',
    botEnabled: true,
    turtleEnabled: true,
    macroGuardEnabled: true,
    strategyTimeframe: '4h',
    circuitBreakerTripped: false,
    notifyDailySummary: true,
    initialVaultThb: 1000,
    initialBotThb: 1000,
    riskPerTradePct: 1,
    skimTriggerPct: 5,
    skimMode: 'HYBRID_50_50',
    maxDrawdownPct: 15,
    // Production runs BINANCE_SPOT (exchange mode forces it); PERP-only cases opt in explicitly. reviews#40
    costModel: 'BINANCE_SPOT',
    ...(opts.account ?? {}),
  };

  const currentTick: BtcTick | null = opts.tick === undefined ? makeTick() : opts.tick;
  const currentH4Bars = opts.h4Bars ?? [];
  const currentD1Bars = opts.d1Bars ?? [];
  const keys = new Set<string>();

  const config = {
    get: jest.fn((_k: string, def?: string) => (def === 'true' ? 'false' : def)),
  } as unknown as ConfigService;

  const prisma = {
    position: {
      count: jest.fn().mockResolvedValue(0),
    },
  } as unknown as PrismaService;

  const redis = {
    acquireOnceKey: jest.fn(async (key: string) => {
      if (opts.acquireOnceResult !== undefined) return opts.acquireOnceResult;
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    }),
    claimOnce: jest.fn(async (key: string) => {
      if (keys.has(key)) return 'ALREADY_CLAIMED';
      keys.add(key);
      return 'ACQUIRED';
    }),
    releaseKey: jest.fn(async (key: string) => {
      keys.delete(key);
    }),
    hasKey: jest.fn(async (key: string) => keys.has(key)),
    isReady: jest.fn(() => true),
  } as unknown as RedisService;

  const market = {
    getLatest: jest.fn(() => currentTick),
    getUsdThb: jest.fn(() => '34.00'),
    getRawKlines: jest.fn(async (iv: '1h' | '4h' | '1d') =>
      iv === '1d' ? currentD1Bars : currentH4Bars,
    ),
    getHistoricalBars: jest.fn(async (iv: '1h' | '4h' | '1d') =>
      iv === '1d' ? currentD1Bars : currentH4Bars,
    ),
  } as unknown as MarketService;

  const trading: Record<string, any> = {
    ensureAccount: jest.fn(async () => account),
    openBotPosition: jest.fn(async (p) => ({ id: 'pos-1', ...p })),
    ratchetTrailingStops: jest.fn(async () => 0),
    reconcileMissedStops: jest.fn(async () => 0),
    reconcileExchangeState: jest.fn(async () => ({ ok: true })),
    evaluateMarkToMarketDrawdown: jest.fn(async () => ({ checked: true, tripped: false })),
    markGapPending: jest.fn(),
    runRecoveryCycle: jest.fn(async () => {
      await trading.reconcileMissedStops();
      await trading.reconcileExchangeState();
    }),
    sendDailySummary: jest.fn(async () => opts.sendSummaryResult ?? { ok: true }),
    dispatchAlert: jest.fn(async () => ({ ok: true })),
  };

  const events = new EventEmitter2();
  const bot = new BotService(config, prisma, redis, market, trading as unknown as TradingService, events);

  return {
    bot,
    account,
    redis,
    market,
    trading,
    prisma,
    keys,
  };
}

describe('BotService (BTC Turtle 1H/4H + D1 Macro Safety Guards)', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function freshBreakoutBars(nowSec: number, stepSec = 4 * 3600) {
    const endSec = nowSec - 120;
    const tfBars = makeClosedBars(30, endSec, stepSec, () => 90_000);
    tfBars[tfBars.length - 1] = {
      ...tfBars[tfBars.length - 1],
      open: 90_050,
      high: 91_300,
      low: 90_000,
      close: 91_200,
    };
    const d1Bars = makeClosedBars(65, endSec, 86_400, (i) => 70_000 + i * 350);
    return { tfBars, d1Bars };
  }

  it('runs the mark-to-market drawdown check on every loop, before the entry decision, and survives its failure (#63)', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = freshBreakoutBars(nowSec);
    const h = createHarness({ h4Bars: tfBars, d1Bars });
    const order: string[] = [];
    h.trading.evaluateMarkToMarketDrawdown = jest.fn(async () => {
      order.push('mtm');
      throw new Error('db down');
    });
    const origOpen = h.trading.openBotPosition;
    h.trading.openBotPosition = jest.fn(async (p: any) => {
      order.push('open');
      return origOpen(p);
    });

    await h.bot.refreshAndEvaluate();
    expect(h.trading.evaluateMarkToMarketDrawdown).toHaveBeenCalledTimes(1);
    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['mtm', 'open']);
  });

  it('opens a LIVE LONG using bestAsk, 2xATR SL, and dedupes via Redis once-key', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = freshBreakoutBars(nowSec);
    const h = createHarness({ h4Bars: tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();
    expect(h.market.getRawKlines).toHaveBeenCalledWith('4h', 80, true);
    expect(h.market.getRawKlines).toHaveBeenCalledWith('1d', 250, true);
    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(1);
    const call = (h.trading.openBotPosition as jest.Mock).mock.calls[0][0];
    expect(call.rule).toBe('TURTLE_H4');
    expect(call.isSimulated).toBe(false);
    expect(call.side).toBe('LONG');
    expect(call.entryPrice).toBe('91100.50');
    // reviews#60: 2.0 x Wilder ATR(14), hand-computed (no production helper in the oracle):
    // 28 flat bars TR=200, breakout bar TR=1300 -> ATR=(200*13+1300)/14=278.5714 -> 278.57 -> SL 557.14
    expect(call.slDistanceUsd).toBe(557.14);
    expect(call.slDistanceUsd).toBeGreaterThan(0);
    expect(call.liveGuards).toEqual({ maxOpenSameRule: 1, forbidOppositeBotSide: true });
    expect(h.trading.ratchetTrailingStops).toHaveBeenCalledTimes(1);

    await h.bot.tryExecuteTurtleEntry('4h', tfBars[tfBars.length - 1].time);
    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(1);
  });

  it('reviews#60: SL = 2.0 x Wilder ATR(14) of CLOSED bars only (varying TR, forming bar ignored)', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const endSec = nowSec - 120;
    const step = 4 * 3600;
    const { d1Bars } = freshBreakoutBars(nowSec);
    const closed = makeClosedBars(30, endSec, step, (i) => 90_000 + (i % 4) * 40).map((b, i) => ({
      ...b,
      high: b.close + 60 + (i % 5) * 30,
      low: b.close - 50 - (i % 3) * 25,
    }));
    closed[29] = { ...closed[29], open: 90_100, high: 91_400, low: 90_050, close: 91_250 };
    // still-forming bar with a huge range: closes 4h from now, must not enter the ATR
    const forming: CandleBar = { time: endSec, open: 91_250, high: 99_000, low: 80_000, close: 95_000, volume: 1 };
    const h = createHarness({ h4Bars: [...closed, forming], d1Bars });

    await h.bot.refreshAndEvaluate();
    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(1);
    const call = (h.trading.openBotPosition as jest.Mock).mock.calls[0][0];
    // Independent oracle (Python, hand-checked): TRs of the 29 closed-to-closed pairs =
    // 165,220,200,255,160,140,195,250,230,135,190,170,225,280 | 110,195,220,200,255,220,140,195,250,230,135,190,170,225,1400
    // seed = mean(first 14) ; then atr = (atr*13 + tr)/14 -> 283.8194 -> 283.82 -> SL 567.64
    // mutants: forming bar included -> 3241.38 ; period 20 -> 516.12 ; SMA(last 14) -> 575.00 ; mult 2.5 -> 709.55
    expect(call.slDistanceUsd).toBe(567.64);
  });

  it('blocks live entry when order book (hasBook) is missing', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = freshBreakoutBars(nowSec);
    const h = createHarness({
      h4Bars: tfBars,
      d1Bars,
      tick: makeTick({ hasBook: false }),
    });

    await h.bot.refreshAndEvaluate();
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
  });

  it('blocks live entry when BTC spread exceeds abnormal threshold (> 15 bps)', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = freshBreakoutBars(nowSec);
    const h = createHarness({
      h4Bars: tfBars,
      d1Bars,
      tick: makeTick({ spreadBps: '22.50' }),
    });

    await h.bot.refreshAndEvaluate();
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
  });

  it('blocks LONG breakout when D1 EMA50 Macro is BEAR', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars } = freshBreakoutBars(nowSec);
    const bearD1 = makeClosedBars(65, nowSec - 120, 86_400, (i) => 110_000 - i * 350);
    const h = createHarness({ h4Bars: tfBars, d1Bars: bearD1 });

    await h.bot.refreshAndEvaluate();
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
    const status = await h.bot.getBotStatus();
    expect(status.macro.regime).toBe('BEAR');
    expect(status.turtle.blockedByMacro).toBe(true);
  });

  it('skips chasing stale breakout (>15m old) on initial boot and marks skippedStaleSignalOnBoot', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const staleEnd = nowSec - 45 * 60;
    const tfBars = makeClosedBars(30, staleEnd, 4 * 3600, () => 90_000);
    tfBars[tfBars.length - 1] = { ...tfBars[tfBars.length - 1], close: 91_200, high: 91_300 };
    const d1Bars = makeClosedBars(65, staleEnd, 86_400, (i) => 70_000 + i * 350);

    const h = createHarness({ h4Bars: tfBars, d1Bars });
    await h.bot.refreshAndEvaluate();

    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
    const status = await h.bot.getBotStatus();
    expect(status.turtle.skippedStaleSignalOnBoot).toBe(true);
  });

  it('retries within 15m after transient hasBook=false or stale tick, and releases key on error', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = freshBreakoutBars(nowSec);
    let tick = makeTick({ hasBook: false });
    const h = createHarness({ h4Bars: tfBars, d1Bars });
    (h.market.getLatest as jest.Mock).mockImplementation(() => tick);

    await h.bot.refreshAndEvaluate();
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();

    // Stale tick (>15s old) also retries later
    tick = makeTick({ hasBook: true, updatedAt: new Date(Date.now() - 30_000).toISOString() });
    await h.bot.refreshAndEvaluate();
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();

    // First fresh attempt throws -> key released
    tick = makeTick({ hasBook: true, updatedAt: new Date().toISOString() });
    (h.trading.openBotPosition as jest.Mock).mockRejectedValueOnce(new Error('transient db error'));
    await h.bot.refreshAndEvaluate();
    expect(h.redis.releaseKey).toHaveBeenCalledTimes(1);

    // Next attempt succeeds on same bar
    await h.bot.refreshAndEvaluate();
    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(2);
  });

  it('blocks SHORT breakout when account costModel is BINANCE_SPOT', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const endSec = nowSec - 120;
    const tfBars = makeClosedBars(30, endSec, 4 * 3600, () => 90_000);
    tfBars[tfBars.length - 1] = {
      ...tfBars[tfBars.length - 1],
      open: 89_900,
      high: 90_000,
      low: 88_000,
      close: 88_200,
    };
    const bearD1 = makeClosedBars(65, endSec, 86_400, (i) => 110_000 - i * 350);
    const h = createHarness({
      account: { costModel: 'BINANCE_SPOT' },
      h4Bars: tfBars,
      d1Bars: bearD1,
    });

    await h.bot.refreshAndEvaluate();
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
  });

  it('boots cleanly on 1h without fake switch, and skips chasing stale bar on 4h->1h switch', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = freshBreakoutBars(nowSec, 3600);
    const h = createHarness({
      account: { strategyTimeframe: '1h' },
      h4Bars: tfBars,
      d1Bars,
    });

    // Fresh 1h boot opens immediately (not falsely blocked by tfSwitched)
    await h.bot.refreshAndEvaluate();
    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(1);

    // Live switch 4h -> 1h skips chasing bar
    const hSwitch = createHarness({
      account: { strategyTimeframe: '4h' },
      h4Bars: makeClosedBars(30, nowSec - 120, 4 * 3600, () => 90_000),
      d1Bars,
    });
    await hSwitch.bot.refreshAndEvaluate();
    hSwitch.account.strategyTimeframe = '1h';
    (hSwitch.market.getRawKlines as jest.Mock).mockImplementation(async (iv: '1h' | '4h' | '1d') =>
      iv === '1d' ? d1Bars : tfBars,
    );
    await hSwitch.bot.refreshAndEvaluate();
    expect(hSwitch.trading.openBotPosition).not.toHaveBeenCalled();

    const status = await hSwitch.bot.getBotStatus();
    expect(status.strategyTimeframe).toBe('1h');
    expect(typeof status.macro.regime).toBe('string');
    expect(typeof status.r1.state).toBe('string');
    expect(typeof status.r1.buyLevel).toBe('number');
    expect(typeof status.r1.sellLevel).toBe('number');
  });

  it('formats next bar close time explicitly in Asia/Bangkok (UTC+7)', async () => {
    // 14:20:00 UTC === 21:20:00 Bangkok -> next 1h bar closes at 15:00 UTC === 22:00 Bangkok
    const fixedMs = Date.UTC(2026, 11, 4, 14, 20, 0);
    jest.useFakeTimers().setSystemTime(fixedMs);
    const nowSec = Math.floor(fixedMs / 1000);
    const closedEnd = Date.UTC(2026, 11, 4, 14, 0, 0) / 1000;
    const tfBars = makeClosedBars(30, closedEnd, 3600, () => 90_000);
    const d1Bars = makeClosedBars(65, nowSec, 86_400, (i) => 110_000 - i * 350);

    // PERP opt-in: on SPOT a D1 bear shows the idle-by-design text instead of the next bar time
    const h = createHarness({
      account: { strategyTimeframe: '1h', costModel: 'BINANCE_PERP' },
      h4Bars: tfBars,
      d1Bars,
    });
    await h.bot.refreshAndEvaluate();
    const status = await h.bot.getBotStatus();
    expect(status.plainStatusTh).toContain('22:00');
  });

  it('sends daily summary once at/after 21:00 BKK and sets retry backoff on failure', async () => {
    // 2026-12-04 14:30:00 UTC === 21:30:00 Bangkok (UTC+7)
    jest.useFakeTimers().setSystemTime(Date.UTC(2026, 11, 4, 14, 30, 0));

    const hFail = createHarness({ sendSummaryResult: { ok: false, error: 'timeout' } });
    await hFail.bot.refreshAndEvaluate();
    expect(hFail.trading.sendDailySummary).toHaveBeenCalledTimes(1);
    expect(hFail.keys.has('btcqt:daily-summary:retry')).toBe(true);
    expect(hFail.keys.has('btcqt:daily-summary:2026-12-04')).toBe(false);

    await hFail.bot.refreshAndEvaluate();
    expect(hFail.trading.sendDailySummary).toHaveBeenCalledTimes(1);

    const hOk = createHarness({ sendSummaryResult: { ok: true } });
    await hOk.bot.refreshAndEvaluate();
    await hOk.bot.refreshAndEvaluate();
    expect(hOk.trading.sendDailySummary).toHaveBeenCalledTimes(1);
    expect(hOk.keys.has('btcqt:daily-summary:2026-12-04')).toBe(true);
  });

  it('guards daily summary in-memory so Redis outage in strict mode cannot spam 180x/night (E-M3)', async () => {
    jest.useFakeTimers().setSystemTime(Date.UTC(2026, 11, 4, 14, 30, 0));
    const hStrictDown = createHarness({
      acquireOnceResult: false, // simulates STRICT_REDIS_LOCKS=true when Redis is down
      sendSummaryResult: { ok: true },
    });
    (hStrictDown.redis.hasKey as jest.Mock).mockResolvedValue(false);

    await hStrictDown.bot.refreshAndEvaluate();
    await hStrictDown.bot.refreshAndEvaluate();
    await hStrictDown.bot.refreshAndEvaluate();
    expect(hStrictDown.trading.sendDailySummary).toHaveBeenCalledTimes(1);
  });

  it('runs boot recovery (reconcileMissedStops -> reconcileExchangeState) before refreshAndEvaluate, and re-runs on first WS open (P0-1)', async () => {
    const h = createHarness();
    ((h.bot as any).config.get as jest.Mock).mockImplementation((k: string, def?: string) =>
      k === 'MARKET_STREAM_ENABLED' ? 'true' : def === 'true' ? 'false' : def,
    );
    const callOrder: string[] = [];
    let releaseFirst!: () => void;
    let firstRun = true;

    (h.trading as any).markGapPending = jest.fn(() => callOrder.push('markGapPending'));
    (h.trading as any).reconcileMissedStops = jest.fn(async () => {
      callOrder.push('reconcileMissedStops');
      if (firstRun) {
        firstRun = false;
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
      return 0;
    });
    (h.trading as any).reconcileExchangeState = jest.fn(async () => {
      callOrder.push('reconcileExchangeState');
      return { ok: true };
    });
    const refreshSpy = jest.spyOn(h.bot, 'refreshAndEvaluate').mockImplementation(async () => {
      callOrder.push('refreshAndEvaluate');
    });

    h.bot.onModuleInit();
    await new Promise((r) => setTimeout(r, 10));
    expect(refreshSpy).not.toHaveBeenCalled();

    releaseFirst();
    await new Promise((r) => setTimeout(r, 15));

    // WS first open arrives after boot recovery -> runs second recovery
    h.bot.handleWsReconnected();
    await new Promise((r) => setTimeout(r, 15));

    expect((h.trading.reconcileMissedStops as jest.Mock).mock.calls.length).toBe(2);
    expect((h.trading.reconcileExchangeState as jest.Mock).mock.calls.length).toBe(2);
    expect(callOrder.indexOf('refreshAndEvaluate')).toBeGreaterThan(
      callOrder.indexOf('reconcileExchangeState'),
    );
    h.bot.onModuleDestroy();
  });
});

describe('#38 bot status copy: what the bot WILL do (Spot + D1 BEAR is idle by design)', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** Price inside the Donchian 20 range on 4h, D1 closes falling well below EMA50 (BEAR). */
  function bearInRange(account: Record<string, unknown>) {
    const endSec = Math.floor(Date.now() / 1000) - 120;
    const tfBars = makeClosedBars(30, endSec, 4 * 3600, () => 90_000);
    const bearD1 = makeClosedBars(65, endSec, 86_400, (i) => 110_000 - i * 350);
    return createHarness({ account, h4Bars: tfBars, d1Bars: bearD1, tick: makeTick({ price: '90000.00' }) });
  }

  it('SPOT + BEAR + macro guard -> IDLE_SPOT_BEAR, no SHORT wording, EMA50 level shown, no SHORT distance', async () => {
    const h = bearInRange({ costModel: 'BINANCE_SPOT' });
    await h.bot.refreshAndEvaluate();
    const s = await h.bot.getBotStatus();

    expect(s.macro.regime).toBe('BEAR');
    expect(s.turtle.state).toBe('IDLE_SPOT_BEAR');
    expect(s.r1.state).toBe('IDLE_SPOT_BEAR');
    expect(s.canShort).toBe(false);
    expect(s.plainStatusTh).not.toMatch(/SHORT|เน้นขาย|หลุด/);
    const emaTxt = `$${s.macro.ema50!.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
    expect(s.plainStatusTh).toContain(emaTxt);
    expect(s.plainStatusTh).toContain('พักรอขาขึ้น');
    expect(s.turtle.idleReasonTh).toContain(emaTxt);
    expect(s.turtle.distToShortPct).toBeNull();
    expect(s.turtle.distToEma50Pct).toBeGreaterThan(0);
    // The formula's "waiting for a breakout" note must not be shown while no entry is possible.
    expect(s.turtle.reasonTh).not.toContain('รอปิดแท่ง');
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
  });

  it('PERP + BEAR keeps the SHORT / lo20 wording and WATCHING state (no regress)', async () => {
    const h = bearInRange({ costModel: 'BINANCE_PERP' });
    await h.bot.refreshAndEvaluate();
    const s = await h.bot.getBotStatus();

    expect(s.turtle.state).toBe('WATCHING');
    expect(s.canShort).toBe(true);
    expect(s.plainStatusTh).toContain('เน้นขาย SHORT');
    expect(s.plainStatusTh).toContain(`$${s.turtle.donchianLow20!.toLocaleString('en-US')}`);
    expect(s.turtle.distToShortPct).not.toBeNull();
    expect(s.turtle.idleReasonTh).toBeNull();
  });

  it('SPOT + BEAR with macro guard OFF is not idle (a LONG breakout can still open) and never mentions SHORT', async () => {
    const h = bearInRange({ costModel: 'BINANCE_SPOT', macroGuardEnabled: false });
    await h.bot.refreshAndEvaluate();
    const s = await h.bot.getBotStatus();

    expect(s.turtle.state).toBe('WATCHING');
    expect(s.plainStatusTh).not.toMatch(/SHORT|เน้นขาย/);
    expect(s.plainStatusTh).toContain(`$${s.turtle.donchianHigh20!.toLocaleString('en-US')}`);
  });

  it('CB still wins over idle, and the daily summary gets the same state + D1 line as /bot/status', async () => {
    const hCb = bearInRange({ costModel: 'BINANCE_SPOT', circuitBreakerTripped: true });
    await hCb.bot.refreshAndEvaluate();
    expect((await hCb.bot.getBotStatus()).turtle.state).toBe('CIRCUIT_BREAKER');

    // 2026-12-04 14:30 UTC === 21:30 Bangkok -> daily summary is due
    jest.useFakeTimers().setSystemTime(Date.UTC(2026, 11, 4, 14, 30, 0));
    const h = bearInRange({ costModel: 'BINANCE_SPOT' });
    await h.bot.refreshAndEvaluate();
    expect(h.trading.sendDailySummary).toHaveBeenCalledTimes(1);
    const [force, ctx] = (h.trading.sendDailySummary as jest.Mock).mock.calls[0];
    expect(force).toBe(false);
    expect(ctx.state).toBe('IDLE_SPOT_BEAR');
    expect(ctx.plainStatusTh).toContain('พักรอขาขึ้น');
    expect(ctx.d1RegimeLineTh).toContain('ขาลง');
  });
});

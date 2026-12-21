import { ConflictException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CandleBar } from '../market/indicators';
import { BtcTick, MarketService } from '../market/market.service';
import { RedisService } from '../redis/redis.service';
import { BotService } from './bot.service';

// Bot-level tests for reviews#57 (stale-bar heartbeat), reviews#59 (dead-man ping on real progress)
// and reviews#64 (decision ledger). Collaborators are plain fakes so this file only depends on
// BotService's public surface (refreshAndEvaluate / handleTick / getBotStatus).

const H4 = 4 * 3600;
const D1 = 86_400;
// 2026-12-04 14:30:00 UTC === 21:30 Bangkok (daily summary window)
const SUMMARY_TIME_MS = Date.UTC(2026, 11, 4, 14, 30, 0);

function makeClosedBars(count: number, endSec: number, stepSec: number, priceFn: (i: number) => number): CandleBar[] {
  const bars: CandleBar[] = [];
  const start = endSec - count * stepSec;
  for (let i = 0; i < count; i++) {
    const c = priceFn(i);
    bars.push({ time: start + i * stepSec, open: c - 10, high: c + 100, low: c - 100, close: c, volume: 100 });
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

/** Breakout LONG on the last closed bar (closed `ageSec` ago) with a BULL D1 whose last bar closed `d1AgeSec` ago. */
function breakoutBars(nowSec: number, ageSec = 120, d1AgeSec = ageSec) {
  const endSec = nowSec - ageSec;
  const tfBars = makeClosedBars(30, endSec, H4, () => 90_000);
  tfBars[tfBars.length - 1] = { ...tfBars[tfBars.length - 1], open: 90_050, high: 91_300, low: 90_000, close: 91_200 };
  const d1Bars = makeClosedBars(65, nowSec - d1AgeSec, D1, (i) => 70_000 + i * 350);
  return { tfBars, d1Bars };
}

/** Flat bars (no breakout) whose last closed bar closed `ageSec` ago. */
function flatBars(nowSec: number, ageSec: number) {
  return {
    tfBars: makeClosedBars(30, nowSec - ageSec, H4, () => 90_000),
    d1Bars: makeClosedBars(65, nowSec - ageSec, D1, (i) => 70_000 + i * 350),
  };
}

type Fn = jest.Mock;

function createHarness(
  opts: {
    account?: Record<string, unknown>;
    tfBars?: CandleBar[];
    d1Bars?: CandleBar[];
    redisReady?: boolean;
    /** Replaces the fake Redis SET: (key) => 'OK' | null, or throws like a server error reply. */
    redisSet?: (key: string) => Promise<'OK' | null>;
    openResult?: unknown;
    streamEnabled?: boolean;
  } = {},
) {
  const account: Record<string, unknown> = {
    id: 'personal',
    botEnabled: true,
    turtleEnabled: true,
    macroGuardEnabled: true,
    strategyTimeframe: '4h',
    circuitBreakerTripped: false,
    circuitBreakerReason: null,
    notifyDailySummary: true,
    costModel: 'BINANCE_SPOT',
    ...(opts.account ?? {}),
  };
  const bars = { tf: opts.tfBars ?? [], d1: opts.d1Bars ?? [] };
  const keys = new Set<string>();

  const config = {
    get: jest.fn((k: string, def?: string) => (k === 'MARKET_STREAM_ENABLED' ? String(opts.streamEnabled ?? false) : def)),
  } as unknown as ConfigService;
  const prisma = { position: { count: jest.fn().mockResolvedValue(0) } };
  // The real RedisService in production mode (strict locks) over a fake ioredis client.
  const redis = new RedisService({ get: (k: string, def?: string) => (k === 'STRICT_REDIS_LOCKS' ? 'true' : def) } as unknown as ConfigService);
  const redisClient = {
    status: (opts.redisReady ?? true) ? 'ready' : 'reconnecting',
    set: jest.fn(
      opts.redisSet ??
        (async (key: string) => {
          if (keys.has(key)) return null;
          keys.add(key);
          return 'OK';
        }),
    ),
    exists: jest.fn(async (key: string) => (keys.has(key) ? 1 : 0)),
    del: jest.fn(async (key: string) => (keys.delete(key) ? 1 : 0)),
  };
  (redis as unknown as { client: unknown }).client = redisClient;
  const market = {
    getLatest: jest.fn(() => makeTick({ updatedAt: new Date().toISOString() })),
    getUsdThb: jest.fn(() => '34.00'),
    getRawKlines: jest.fn(async (iv: string) => (iv === '1d' ? bars.d1 : bars.tf)),
  } as unknown as MarketService;
  const trading: Record<string, Fn> = {
    ensureAccount: jest.fn(async () => account),
    openBotPosition: jest.fn(async (p: Record<string, unknown>) =>
      opts.openResult !== undefined ? opts.openResult : { id: 'pos-1', ...p },
    ),
    ratchetTrailingStops: jest.fn(async () => 0),
    reconcileExchangeState: jest.fn(async () => ({ ok: true })),
    markGapPending: jest.fn(),
    runRecoveryCycle: jest.fn(async () => undefined),
    sendDailySummary: jest.fn(async () => ({ ok: true })),
    dispatchAlert: jest.fn(async () => ({ ok: true })),
  };
  const freshness = { publish: jest.fn() };
  const ledger = {
    record: jest.fn(async () => true),
    classifyNullEntry: jest.fn(async () => ({ reason: 'IOC_EXPIRED', detail: 'ENTRY_BUY eb-1 EXPIRED' })),
    venue: jest.fn(() => 'BINANCE_TESTNET'),
  };
  const deadman = { ping: jest.fn(async () => true) };

  const events = new EventEmitter2();
  // Trailing collaborators (freshness, ledger, dead-man) are optional constructor params of BotService.
  const BotCtor = BotService as unknown as new (...args: unknown[]) => BotService;
  const bot = new BotCtor(config, prisma, redis, market, trading, events, freshness, ledger, deadman);
  const setBars = (tf: CandleBar[], d1: CandleBar[]) => {
    bars.tf = tf;
    bars.d1 = d1;
  };
  return { bot, prisma, account, keys, redisClient, market, trading, freshness, ledger, deadman, setBars };
}

const flush = () => new Promise<void>((r) => setImmediate(r));
const pings = (h: ReturnType<typeof createHarness>, kind: string) =>
  h.deadman.ping.mock.calls.filter((c: unknown[]) => c[0] === kind).length;
const alerts = (h: ReturnType<typeof createHarness>) =>
  h.trading.dispatchAlert.mock.calls.map((c: unknown[]) => c[1] as { event: string; title: string; description: string });
const recorded = (h: ReturnType<typeof createHarness>) =>
  h.ledger.record.mock.calls.map((c: unknown[]) => c[0] as Record<string, unknown>);

/** Evaluates one flat bar normally, then moves the clock 4 h to 2 min after a breakout bar closed. */
async function closeBreakoutBarAfterAProcessedBar(h: ReturnType<typeof createHarness>) {
  useClock(SUMMARY_TIME_MS - 8 * 3600_000);
  const flat = flatBars(Math.floor(Date.now() / 1000), 120);
  h.setBars(flat.tfBars, flat.d1Bars);
  await h.bot.refreshAndEvaluate();
  jest.setSystemTime(Date.now() + H4 * 1000);
  const next = breakoutBars(Math.floor(Date.now() / 1000));
  h.setBars(next.tfBars, next.d1Bars);
  h.ledger.record.mockClear();
  h.trading.dispatchAlert.mockClear();
  h.deadman.ping.mockClear();
  const barTimeSec = next.tfBars[next.tfBars.length - 1].time;
  return { barTimeSec, claimKey: `btcqt:turtle:4h:bar:${barTimeSec}` };
}

function useClock(ms: number) {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }).setSystemTime(ms);
}

describe('BotService stale-bar heartbeat (reviews#57)', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('stale bars (last closed 4h bar 107 h old) report turtle.state STALE_DATA, not WATCHING, with the bar date (reviews#57)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = flatBars(nowSec, 107 * 3600);
    const h = createHarness({ tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();
    const status = (await h.bot.getBotStatus()) as unknown as Record<string, any>;

    expect(status.turtle.state).toBe('STALE_DATA');
    expect(status.freshness.stale).toBe(true);
    expect(status.freshness.reasons).toContain('TF_BAR_STALE');
    expect(status.plainStatusTh).toContain('ข้อมูลแท่ง');
    expect(status.plainStatusTh).toContain('ค้าง');
    // last closed bar 2026-11-30 00:30 UTC === 30 Nov 07:30 Bangkok: the date must be visible, not only HH:MM
    expect(status.plainStatusTh).toMatch(/30 พ\.ย\./);
  });

  it('fresh bars keep turtle.state WATCHING and report freshness fresh (reviews#57)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = flatBars(nowSec, 120);
    const h = createHarness({ tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();
    const status = (await h.bot.getBotStatus()) as unknown as Record<string, any>;

    expect(status.turtle.state).toBe('WATCHING');
    expect(status.freshness.status).toBe('fresh');
    expect(status.freshness.stale).toBe(false);
  });

  it('daily summary at 21:30 BKK with stale bars is sent flagged stale with the last bar date (reviews#57)', async () => {
    useClock(SUMMARY_TIME_MS);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = flatBars(nowSec, 107 * 3600);
    const h = createHarness({ tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();

    expect(h.trading.sendDailySummary).toHaveBeenCalledTimes(1);
    const status = h.trading.sendDailySummary.mock.calls[0][1] as { stale: boolean; fields: Array<{ name: string; value: string }> };
    expect(status).toBeDefined();
    expect(status.stale).toBe(true);
    const text = status.fields.map((f) => `${f.name}: ${f.value}`).join('\n');
    expect(text).toMatch(/ค้าง/);
    expect(text).toMatch(/30 พ\.ย\./);
  });

  it.each([
    ['stale', 107 * 3600],
    ['fresh', 120],
  ])('the manual "send now" summary carries the same context as the 21:00 one: %s bars (reviews#85)', async (kind, ageSec) => {
    useClock(SUMMARY_TIME_MS);
    const { tfBars, d1Bars } = flatBars(Math.floor(Date.now() / 1000), ageSec);
    const h = createHarness({ tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();
    await h.bot.sendDailySummaryNow();

    const [scheduled, manual] = h.trading.sendDailySummary.mock.calls as Array<[boolean, { stale: boolean }]>;
    expect([scheduled[0], manual[0]]).toEqual([false, true]);
    expect(manual[1]).toEqual(scheduled[1]);
    expect(manual[1].stale).toBe(kind === 'stale');
  });

  it('daily summary with fresh bars carries mode, bot state, D1 regime and last bar time (reviews#57)', async () => {
    useClock(SUMMARY_TIME_MS);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = flatBars(nowSec, 120);
    const h = createHarness({ tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();

    const status = h.trading.sendDailySummary.mock.calls[0][1] as {
      state: string;
      d1RegimeLineTh: string;
      stale: boolean;
      fields: Array<{ name: string; value: string }>;
    };
    expect(status.stale).toBe(false);
    expect(status.state).toBe('WATCHING');
    expect(status.d1RegimeLineTh).toContain('ขาขึ้น');
    expect(status.fields.map((f) => f.name)).toEqual(['ข้อมูลแท่ง', 'โหมด']); // state and D1 are already in the card
    const text = status.fields.map((f) => `${f.name}: ${f.value}`).join('\n');
    expect(text).toContain('BINANCE_TESTNET');
    expect(text).toContain('4 ธ.ค.');
  });

  it('stale-bar ticks: 200 ticks cause at most one refresh per 30 s and no signed reconcile (reviews#57 hot-loop)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = flatBars(nowSec, 107 * 3600);
    const h = createHarness({ tfBars, d1Bars });
    await h.bot.refreshAndEvaluate(); // seeds the stale snapshot (closedBarTime far in the past)
    (h.market.getRawKlines as Fn).mockClear();
    h.trading.reconcileExchangeState.mockClear();

    for (let i = 0; i < 200; i++) {
      h.bot.handleTick(makeTick());
      await flush();
    }

    expect((h.market.getRawKlines as Fn).mock.calls.length).toBeLessThanOrEqual(2); // one refresh = tf + 1d
    expect(h.trading.reconcileExchangeState).not.toHaveBeenCalled();
  });

  it('a stale-bar tick may refresh again once 30 s have passed (reviews#57)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = flatBars(nowSec, 107 * 3600);
    const h = createHarness({ tfBars, d1Bars });
    await h.bot.refreshAndEvaluate();
    (h.market.getRawKlines as Fn).mockClear();

    h.bot.handleTick(makeTick());
    await flush();
    expect((h.market.getRawKlines as Fn).mock.calls.length).toBe(2);

    jest.setSystemTime(Date.now() + 29_000);
    h.bot.handleTick(makeTick());
    await flush();
    expect((h.market.getRawKlines as Fn).mock.calls.length).toBe(2);

    jest.setSystemTime(Date.now() + 2_000);
    h.bot.handleTick(makeTick());
    await flush();
    expect((h.market.getRawKlines as Fn).mock.calls.length).toBe(4);
  });

  it('exchange reconcile is time-based (every 5 min), not every 5th refresh (reviews#57)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = flatBars(nowSec, 120);
    const h = createHarness({ tfBars, d1Bars });

    for (let i = 0; i < 6; i++) await h.bot.refreshAndEvaluate();
    expect(h.trading.reconcileExchangeState).not.toHaveBeenCalled();

    jest.setSystemTime(Date.now() + 5 * 60_000);
    await h.bot.refreshAndEvaluate();
    expect(h.trading.reconcileExchangeState).toHaveBeenCalledTimes(1);
    await h.bot.refreshAndEvaluate();
    expect(h.trading.reconcileExchangeState).toHaveBeenCalledTimes(1);
  });

  it('stale episode: one WARN log and one SYSTEM_WARNING alert at start, one recovery alert when fresh bars return (reviews#57)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const stale = flatBars(nowSec, 107 * 3600);
    const h = createHarness({ tfBars: stale.tfBars, d1Bars: stale.d1Bars });

    await h.bot.refreshAndEvaluate();
    await h.bot.refreshAndEvaluate();
    await h.bot.refreshAndEvaluate();
    const warnings = alerts(h).filter((a) => a.event === 'SYSTEM_WARNING');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].title).toContain('ค้าง');
    const status = (await h.bot.getBotStatus()) as unknown as Record<string, any>;
    expect(status.logs.filter((l: { level: string; messageEn: string }) => l.level === 'WARN' && /stale/i.test(l.messageEn))).toHaveLength(1);

    const fresh = flatBars(nowSec, 120);
    h.setBars(fresh.tfBars, fresh.d1Bars);
    await h.bot.refreshAndEvaluate();
    await h.bot.refreshAndEvaluate();
    const all = alerts(h).filter((a) => a.event === 'SYSTEM_WARNING');
    expect(all).toHaveLength(2);
    expect(all[1].title).toContain('กลับมา');
  });

  it('stale bars while holding a position: STALE_DATA still says a position is open (reviews#85)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const { tfBars, d1Bars } = flatBars(Math.floor(Date.now() / 1000), 107 * 3600);
    const h = createHarness({ tfBars, d1Bars });
    await h.bot.refreshAndEvaluate();
    expect((await h.bot.getBotStatus()).plainStatusTh).not.toContain('ถือไม้');

    h.prisma.position.count.mockResolvedValue(1);
    const status = await h.bot.getBotStatus();
    expect(status.turtle.state).toBe('STALE_DATA');
    expect(status.turtle.openLivePositions).toBe(1);
    expect(status.plainStatusTh).toContain('ยังถือไม้อยู่ 1 ไม้');
  });

  it('circuit breaker takes precedence over STALE_DATA, and freshness still reports stale (reviews#85)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const { tfBars, d1Bars } = flatBars(Math.floor(Date.now() / 1000), 107 * 3600);
    const h = createHarness({ tfBars, d1Bars, account: { circuitBreakerTripped: true, circuitBreakerReason: 'DD' } });
    await h.bot.refreshAndEvaluate();
    const status = await h.bot.getBotStatus();
    expect(status.turtle.state).toBe('CIRCUIT_BREAKER');
    expect(status.freshness.stale).toBe(true);
  });

  it.each([
    [true, true],
    [false, false],
  ])('no bar evaluated 16 min after boot: stale only when the stream is enabled (%s) (reviews#85)', async (streamEnabled, stale) => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const h = createHarness({ streamEnabled });
    jest.setSystemTime(Date.now() + 16 * 60_000);
    const status = await h.bot.getBotStatus();
    expect(status.freshness.stale).toBe(stale);
    expect(status.turtle.state === 'STALE_DATA').toBe(stale);
  });

  it('a timeframe switch saved but not evaluated yet is not reported as stale data (reviews#85)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const { tfBars, d1Bars } = flatBars(Math.floor(Date.now() / 1000), 3 * 3600); // fresh for 4h, stale if read as 1h
    const h = createHarness({ tfBars, d1Bars });
    await h.bot.refreshAndEvaluate();
    h.account.strategyTimeframe = '1h';
    expect((await h.bot.getBotStatus()).freshness.stale).toBe(false);

    await h.bot.refreshAndEvaluate(); // the 1h evaluation itself is judged as 1h
    expect((await h.bot.getBotStatus()).freshness.stale).toBe(true);
  });

  it('an undelivered stale alert is sent again after 5 min until the channel accepts it, then not repeated (reviews#85)', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const { tfBars, d1Bars } = flatBars(Math.floor(Date.now() / 1000), 107 * 3600);
    const h = createHarness({ tfBars, d1Bars });
    h.trading.dispatchAlert.mockResolvedValueOnce({ ok: false, error: 'bridge down' });

    const counts: number[] = [];
    for (let min = 0; min < 12; min += 1) {
      await h.bot.refreshAndEvaluate();
      await flush();
      counts.push(h.trading.dispatchAlert.mock.calls.length);
      jest.setSystemTime(Date.now() + 60_000);
    }
    expect(counts).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2]);
    expect(pings(h, 'fail')).toBe(1);
  });

  it('publishes the evaluated bar times to the health freshness service (reviews#57)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = flatBars(nowSec, 120);
    const h = createHarness({ tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();

    expect(h.freshness.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        timeframe: '4h',
        tfClosedBarOpenSec: tfBars[tfBars.length - 1].time,
        d1ClosedBarOpenSec: d1Bars[d1Bars.length - 1].time,
        lastEvalAtMs: Date.now(),
      }),
    );
  });
});

describe('BotService dead-man ping only on real progress (reviews#59)', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('pings success once when a fresh closed bar advances the watermark, not again on the same bar (reviews#59)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = breakoutBars(nowSec);
    const h = createHarness({ tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();
    await h.bot.refreshAndEvaluate();

    expect(pings(h, 'success')).toBe(1);
    expect(pings(h, 'fail')).toBe(0);
  });

  it('never pings success on stale bars (boot sync of a days-old bar is not progress); one fail ping per stale episode (reviews#59)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = flatBars(nowSec, 107 * 3600);
    const h = createHarness({ tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();
    await h.bot.refreshAndEvaluate();
    await h.bot.refreshAndEvaluate();

    expect(pings(h, 'success')).toBe(0);
    expect(pings(h, 'fail')).toBe(1);
  });

  it('D1 bars recover on an already evaluated 4h bar: the fail ping is cleared by one success ping (reviews#85)', async () => {
    const h = createHarness();
    await closeBreakoutBarAfterAProcessedBar(h);
    await h.bot.refreshAndEvaluate();
    const nowSec = Math.floor(Date.now() / 1000);
    const fresh = breakoutBars(nowSec);
    h.deadman.ping.mockClear();

    h.setBars(fresh.tfBars, breakoutBars(nowSec, 120, 3 * D1).d1Bars);
    await h.bot.refreshAndEvaluate();
    h.setBars(fresh.tfBars, fresh.d1Bars);
    await h.bot.refreshAndEvaluate();
    await h.bot.refreshAndEvaluate();

    expect(h.deadman.ping.mock.calls).toEqual([['fail'], ['success']]);
  });

  it('boot sync of a fresh bar does not ping: a restart loop must not keep the dead-man green (reviews#85)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const { tfBars, d1Bars } = flatBars(Math.floor(Date.now() / 1000), 30 * 60);
    const h = createHarness({ tfBars, d1Bars });
    await h.bot.refreshAndEvaluate();
    expect(recorded(h)).toHaveLength(1); // the bar was synced
    expect(h.deadman.ping).not.toHaveBeenCalled();
  });

  it('a dead-man ping that never resolves does not block refreshAndEvaluate (reviews#59)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = breakoutBars(nowSec);
    const h = createHarness({ tfBars, d1Bars });
    h.deadman.ping.mockImplementation(() => new Promise<boolean>(() => undefined));

    let done = false;
    void h.bot.refreshAndEvaluate().then(() => {
      done = true;
    });
    for (let i = 0; i < 20 && !done; i++) await flush();

    expect(done).toBe(true);
    expect(pings(h, 'success')).toBe(1);
  });
});

describe('BotService decision ledger: one row per evaluated closed bar (reviews#64)', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('records ENTERED with the position id, venue-independent bar fields and D1 regime (reviews#64)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = breakoutBars(nowSec);
    const h = createHarness({ tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();
    await h.bot.refreshAndEvaluate();

    const rows = recorded(h);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        timeframe: '4h',
        barTimeSec: tfBars[tfBars.length - 1].time,
        macroRegime: 'BULL',
        macroGuardEnabled: true,
        signal: 'LONG',
        outcome: 'ENTERED',
        reason: 'ENTERED',
        positionId: 'pos-1',
        attempts: 1,
        closePrice: 91_200,
      }),
    );
  });

  it('records NO_SIGNAL / MACRO_BLOCK when the D1 regime blocks the breakout (reviews#64)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars } = breakoutBars(nowSec);
    const bearD1 = makeClosedBars(65, nowSec - 120, D1, (i) => 110_000 - i * 350);
    const h = createHarness({ tfBars, d1Bars: bearD1 });

    await h.bot.refreshAndEvaluate();

    expect(recorded(h)[0]).toEqual(expect.objectContaining({ outcome: 'NO_SIGNAL', reason: 'MACRO_BLOCK', macroRegime: 'BEAR' }));
  });

  it('Redis down (strict claim fails closed): retries, then records SKIPPED REDIS_DOWN with attempts, warns and alerts (reviews#64)', async () => {
    const h = createHarness({ redisReady: false });
    const { barTimeSec } = await closeBreakoutBarAfterAProcessedBar(h);

    await h.bot.refreshAndEvaluate();
    jest.setSystemTime(Date.now() + 60_000); // the 60 s loop retries
    await h.bot.refreshAndEvaluate();
    expect(recorded(h)).toHaveLength(0); // not final yet: retried within 15 min

    // past 15 min the last retry still fails, so the watermark advances and the decision becomes final
    jest.setSystemTime(Date.now() + 16 * 60_000);
    await h.bot.refreshAndEvaluate();

    const rows = recorded(h);
    expect(rows).toHaveLength(1);
    // 2 attempts within 15 min: the third call ran past 15 min and finalized without re-attempting entry (reviews#86)
    expect(rows[0]).toEqual(expect.objectContaining({ barTimeSec, signal: 'LONG', outcome: 'SKIPPED', reason: 'REDIS_DOWN', attempts: 2 }));
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
    const status = (await h.bot.getBotStatus()) as unknown as Record<string, any>;
    expect(status.logs.some((l: { level: string; messageEn: string }) => l.level === 'WARN' && /REDIS_DOWN/.test(l.messageEn))).toBe(true);
    expect(alerts(h).filter((a) => a.event === 'SYSTEM_WARNING' && a.description.includes('REDIS_DOWN'))).toHaveLength(1);
  });

  it('Redis ready but SET errors (OOM / MISCONF) under strict locks: retried, logged and alerted as REDIS_ERROR, no order sent (reviews#85)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const h = createHarness({
      redisSet: async () => {
        throw new Error('OOM command not allowed');
      },
    });
    await closeBreakoutBarAfterAProcessedBar(h);

    await h.bot.refreshAndEvaluate();
    expect(recorded(h)).toHaveLength(0); // not final: an error is not "someone else took the bar"
    jest.setSystemTime(Date.now() + 16 * 60_000);
    await h.bot.refreshAndEvaluate();

    expect(recorded(h)).toEqual([expect.objectContaining({ outcome: 'SKIPPED', reason: 'REDIS_ERROR', attempts: 1 })]);
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
    expect(alerts(h).filter((a) => a.event === 'SYSTEM_WARNING' && a.description.includes('REDIS_ERROR'))).toHaveLength(1);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('OOM command not allowed'))).toBe(true);
  });

  it('a SET that errored but was applied: the retry finds the bar claimed, sends nothing and still alerts (reviews#85)', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const set = jest.fn<Promise<'OK' | null>, [string]>().mockRejectedValueOnce(new Error('Command timed out')).mockResolvedValue(null);
    const h = createHarness({ redisSet: set });
    await closeBreakoutBarAfterAProcessedBar(h);

    await h.bot.refreshAndEvaluate();
    jest.setSystemTime(Date.now() + 60_000);
    await h.bot.refreshAndEvaluate();

    expect(recorded(h)).toEqual([expect.objectContaining({ outcome: 'SKIPPED', reason: 'REDIS_ERROR', attempts: 2 })]);
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
    expect(alerts(h).filter((a) => a.event === 'SYSTEM_WARNING' && a.description.includes('REDIS_ERROR'))).toHaveLength(1);
  });

  it('a transient SET error recovers: the next loop claims the bar and enters exactly once (reviews#85)', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const set = jest.fn<Promise<'OK' | null>, [string]>().mockRejectedValueOnce(new Error('LOADING')).mockResolvedValueOnce('OK').mockResolvedValue(null);
    const h = createHarness({ redisSet: set });
    await closeBreakoutBarAfterAProcessedBar(h);

    for (let i = 0; i < 4; i += 1) {
      await h.bot.refreshAndEvaluate();
      jest.setSystemTime(Date.now() + 60_000);
    }

    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(1);
    expect(recorded(h)).toEqual([expect.objectContaining({ outcome: 'ENTERED', attempts: 2 })]);
  });

  it('control: a bar already claimed by someone else is recorded as CLAIM_NOT_ACQUIRED, without an order or an alert (reviews#64)', async () => {
    const h = createHarness({ redisSet: async () => null });
    await closeBreakoutBarAfterAProcessedBar(h);

    await h.bot.refreshAndEvaluate();

    expect(recorded(h)).toEqual([expect.objectContaining({ outcome: 'SKIPPED', reason: 'CLAIM_NOT_ACQUIRED' })]);
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
    expect(alerts(h)).toHaveLength(0);
  });

  it('a 409 refusal is final for the bar: one attempt, ENTRY_ERROR with its message, one alert (reviews#85)', async () => {
    const h = createHarness();
    const { claimKey } = await closeBreakoutBarAfterAProcessedBar(h);
    h.trading.openBotPosition.mockRejectedValue(new ConflictException('venue filters UNVERIFIED'));

    for (let i = 0; i < 3; i += 1) {
      await h.bot.refreshAndEvaluate();
      jest.setSystemTime(Date.now() + 60_000);
    }

    expect(recorded(h)).toEqual([
      expect.objectContaining({ outcome: 'SKIPPED', reason: 'ENTRY_ERROR', detail: 'venue filters UNVERIFIED', attempts: 1 }),
    ]);
    expect(alerts(h).filter((a) => a.event === 'SYSTEM_WARNING' && a.description.includes('venue filters UNVERIFIED'))).toHaveLength(1);
    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(1);
    expect(h.keys.has(claimKey)).toBe(true); // the claim stays, so a restart cannot retry the bar either
  });

  it('control: a 503 releases the claim and the same bar is retried within its window (reviews#70)', async () => {
    const h = createHarness();
    await closeBreakoutBarAfterAProcessedBar(h);
    h.trading.openBotPosition.mockRejectedValueOnce(new ServiceUnavailableException('stale FX'));

    await h.bot.refreshAndEvaluate();
    expect(recorded(h)).toHaveLength(0);
    jest.setSystemTime(Date.now() + 60_000);
    await h.bot.refreshAndEvaluate();

    expect(recorded(h)).toEqual([expect.objectContaining({ outcome: 'ENTERED', attempts: 2 })]);
    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(2);
  });

  it('a 503 whose claim could not be released keeps its ENTRY_ERROR reason and alert (reviews#85)', async () => {
    const h = createHarness();
    await closeBreakoutBarAfterAProcessedBar(h);
    h.trading.openBotPosition.mockRejectedValue(new ServiceUnavailableException('stale FX'));
    h.redisClient.del.mockRejectedValue(new Error('ECONNRESET'));

    await h.bot.refreshAndEvaluate();
    jest.setSystemTime(Date.now() + 60_000);
    await h.bot.refreshAndEvaluate();

    expect(recorded(h)).toEqual([expect.objectContaining({ reason: 'ENTRY_ERROR', detail: 'stale FX', attempts: 2 })]);
    expect(alerts(h).filter((a) => a.description.includes('ENTRY_ERROR'))).toHaveLength(1);
    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(1);
  });

  it('a breakout while the bot already holds its one position is recorded as POSITION_GUARD without an alert (reviews#85)', async () => {
    const h = createHarness({ openResult: null });
    await closeBreakoutBarAfterAProcessedBar(h);
    h.ledger.classifyNullEntry.mockResolvedValue({ reason: 'POSITION_GUARD', detail: '1 open bot position(s)' });

    await h.bot.refreshAndEvaluate();

    expect(recorded(h)).toEqual([expect.objectContaining({ outcome: 'SKIPPED', reason: 'POSITION_GUARD' })]);
    expect(alerts(h)).toHaveLength(0);
  });

  it('a signal still being retried when the timeframe is switched is closed with its own alert and delay (reviews#85)', async () => {
    const h = createHarness({ redisReady: false });
    const { barTimeSec } = await closeBreakoutBarAfterAProcessedBar(h);
    await h.bot.refreshAndEvaluate();
    expect(recorded(h)).toHaveLength(0);

    jest.setSystemTime(Date.now() + 10 * 60_000);
    h.account.strategyTimeframe = '1h';
    const nowSec = Math.floor(Date.now() / 1000);
    h.setBars(makeClosedBars(30, nowSec - 120, 3600, () => 90_000), breakoutBars(nowSec).d1Bars);
    await h.bot.refreshAndEvaluate();

    expect(recorded(h)[0]).toEqual(
      expect.objectContaining({ timeframe: '4h', barTimeSec, reason: 'REDIS_DOWN', attempts: 1, decisionDelaySec: 120 }),
    );
    expect(alerts(h).filter((a) => a.description.includes('REDIS_DOWN') && a.description.includes('4 ชม.'))).toHaveLength(1);
  });

  it('openBotPosition returns null (IOC expired): records the classified reason and alerts the missed signal (reviews#64)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = breakoutBars(nowSec);
    const h = createHarness({ tfBars, d1Bars, openResult: null });

    await h.bot.refreshAndEvaluate();

    expect(h.ledger.classifyNullEntry).toHaveBeenCalledTimes(1);
    expect(recorded(h)[0]).toEqual(
      expect.objectContaining({ outcome: 'SKIPPED', reason: 'IOC_EXPIRED', detail: 'ENTRY_BUY eb-1 EXPIRED' }),
    );
    expect(alerts(h).some((a) => a.event === 'SYSTEM_WARNING' && a.description.includes('IOC_EXPIRED'))).toBe(true);
  });

  it('circuit breaker / kill switch block is recorded with its reason and is not alerted as a missed signal (reviews#64)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = breakoutBars(nowSec);
    const h = createHarness({
      tfBars,
      d1Bars,
      account: { botEnabled: false, circuitBreakerTripped: true, circuitBreakerReason: 'Emergency Kill Switch' },
    });

    await h.bot.refreshAndEvaluate();

    expect(recorded(h)[0]).toEqual(
      expect.objectContaining({ outcome: 'SKIPPED', reason: 'CIRCUIT_BREAKER', detail: 'Emergency Kill Switch', signal: 'LONG' }),
    );
    expect(alerts(h).filter((a) => a.event === 'SYSTEM_WARNING')).toHaveLength(0);
  });

  it('stale data: records one STALE_DATA placeholder for the closed bar that should exist (reviews#64)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = flatBars(nowSec, 107 * 3600);
    const h = createHarness({ tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();
    await h.bot.refreshAndEvaluate();

    const stale = recorded(h).filter((r) => r.reason === 'STALE_DATA');
    expect(stale).toHaveLength(1);
    expect(stale[0]).toEqual(
      expect.objectContaining({ outcome: 'SKIPPED', barTimeSec: Math.floor(nowSec / H4) * H4 - H4, signal: null }),
    );
  });

  it('D1 bars stale while H4 is fresh: entry path unchanged, but the row, status and alert show D1_BAR_STALE and no success ping (reviews#57/#64)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = breakoutBars(nowSec, 120, 3 * D1);
    const h = createHarness({ tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();

    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(1); // strategy frozen: no new entry gate
    const row = recorded(h).filter((r) => r.barTimeSec === tfBars[tfBars.length - 1].time)[0];
    expect(row).toEqual(expect.objectContaining({ outcome: 'ENTERED', signal: 'LONG' }));
    expect(String(row.detail)).toContain('D1_BAR_STALE');
    const status = (await h.bot.getBotStatus()) as unknown as Record<string, any>;
    expect(status.freshness.reasons).toContain('D1_BAR_STALE');
    expect(alerts(h).filter((a) => a.event === 'SYSTEM_WARNING' && a.title.includes('ค้าง'))).toHaveLength(1);
    expect(pings(h, 'success')).toBe(0);
  });

  it('a failing ledger write never blocks the entry or the watermark (reviews#64)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = breakoutBars(nowSec);
    const h = createHarness({ tfBars, d1Bars });
    h.ledger.record.mockRejectedValue(new Error('db down'));

    await h.bot.refreshAndEvaluate();
    await h.bot.refreshAndEvaluate();

    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(1);
    expect(h.ledger.record).toHaveBeenCalledTimes(1);
  });
});

describe('running-bot 15-min no-chase guard (reviews#86)', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('after a data outage, skips a breakout bar already >15 min old without entering while ratcheting trailing stops (reviews#86)', async () => {
    useClock(SUMMARY_TIME_MS - 10 * 3600_000);
    const first = flatBars(Math.floor(Date.now() / 1000), 120);
    const h = createHarness({ tfBars: first.tfBars, d1Bars: first.d1Bars });
    await h.bot.refreshAndEvaluate(); // seeds lastProcessedBarTime
    h.ledger.record.mockClear();
    h.trading.dispatchAlert.mockClear();
    h.trading.ratchetTrailingStops.mockClear();

    // 7h later, a closed breakout bar aged 3h (10,800s > 900s) arrives
    jest.setSystemTime(Date.now() + 7 * 3600_000);
    const late = breakoutBars(Math.floor(Date.now() / 1000), 3 * 3600);
    h.setBars(late.tfBars, late.d1Bars);
    await h.bot.refreshAndEvaluate();
    await h.bot.refreshAndEvaluate(); // second tick must not re-record or re-alert

    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
    expect(h.trading.ratchetTrailingStops).toHaveBeenCalled();
    expect(recorded(h)).toEqual([
      expect.objectContaining({
        timeframe: '4h',
        barTimeSec: late.tfBars[late.tfBars.length - 1].time,
        signal: 'LONG',
        outcome: 'SKIPPED',
        reason: 'STALE_BAR_NO_CHASE',
        attempts: 1,
      }),
    ]);
    expect(alerts(h).filter((a) => a.event === 'SYSTEM_WARNING' && a.description.includes('STALE_BAR_NO_CHASE'))).toHaveLength(1);
  });

  it('paired control: a running bot still enters on a fresh breakout bar <= 15 min old (reviews#86)', async () => {
    const h = createHarness();
    const { barTimeSec } = await closeBreakoutBarAfterAProcessedBar(h);

    await h.bot.refreshAndEvaluate();

    expect(h.trading.openBotPosition).toHaveBeenCalledTimes(1);
    expect(recorded(h)).toEqual([
      expect.objectContaining({ timeframe: '4h', barTimeSec, outcome: 'ENTERED', reason: 'ENTERED', attempts: 1 }),
    ]);
  });

  it('running-bot retry timeout: does not chase past 15 min even when Redis recovers at min 19, preserving REDIS_DOWN (reviews#86)', async () => {
    let redisUp = false;
    const h = createHarness({
      redisReady: false,
      redisSet: async () => (redisUp ? 'OK' : null),
    });
    const { barTimeSec } = await closeBreakoutBarAfterAProcessedBar(h);

    await h.bot.refreshAndEvaluate(); // age 2m -> retryable REDIS_DOWN
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
    expect(recorded(h)).toHaveLength(0);

    // 17 min later (age 19m > 15m), Redis recovers: must finalize REDIS_DOWN without calling openBotPosition
    jest.setSystemTime(Date.now() + 17 * 60_000);
    redisUp = true;
    h.redisClient.status = 'ready';
    await h.bot.refreshAndEvaluate();

    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
    expect(recorded(h)).toEqual([
      expect.objectContaining({ barTimeSec, signal: 'LONG', outcome: 'SKIPPED', reason: 'REDIS_DOWN', attempts: 1 }),
    ]);
    expect(alerts(h).filter((a) => a.event === 'SYSTEM_WARNING' && a.description.includes('REDIS_DOWN'))).toHaveLength(1);
  });
});

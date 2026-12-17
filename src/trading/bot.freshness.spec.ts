import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CandleBar } from '../market/indicators';
import { BtcTick, MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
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
    acquireOnceResult?: boolean;
    redisReady?: boolean;
    openResult?: unknown;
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

  const config = { get: jest.fn((_k: string, def?: string) => (def === 'true' ? 'false' : def)) } as unknown as ConfigService;
  const prisma = { position: { count: jest.fn().mockResolvedValue(0) } } as unknown as PrismaService;
  const redis = {
    acquireOnceKey: jest.fn(async (key: string) => {
      if (opts.acquireOnceResult !== undefined) return opts.acquireOnceResult;
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    }),
    releaseKey: jest.fn(async (key: string) => {
      keys.delete(key);
    }),
    hasKey: jest.fn(async (key: string) => keys.has(key)),
    isReady: jest.fn(() => opts.redisReady ?? true),
  } as unknown as RedisService;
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
  return { bot, account, redis, market, trading, freshness, ledger, deadman, setBars };
}

const flush = () => new Promise<void>((r) => setImmediate(r));
const pings = (h: ReturnType<typeof createHarness>, kind: string) =>
  h.deadman.ping.mock.calls.filter((c: unknown[]) => c[0] === kind).length;
const alerts = (h: ReturnType<typeof createHarness>) =>
  h.trading.dispatchAlert.mock.calls.map((c: unknown[]) => c[1] as { event: string; title: string; description: string });
const recorded = (h: ReturnType<typeof createHarness>) =>
  h.ledger.record.mock.calls.map((c: unknown[]) => c[0] as Record<string, unknown>);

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

  it('daily summary with fresh bars carries mode, bot state, D1 regime and last bar time (reviews#57)', async () => {
    useClock(SUMMARY_TIME_MS);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = flatBars(nowSec, 120);
    const h = createHarness({ tfBars, d1Bars });

    await h.bot.refreshAndEvaluate();

    const status = h.trading.sendDailySummary.mock.calls[0][1] as { stale: boolean; fields: Array<{ name: string; value: string }> };
    expect(status.stale).toBe(false);
    const text = status.fields.map((f) => `${f.name}: ${f.value}`).join('\n');
    expect(text).toContain('BINANCE_TESTNET');
    expect(text).toContain('BULL');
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
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = breakoutBars(nowSec);
    const h = createHarness({ tfBars, d1Bars, acquireOnceResult: false, redisReady: false });

    await h.bot.refreshAndEvaluate();
    expect(recorded(h)).toHaveLength(0); // not final yet: retried within 15 min
    jest.setSystemTime(Date.now() + 60_000); // the 60 s loop retries
    await h.bot.refreshAndEvaluate();
    expect(recorded(h)).toHaveLength(0);

    // past the 15 min no-chase window the watermark advances and the decision becomes final
    jest.setSystemTime(Date.now() + 16 * 60_000);
    await h.bot.refreshAndEvaluate();

    const rows = recorded(h);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({ signal: 'LONG', outcome: 'SKIPPED', reason: 'REDIS_DOWN', attempts: 2 }));
    expect(h.trading.openBotPosition).not.toHaveBeenCalled();
    const status = (await h.bot.getBotStatus()) as unknown as Record<string, any>;
    expect(status.logs.some((l: { level: string; messageEn: string }) => l.level === 'WARN' && /REDIS_DOWN/.test(l.messageEn))).toBe(true);
    expect(alerts(h).some((a) => a.event === 'SYSTEM_WARNING' && a.description.includes('REDIS_DOWN'))).toBe(true);
  });

  it('Redis ready but the claim fails (SET error under strict locks): records SKIPPED CLAIM_NOT_ACQUIRED instead of a silent skip (reviews#64)', async () => {
    useClock(SUMMARY_TIME_MS - 3 * 3600_000);
    const nowSec = Math.floor(Date.now() / 1000);
    const { tfBars, d1Bars } = breakoutBars(nowSec);
    const h = createHarness({ tfBars, d1Bars, acquireOnceResult: false, redisReady: true });

    await h.bot.refreshAndEvaluate();

    expect(recorded(h)[0]).toEqual(expect.objectContaining({ outcome: 'SKIPPED', reason: 'CLAIM_NOT_ACQUIRED' }));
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

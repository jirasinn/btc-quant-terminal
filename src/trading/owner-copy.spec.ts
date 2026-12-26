import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { ExecutionAdapterService } from './execution.adapter';
import {
  buildBotStatusCopy,
  BotStatusCopyInput,
  closeReasonTh,
  computeExpectancyCi,
  getVenueLabel,
  getVenueLabelFor,
  openCardTitleTh,
  stampVenueTitle,
  t95,
  TRAIL_LOCKED_DESCRIPTION_TH,
} from './owner-copy.util';
import { TradingService } from './trading.service';
import { buildLineBridgeBody, buildLineFlexPushBody, buildWebhookBody } from './webhook.util';

const D = (v: string | number) => new Prisma.Decimal(v);

function makeAccount(overrides: Record<string, unknown> = {}) {
  return {
    id: 'personal',
    vaultBalanceThb: D('1000'),
    botBalanceThb: D('3912.34'),
    initialVaultThb: D('1000'),
    initialBotThb: D('4000'),
    botHighWaterMarkThb: D('4000'),
    botPeakEquityThb: D('4000'),
    skimTriggerPct: D('5'),
    skimMode: 'HYBRID_50_50',
    riskPerTradePct: D('1'),
    maxDrawdownPct: D('15'),
    costModel: 'BINANCE_SPOT',
    botEnabled: true,
    turtleEnabled: true,
    macroGuardEnabled: true,
    strategyTimeframe: '4h',
    circuitBreakerTripped: false,
    circuitBreakerReason: null,
    notifyChannel: 'LINE_BRIDGE',
    notifyWebhookUrl: null,
    lineUserId: 'U_TEST',
    lineChannelToken: null,
    notifyApiKey: null,
    notifyOnOpen: true,
    notifyOnTrailLock: true,
    notifyOnClose: true,
    notifyOnCircuitBreaker: true,
    notifyDailySummary: true,
    createdAt: new Date('2026-12-04T00:00:00Z'),
    ...overrides,
  };
}

function makeMarket(): MarketService {
  return {
    getLatest: jest.fn(() => ({
      price: '90000.00',
      bestBid: '89999.00',
      bestAsk: '90001.00',
      usdThb: '34.00',
      hasBook: true,
      updatedAt: new Date().toISOString(),
    })),
    getUsdThb: jest.fn(() => '34.00'),
  } as unknown as MarketService;
}

function makeExec(mode: 'PAPER' | 'BINANCE_TESTNET' | 'BINANCE_LIVE', extra: Record<string, unknown> = {}) {
  return {
    getMode: jest.fn(() => mode),
    isExchangeMode: jest.fn(() => mode !== 'PAPER'),
    getStatus: jest.fn(() => ({ mode, lastReconciliation: null })),
    ...extra,
  } as unknown as ExecutionAdapterService;
}

/**
 * Minimal Prisma `where` matcher for the filters TradingService relies on here (equality, `in`, `not`),
 * so a dropped filter (venue / isSimulated / role / status) changes the result instead of passing silently.
 */
function matchWhere(row: Record<string, unknown>, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    const v = row[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as { in?: unknown[]; not?: unknown };
      if (c.in) return c.in.includes(v);
      if ('not' in c) return v !== c.not;
      throw new Error(`matchWhere: unsupported filter on ${key}`);
    }
    return v === cond;
  });
}

function fakeTable<T extends Record<string, unknown>>(rows: T[]) {
  const pick = (args?: { where?: Record<string, unknown> }) => rows.filter((r) => matchWhere(r, args?.where));
  return {
    findMany: jest.fn(async (args?: { where?: Record<string, unknown> }) => pick(args)),
    count: jest.fn(async (args?: { where?: Record<string, unknown> }) => pick(args).length),
  };
}

function makeLivePos(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    accountId: 'personal',
    symbol: 'BTCUSDT',
    venue: 'BINANCE_TESTNET',
    rule: 'TURTLE_H4',
    isSimulated: false,
    side: 'LONG',
    status: 'OPEN',
    entryPrice: D('88000'),
    quantity: D('0.0007'),
    marginUsedThb: D('2094.4'),
    initialRiskUsd: D('1.15'),
    initialRiskThb: D('39.12'),
    fxRateAtEntry: D('34'),
    stopLoss: D('86000'),
    trailLocked: false,
    openedAt: new Date(),
    ...overrides,
  };
}

describe('owner-copy.util: venue labels (#54)', () => {
  it('maps each execution mode to one label and tag; unknown is never "Paper"', () => {
    expect(getVenueLabel('PAPER')).toMatchObject({ labelTh: 'Paper (จำลอง)', tag: '[PAPER]', isRealMoney: false });
    expect(getVenueLabel('BINANCE_TESTNET')).toMatchObject({
      labelTh: 'Testnet (เงินทดสอบ)',
      tag: '[TESTNET]',
      isRealMoney: false,
    });
    expect(getVenueLabel('BINANCE_LIVE')).toMatchObject({
      labelTh: '💰 เงินจริง (LIVE)',
      tag: '[💰 เงินจริง]',
      isRealMoney: true,
    });
    expect(getVenueLabel(undefined).mode).toBe('UNKNOWN');
    expect(getVenueLabel('weird').labelTh).not.toContain('Paper');
  });

  it('stamps the venue tag on a title exactly once', () => {
    const live = getVenueLabel('BINANCE_LIVE');
    expect(stampVenueTitle('เปิดไม้ซื้อ BTC', live)).toBe('[💰 เงินจริง] เปิดไม้ซื้อ BTC');
    expect(stampVenueTitle('[💰 เงินจริง] เปิดไม้ซื้อ BTC', live)).toBe('[💰 เงินจริง] เปิดไม้ซื้อ BTC');
  });

  it('translates close reasons to plain Thai (#78)', () => {
    expect(closeReasonTh('TRAILING_EXIT')).toBe('ออกตามจุดเลื่อนกำไร');
    expect(closeReasonTh('STOP_LOSS')).toBe('ชนจุดตัดขาดทุน');
    expect(closeReasonTh('MANUAL')).toBe('ปิดด้วยมือ');
    expect(closeReasonTh('CIRCUIT_BREAKER')).toBe('ปิดฉุกเฉิน');
  });

  it('TRAIL_LOCKED copy makes no guarantee (#56)', () => {
    expect(TRAIL_LOCKED_DESCRIPTION_TH).not.toMatch(/แน่นอน|ไม่มีทางขาดทุน/);
    expect(TRAIL_LOCKED_DESCRIPTION_TH).toContain('ค่าธรรมเนียม');
  });
});

describe('owner-copy.util: bot status copy (#38)', () => {
  const base: BotStatusCopyInput = {
    circuitBreakerTripped: false,
    botEnabled: true,
    turtleEnabled: true,
    openLiveCount: 0,
    maxConcurrent: 1,
    costModel: 'BINANCE_SPOT',
    macroGuardEnabled: true,
    regime: 'BEAR',
    ema50: 61338.12,
    curPrice: 47601,
    hi20: 49000,
    lo20: 45649.23,
    tfTh: '4 ชม.',
    nextBkkTime: '15:00',
    skippedStaleSignal: false,
    staleSignal: null,
  };

  it('Spot + BEAR + macro guard is IDLE_SPOT_BEAR with the EMA50 level and distance', () => {
    const c = buildBotStatusCopy(base);
    expect(c.state).toBe('IDLE_SPOT_BEAR');
    expect(c.plainStatusTh).toContain('$61,338.12');
    expect(c.plainStatusTh).toContain('+28.9%');
    expect(c.plainStatusTh).not.toMatch(/SHORT|เน้นขาย|45,649/);
    expect(c.canShort).toBe(false);
  });

  it('Perp + BEAR still waits for the lo20 SHORT break', () => {
    const c = buildBotStatusCopy({ ...base, costModel: 'BINANCE_PERP' });
    expect(c.state).toBe('WATCHING');
    expect(c.plainStatusTh).toContain('เน้นขาย SHORT');
    expect(c.plainStatusTh).toContain('$45,649.23');
    expect(c.idleReasonTh).toBeNull();
  });

  it('Perp with macro guard off describes both directions instead of the regime', () => {
    const c = buildBotStatusCopy({ ...base, costModel: 'BINANCE_PERP', macroGuardEnabled: false });
    expect(c.plainStatusTh).toContain('$49,000');
    expect(c.plainStatusTh).toContain('$45,649.23');
    expect(c.plainStatusTh).not.toContain('เน้นขาย');
  });

  it('an open position wins over idle (a Spot LONG entered in BULL can outlive the flip)', () => {
    expect(buildBotStatusCopy({ ...base, openLiveCount: 1 }).state).toBe('IN_POSITION');
    expect(buildBotStatusCopy({ ...base, botEnabled: false }).state).toBe('PAUSED');
    expect(buildBotStatusCopy({ ...base, circuitBreakerTripped: true }).state).toBe('CIRCUIT_BREAKER');
  });

  it('CB copy is neutral and takes the cause only from circuitBreakerReason (Kill Switch is not "losses")', () => {
    const kill = buildBotStatusCopy({
      ...base,
      circuitBreakerTripped: true,
      circuitBreakerReason: 'Emergency Kill Switch จากหน้า Dashboard',
    });
    expect(kill.plainStatusTh).toContain('บอทหยุด (Circuit Breaker)');
    expect(kill.plainStatusTh).toContain('สาเหตุ: Emergency Kill Switch จากหน้า Dashboard');
    expect(kill.plainStatusTh).not.toMatch(/ขาดทุน/);
    const noReason = buildBotStatusCopy({ ...base, circuitBreakerTripped: true, circuitBreakerReason: null });
    expect(noReason.plainStatusTh).not.toMatch(/ขาดทุน|สาเหตุ/);
  });

  it('macro guard on + no D1 data is WAITING_D1_DATA (entries are blocked), on Spot and Futures alike', () => {
    const noD1 = { ...base, regime: 'INSUFFICIENT_DATA' as const, ema50: null };
    const spot = buildBotStatusCopy(noD1);
    expect(spot.state).toBe('WAITING_D1_DATA');
    expect(spot.plainStatusTh).toContain('รอข้อมูลกราฟรายวัน');
    expect(spot.idleNoteTh).toContain('ไม่เข้าไม้');
    expect(buildBotStatusCopy({ ...noD1, costModel: 'BINANCE_PERP' }).state).toBe('WAITING_D1_DATA');
    // Macro guard off: the D1 regime is not used, so the bot really is watching.
    expect(buildBotStatusCopy({ ...noD1, macroGuardEnabled: false }).state).toBe('WATCHING');
    // An open position still wins (it is managed regardless of D1 data).
    expect(buildBotStatusCopy({ ...noD1, openLiveCount: 1 }).state).toBe('IN_POSITION');
  });
});

describe('owner-copy.util: alert titles and multi-venue labels', () => {
  it('open card title keeps who opened it (MANUAL vs bot)', () => {
    expect(openCardTitleTh('LONG', 'TURTLE_H4')).toBe('เปิดไม้ซื้อ BTC · บอท Turtle');
    expect(openCardTitleTh('LONG', 'MANUAL', '[SIM ฝึกซ้อม] ')).toBe('[SIM ฝึกซ้อม] เปิดไม้ซื้อ BTC · เปิดเอง (MANUAL)');
  });

  it('a cross-venue alert names every venue it is about; a single venue keeps its own label', () => {
    expect(getVenueLabelFor('BINANCE_TESTNET')).toBe(getVenueLabel('BINANCE_TESTNET'));
    expect(getVenueLabelFor(['PAPER', 'PAPER'])).toBe(getVenueLabel('PAPER'));
    const multi = getVenueLabelFor(['PAPER', 'BINANCE_LIVE']);
    expect(multi.tag).toBe('[PAPER + 💰 เงินจริง]');
    expect(multi.labelTh).toBe('Paper (จำลอง) + 💰 เงินจริง (LIVE)');
    expect(multi.isRealMoney).toBe(true);
  });
});

describe('owner-copy.util: expectancy confidence interval (#56)', () => {
  it('pins a small-N t-interval (df=4, t=2.776) that includes zero', () => {
    const ci = computeExpectancyCi([1, -1, 2, -1, 3]);
    // mean 0.8, sd sqrt(3.2), se 0.8 -> 0.8 ± 2.2208
    expect(ci).toMatchObject({ n: 5, meanR: 0.8, medianR: 1, ci95LowR: -1.421, ci95HighR: 3.021, includesZero: true });
  });

  it('uses a t quantile above 30 degrees of freedom, not z = 1.96', () => {
    const rs = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 2 : 0));
    // mean 1, sd sqrt(40/39), se 0.160128, t(39) = 2.0227 -> 1 ± 0.32389 (z would give 0.686 / 1.314)
    expect(computeExpectancyCi(rs)).toMatchObject({ n: 40, meanR: 1, ci95LowR: 0.676, ci95HighR: 1.324, includesZero: false });
  });

  it('t95 uses the table up to df = 30 and the expansion above (df 30 / 31 / 40 / 60 / 120)', () => {
    expect(t95(1)).toBe(12.706);
    expect(t95(30)).toBe(2.042);
    expect(t95(31)).toBeCloseTo(2.0395, 3);
    expect(t95(40)).toBeCloseTo(2.0211, 3);
    expect(t95(60)).toBeCloseTo(2.0003, 3);
    expect(t95(120)).toBeCloseTo(1.9799, 3);
  });

  it('df = 30 boundary: n = 31 uses the table value 2.042', () => {
    const rs = Array.from({ length: 31 }, (_, i) => (i < 16 ? 1 : -1));
    const mean = (16 - 15) / 31;
    const sd = Math.sqrt(rs.reduce((a, r) => a + (r - mean) ** 2, 0) / 30);
    const half = 2.042 * (sd / Math.sqrt(31));
    const ci = computeExpectancyCi(rs);
    expect(ci.ci95LowR).toBeCloseTo(mean - half, 3);
    expect(ci.ci95HighR).toBeCloseTo(mean + half, 3);
  });

  it('even-N median is the mean of the two middle values', () => {
    expect(computeExpectancyCi([4, -1, 2, 1]).medianR).toBe(1.5);
    expect(computeExpectancyCi([3, -1]).medianR).toBe(1);
  });

  it('includesZero is inclusive at the boundary and false when the whole interval is on one side', () => {
    expect(computeExpectancyCi([0, 0, 0])).toMatchObject({ ci95LowR: 0, ci95HighR: 0, includesZero: true });
    expect(computeExpectancyCi([1, 1, 1]).includesZero).toBe(false);
    expect(computeExpectancyCi([-1, -1, -1]).includesZero).toBe(false);
  });

  it('returns nulls when there is not enough data', () => {
    expect(computeExpectancyCi([]).meanR).toBeNull();
    expect(computeExpectancyCi([2]).ci95LowR).toBeNull();
  });
});

describe('webhook.util builders carry the venue label (#54/#78)', () => {
  const alert = {
    event: 'POSITION_OPENED' as const,
    title: '[TESTNET] เปิดไม้ซื้อ BTC',
    description: 'x',
    color: 'good' as const,
    venueLabelTh: 'Testnet (เงินทดสอบ)',
  };

  it('LINE flex header shows the event name and the venue', () => {
    const body = buildLineFlexPushBody('U1', alert) as any;
    expect(body.messages[0].contents.body.contents[0].text).toBe('BTC QUANT · POSITION_OPENED · Testnet (เงินทดสอบ)');
    const noVenue = buildLineFlexPushBody('U1', { ...alert, venueLabelTh: undefined }) as any;
    expect(noVenue.messages[0].contents.body.contents[0].text).toBe('BTC QUANT · POSITION_OPENED');
  });

  it('Discord footer shows the venue, not "Paper Forward-Test"', () => {
    const body = buildWebhookBody('https://discord.com/api/webhooks/1/abc', alert) as any;
    expect(body.embeds[0].footer.text).toBe('BTC Quant Terminal · Testnet (เงินทดสอบ)');
  });

  it('LINE bridge body keeps its key set (Go bridge contract) and carries the tag in the title', () => {
    const body = buildLineBridgeBody('U1', alert);
    expect(Object.keys(body).sort()).toEqual(['color', 'description', 'event', 'fields', 'title', 'toUserId']);
    expect(body.title).toBe('[TESTNET] เปิดไม้ซื้อ BTC');
  });
});

describe('TradingService owner-facing copy', () => {
  const prevEnv = { ...process.env };
  const prevFetch = global.fetch;

  afterEach(() => {
    process.env = { ...prevEnv };
    global.fetch = prevFetch;
    jest.restoreAllMocks();
  });

  it('dispatchAlert stamps the active venue on every LINE title, and the alert venue overrides it (SIM = PAPER)', async () => {
    process.env.LINE_BRIDGE_URL = 'http://127.0.0.1:8081/api/notify';
    process.env.NOTIFY_API_KEY = 'k';
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    global.fetch = fetchMock as unknown as typeof fetch;

    const svc = new TradingService({} as PrismaService, makeMarket(), new EventEmitter2(), makeExec('BINANCE_LIVE'));
    const acc = makeAccount() as any;

    await svc.dispatchAlert(acc, { event: 'POSITION_OPENED', title: 'เปิดไม้ซื้อ BTC', description: 'd', color: 'good' });
    await svc.dispatchAlert(acc, {
      event: 'POSITION_OPENED',
      venue: 'PAPER',
      title: '[SIM ฝึกซ้อม] เปิดไม้ซื้อ BTC',
      description: 'd',
      color: 'good',
    });

    const titles = fetchMock.mock.calls.map((c) => JSON.parse(c[1].body).title);
    expect(titles[0]).toBe('[💰 เงินจริง] เปิดไม้ซื้อ BTC');
    expect(titles[1]).toBe('[PAPER] [SIM ฝึกซ้อม] เปิดไม้ซื้อ BTC');
    svc.onModuleDestroy();
  });

  /** Closed rows across venues, one SIM, and one MANUAL: only the 3 TESTNET non-SIM TURTLE_H4 rows count toward N / 50. */
  const closedRows = () => [
    makeLivePos('t-1', { status: 'CLOSED' }),
    makeLivePos('t-2', { status: 'CLOSED' }),
    makeLivePos('t-3', { status: 'CLOSED' }),
    makeLivePos('m-1', { status: 'CLOSED', rule: 'MANUAL' }),
    makeLivePos('p-1', { status: 'CLOSED', venue: 'PAPER' }),
    makeLivePos('s-1', { status: 'CLOSED', isSimulated: true }),
  ];

  async function runDailySummary(opts: {
    account?: Record<string, unknown>;
    exec?: ExecutionAdapterService;
    botCtx?: Parameters<TradingService['sendDailySummary']>[1];
  }) {
    const positions = fakeTable(closedRows());
    const prisma = {
      paperAccount: { findUnique: jest.fn(async () => makeAccount(opts.account)) },
      position: positions,
    } as unknown as PrismaService;
    const svc = new TradingService(prisma, makeMarket(), new EventEmitter2(), opts.exec ?? makeExec('BINANCE_TESTNET'));
    const spy = jest.spyOn(svc, 'dispatchAlert').mockResolvedValue({ ok: true });
    await svc.sendDailySummary(true, opts.botCtx);
    svc.onModuleDestroy();
    const alert = spy.mock.calls[0][1];
    return { alert, byName: Object.fromEntries((alert.fields ?? []).map((f) => [f.name, f.value])) };
  }

  it('daily summary carries bot state, D1 regime, venue-ready title and comma money (#78)', async () => {
    const { alert, byName } = await runDailySummary({
      account: { circuitBreakerTripped: true, circuitBreakerReason: 'Drawdown 15%' },
      botCtx: {
        state: 'CIRCUIT_BREAKER',
        plainStatusTh: 'บอทหยุด (Circuit Breaker) — สาเหตุ: Drawdown 15%',
        d1RegimeLineTh: 'ขาลง (ปิดรายวัน $47,601 ต่ำกว่า EMA50 $61,338)',
      },
    });
    expect(alert.description.split('\n')[0]).toBe('🚨 บอทหยุด (Circuit Breaker)');
    expect(alert.description.match(/Drawdown 15%/g)).toHaveLength(1);
    expect(alert.color).toBe('bad');
    expect(byName['เทรนด์ใหญ่ (D1)']).toContain('ขาลง');
    // reviews#72: on an exchange venue the vault is labelled as a ledger bucket, not a separate safe.
    expect(byName['เงินรวม']).toBe('฿4,912 (ตู้เซฟในสมุดบัญชี ฿1,000 · บอท ฿3,912)');
    expect(byName['Drawdown']).toContain('เพดาน 15.0%');
    expect(byName['ตรวจยอด Binance']).toContain('ยังไม่ได้ตรวจ');
  });

  it('reviews#72: daily summary vault label follows the mode (ledger bucket on Binance modes, plain in PAPER)', async () => {
    const live = await runDailySummary({ exec: makeExec('BINANCE_LIVE') });
    expect(live.byName['เงินรวม']).toBe('฿4,912 (ตู้เซฟในสมุดบัญชี ฿1,000 · บอท ฿3,912)');
    const paper = await runDailySummary({ exec: makeExec('PAPER') });
    expect(paper.byName['เงินรวม']).toBe('฿4,912 (ตู้เซฟ ฿1,000 · บอท ฿3,912)');
  });

  it('forward-test count is closed, non-SIM, TURTLE_H4 trades of the ACTIVE venue only (excludes MANUAL)', async () => {
    expect((await runDailySummary({})).byName['ไม้ปิดสะสม (โหมดนี้)']).toBe('3 / 50 ไม้');
    expect((await runDailySummary({ exec: makeExec('PAPER') })).byName['ไม้ปิดสะสม (โหมดนี้)']).toBe('1 / 50 ไม้');
  });

  it('daily summary without botCtx falls back to the account flags (CB reason in the headline, no D1 line)', async () => {
    const cb = await runDailySummary({
      account: { circuitBreakerTripped: true, circuitBreakerReason: 'Emergency Kill Switch จากหน้า Dashboard' },
    });
    expect(cb.alert.description).toBe('🚨 บอทหยุด (Circuit Breaker): Emergency Kill Switch จากหน้า Dashboard');
    expect(cb.alert.color).toBe('bad');
    expect(cb.byName['เทรนด์ใหญ่ (D1)']).toBeUndefined();
    expect((await runDailySummary({ account: { botEnabled: false } })).alert.description).toBe('⏸ บอทพักอยู่ (ไม่เปิดไม้ใหม่)');
    expect((await runDailySummary({ account: { turtleEnabled: false } })).alert.description).toBe('⏸ บอทพักอยู่ (ไม่เปิดไม้ใหม่)');
    const ok = await runDailySummary({});
    expect(ok.alert.description).toBe('▶️ เปิดทำงาน · เฝ้าตลาด');
    expect(ok.alert.color).toBe('blue');
  });

  it('daily summary shows the last reconcile result: ok, mismatch with reason, mismatch with drift only, Paper', async () => {
    const withRec = (rec: Record<string, unknown>) =>
      makeExec('BINANCE_TESTNET', { getStatus: jest.fn(() => ({ mode: 'BINANCE_TESTNET', lastReconciliation: rec })) });
    const ok = await runDailySummary({ exec: withRec({ ok: true, checkedAt: '2026-12-04T07:05:00Z', driftBtc: '0' }) });
    expect(ok.byName['ตรวจยอด Binance']).toBe('✅ BTC ตรงกัน (14:05 น.)');
    const bad = await runDailySummary({ exec: withRec({ ok: false, reasonTh: 'BTC บน Binance น้อยกว่าบัญชี', driftBtc: '-0.001' }) });
    expect(bad.byName['ตรวจยอด Binance']).toBe('⚠️ ไม่ตรง: BTC บน Binance น้อยกว่าบัญชี');
    const drift = await runDailySummary({ exec: withRec({ ok: false, driftBtc: '-0.001' }) });
    expect(drift.byName['ตรวจยอด Binance']).toBe('⚠️ ไม่ตรง: ต่าง -0.001 BTC');
    const paper = await runDailySummary({ exec: makeExec('PAPER') });
    expect(paper.byName['ตรวจยอด Binance']).toBe('ไม่ต้องตรวจ (โหมด Paper)');
  });

  it('kill switch reports cancel failures (ok=false + count) and its LINE card is Thai and says SL is kept (#55)', async () => {
    const prisma = {
      paperAccount: { update: jest.fn(async () => makeAccount({ circuitBreakerTripped: true })) },
    } as unknown as PrismaService;
    const cancel = jest.fn(async (_symbol: string, cid: string) => {
      if (cid === 'eb_entry_B') throw new Error('HTTP 503');
      return { canceled: true };
    });
    const exec = makeExec('BINANCE_TESTNET', {
      getOpenOrders: jest.fn(async () => [
        { clientOrderId: 'sl_pos_S', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_LOSS_LIMIT' },
        { clientOrderId: 'eb_entry_B', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT' },
        { clientOrderId: 'web_sell_X', symbol: 'BTCUSDT', side: 'SELL', type: 'LIMIT' },
      ]),
      cancelOrderByClientId: cancel,
    });
    const svc = new TradingService(prisma, makeMarket(), new EventEmitter2(), exec);
    const spy = jest.spyOn(svc, 'dispatchAlert').mockResolvedValue({ ok: true });

    const res = await svc.emergencyKillSwitch({ reason: 'test', flatten: false });
    expect(res.ok).toBe(false);
    expect(res.cancelErrorCount).toBe(1);
    expect(res.openOrdersError).toBeNull();
    // Every non-SL order is cancelled, including a plain SELL: the copy must not say "buy orders only".
    expect(cancel.mock.calls.map((c) => c[1])).toEqual(['eb_entry_B', 'web_sell_X']);
    expect(res.canceledOrders).toBe(1);

    const alert = spy.mock.calls[0][1];
    expect(alert.title).toContain('ไม่ครบ');
    const byName = Object.fromEntries((alert.fields ?? []).map((f) => [f.name, f.value]));
    expect(byName['ยกเลิกคำสั่งค้าง (ยกเว้น Stop-Loss)']).toBe('1 รายการ');
    expect(byName['Stop-Loss ของไม้ที่ถือ']).toContain('ไม่ถูกยกเลิก');
    expect(byName['ยกเลิกไม่สำเร็จ']).toContain('eb_entry_B');
    svc.onModuleDestroy();
  });

  it('kill switch: a failed open-orders fetch is its own error, not "1 cancel failure"', async () => {
    const prisma = {
      paperAccount: { update: jest.fn(async () => makeAccount({ circuitBreakerTripped: true })) },
    } as unknown as PrismaService;
    const exec = makeExec('BINANCE_TESTNET', {
      getOpenOrders: jest.fn(async () => {
        throw new Error('HTTP 503');
      }),
      cancelOrderByClientId: jest.fn(),
    });
    const svc = new TradingService(prisma, makeMarket(), new EventEmitter2(), exec);
    const spy = jest.spyOn(svc, 'dispatchAlert').mockResolvedValue({ ok: true });

    const res = await svc.emergencyKillSwitch({ reason: 'test', flatten: false });
    expect(res).toMatchObject({ ok: false, cancelErrorCount: 0, openOrdersError: 'HTTP 503', canceledOrders: 0 });
    const alert = spy.mock.calls[0][1];
    expect(alert.title).toContain('ไม่ครบ');
    const byName = Object.fromEntries((alert.fields ?? []).map((f) => [f.name, f.value]));
    expect(byName['ดึงรายการคำสั่งค้างไม่ได้']).toContain('HTTP 503');
    expect(byName['ยกเลิกไม่สำเร็จ']).toBeUndefined();
    svc.onModuleDestroy();
  });

  it('a cross-venue boot lock tags its alert with the venues of the locked positions, not the active mode', async () => {
    const positions = fakeTable([
      makeLivePos('pp-1', { venue: 'PAPER' }),
      makeLivePos('lv-1', { venue: 'BINANCE_LIVE', status: 'CLOSING' }),
      makeLivePos('tn-1', { venue: 'BINANCE_TESTNET' }),
    ]);
    const prisma = {
      paperAccount: {
        findUnique: jest.fn(async () => makeAccount()),
        update: jest.fn(async () => makeAccount({ circuitBreakerTripped: true })),
      },
      position: positions,
    } as unknown as PrismaService;
    const svc = new TradingService(prisma, makeMarket(), new EventEmitter2(), makeExec('BINANCE_TESTNET'));
    const spy = jest.spyOn(svc, 'dispatchAlert').mockResolvedValue({ ok: true });
    await svc.onModuleInit();
    await new Promise((r) => setImmediate(r));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1].venue).toEqual(['PAPER', 'BINANCE_LIVE']);
    svc.onModuleDestroy();
  });

  /** exchange_orders rows: only a NEW / PARTIALLY_FILLED SL-role row counts as "SL on Binance". */
  const orderRows = () => [
    { positionId: 'pos-ok', role: 'TRAILING_SL', status: 'NEW' },
    { positionId: 'pos-part', role: 'RESTORE_SL', status: 'PARTIALLY_FILLED' },
    { positionId: 'pos-miss', role: 'INITIAL_SL', status: 'FILLED' },
    { positionId: 'pos-miss', role: 'INITIAL_SL', status: 'CANCELED' },
    { positionId: 'pos-miss', role: 'ENTRY_BUY', status: 'NEW' },
  ];

  async function accountStateIn(mode: 'PAPER' | 'BINANCE_TESTNET' | 'BINANCE_LIVE', positions: Record<string, unknown>[]) {
    const orders = fakeTable(orderRows());
    const prisma = {
      paperAccount: { findUnique: jest.fn(async () => makeAccount()) },
      position: fakeTable(positions),
      exchangeOrder: orders,
    } as unknown as PrismaService;
    const svc = new TradingService(prisma, makeMarket(), new EventEmitter2(), makeExec(mode));
    const state = await svc.getAccountState();
    svc.onModuleDestroy();
    return { state, orders, byId: Object.fromEntries(state.openPositions.map((p) => [p.id, p])) };
  }

  it('account state exposes the venue label and per-position SL status from exchange_orders (#54/#78)', async () => {
    const { state, orders, byId } = await accountStateIn('BINANCE_TESTNET', [
      makeLivePos('pos-ok'),
      makeLivePos('pos-part'),
      makeLivePos('pos-miss', { status: 'CLOSING' }),
      makeLivePos('pos-sim', { venue: 'PAPER', isSimulated: true }),
    ]);
    expect(state.account.venueMode).toBe('BINANCE_TESTNET');
    expect(state.account.venueLabelTh).toBe('Testnet (เงินทดสอบ)');
    const orderWhere = orders.findMany.mock.calls[0][0]?.where as { positionId: { in: string[] } };
    expect(orderWhere.positionId.in).toEqual(['pos-ok', 'pos-part', 'pos-miss']);
    expect(byId['pos-ok'].slOnExchange).toBe('CONFIRMED');
    expect(byId['pos-part'].slOnExchange).toBe('CONFIRMED');
    // Only FILLED / CANCELED SL rows and an open ENTRY_BUY: no live stop.
    expect(byId['pos-miss'].slOnExchange).toBe('MISSING');
    expect(byId['pos-sim'].slOnExchange).toBe('NOT_APPLICABLE');
    expect(byId['pos-sim'].venueLabelTh).toContain('SIM');
    // 0.0007 BTC x bid 89,999 x 34 THB
    expect(byId['pos-ok'].notionalThb).toBe('2141.98');
  });

  it('a Paper position is watched only in Paper mode; while connected to Binance nothing watches it (UNWATCHED)', async () => {
    const paperPos = () => [makeLivePos('pos-paper', { venue: 'PAPER' })];
    expect((await accountStateIn('PAPER', paperPos())).byId['pos-paper'].slOnExchange).toBe('NOT_APPLICABLE');
    const testnet = await accountStateIn('BINANCE_TESTNET', paperPos());
    expect(testnet.byId['pos-paper'].slOnExchange).toBe('UNWATCHED');
    expect(testnet.orders.findMany).not.toHaveBeenCalled();
  });

  it('reviews#72: account state carries the vault copy of the ACTIVE mode for the dashboard', async () => {
    expect((await accountStateIn('BINANCE_LIVE', [])).state.account).toMatchObject({
      vaultCopy: {
        mode: 'BINANCE_LIVE',
        ledgerOnly: true,
        badgeTh: 'บัญชีภายใน',
        noteTh: expect.stringContaining('LIVE-RUNBOOK หัวข้อ 9'),
        walletHintTh: expect.stringContaining('Binance'),
      },
    });
    expect((await accountStateIn('PAPER', [])).state.account).toMatchObject({
      vaultCopy: { mode: 'PAPER', ledgerOnly: false, badgeTh: 'บอทไม่ใช้' },
    });
  });

  it('a failing SL lookup marks positions UNKNOWN and never fails the account endpoint', async () => {
    const prisma = {
      paperAccount: { findUnique: jest.fn(async () => makeAccount()) },
      position: fakeTable([makeLivePos('pos-x')]),
      exchangeOrder: { findMany: jest.fn(async () => Promise.reject(new Error('db down'))) },
    } as unknown as PrismaService;
    const svc = new TradingService(prisma, makeMarket(), new EventEmitter2(), makeExec('BINANCE_TESTNET'));
    const state = await svc.getAccountState();
    expect(state.openPositions[0].slOnExchange).toBe('UNKNOWN');
    svc.onModuleDestroy();
  });

  it('journal rows carry the Thai close reason and venue label; analytics carry the expectancy CI (#56/#78)', async () => {
    const closed = [
      makeLivePos('c-1', { status: 'CLOSED', closeReason: 'TRAILING_EXIT', rMultiple: '2', closedAt: new Date('2026-12-02T00:00:00Z') }),
      makeLivePos('c-2', { status: 'CLOSED', closeReason: 'STOP_LOSS', rMultiple: '-1', closedAt: new Date('2026-12-01T00:00:00Z') }),
    ];
    const prisma = {
      paperAccount: { findUnique: jest.fn(async () => makeAccount()) },
      position: {
        findMany: jest.fn(async () => closed),
        count: fakeTable([...closed, ...closedRows()]).count,
        aggregate: jest.fn(async () => ({ _sum: { marginUsedThb: null } })),
      },
      shadowTrade: { findMany: jest.fn(async () => []) },
      ledgerEntry: {
        findMany: jest.fn(async () => []),
        aggregate: jest.fn(async () => ({ _sum: { amountThb: null }, _count: { id: 0 } })),
        groupBy: jest.fn(async () => []),
      },
    } as unknown as PrismaService;
    const svc = new TradingService(prisma, makeMarket(), new EventEmitter2(), makeExec('BINANCE_TESTNET'));
    const j = await svc.getJournalAndAnalytics('live');
    expect(j.closedPositions.map((p) => p.closeReasonTh)).toEqual(['ออกตามจุดเลื่อนกำไร', 'ชนจุดตัดขาดทุน']);
    expect(j.closedPositions[0].venueLabelTh).toBe('Testnet (เงินทดสอบ)');
    expect(j.botExpectancyCi).toMatchObject({ n: 2, meanR: 0.5 });
    // N / 50 counter: TESTNET non-SIM TURTLE_H4 closed trades only (2 here + 3 from closedRows), not MANUAL / PAPER / SIM rows.
    expect(j.forwardTestProgress).toMatchObject({ liveClosedTrades: 5, venue: 'BINANCE_TESTNET', venueLabelTh: 'Testnet (เงินทดสอบ)' });
    svc.onModuleDestroy();
  });
});

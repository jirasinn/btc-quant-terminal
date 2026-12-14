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
  stampVenueTitle,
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
});

describe('owner-copy.util: expectancy confidence interval (#56)', () => {
  it('pins a small-N t-interval (df=4, t=2.776) that includes zero', () => {
    const ci = computeExpectancyCi([1, -1, 2, -1, 3]);
    // mean 0.8, sd sqrt(3.2), se 0.8 -> 0.8 ± 2.2208
    expect(ci).toMatchObject({ n: 5, meanR: 0.8, medianR: 1, ci95LowR: -1.421, ci95HighR: 3.021, includesZero: true });
  });

  it('uses z=1.96 above 30 degrees of freedom', () => {
    const rs = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 2 : 0));
    // mean 1, sd sqrt(40/39), se 0.160128 -> 1 ± 0.31385
    expect(computeExpectancyCi(rs)).toMatchObject({ n: 40, meanR: 1, ci95LowR: 0.686, ci95HighR: 1.314, includesZero: false });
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

  it('LINE flex header shows the venue instead of the raw event enum', () => {
    const body = buildLineFlexPushBody('U1', alert) as any;
    const header = body.messages[0].contents.body.contents[0].text;
    expect(header).toBe('BTC QUANT · Testnet (เงินทดสอบ)');
    expect(header).not.toContain('POSITION_OPENED');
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

  it('daily summary carries bot state, D1 regime, venue-ready title and comma money (#78)', async () => {
    const prisma = {
      paperAccount: { findUnique: jest.fn(async () => makeAccount({ circuitBreakerTripped: true, circuitBreakerReason: 'Drawdown 15%' })) },
      position: { findMany: jest.fn(async () => []), count: jest.fn(async () => 3) },
    } as unknown as PrismaService;
    const svc = new TradingService(prisma, makeMarket(), new EventEmitter2(), makeExec('BINANCE_TESTNET'));
    const spy = jest.spyOn(svc, 'dispatchAlert').mockResolvedValue({ ok: true });

    await svc.sendDailySummary(true, {
      state: 'CIRCUIT_BREAKER',
      plainStatusTh: 'หยุดทำงานอัตโนมัติ',
      d1RegimeLineTh: 'ขาลง (ปิดรายวัน $47,601 ต่ำกว่า EMA50 $61,338)',
    });

    const alert = spy.mock.calls[0][1];
    expect(alert.description).toContain('🚨 บอทหยุด');
    expect(alert.description).toContain('Drawdown 15%');
    const byName = Object.fromEntries((alert.fields ?? []).map((f) => [f.name, f.value]));
    expect(byName['เทรนด์ใหญ่ (D1)']).toContain('ขาลง');
    expect(byName['เงินรวม']).toBe('฿4,912 (ตู้เซฟ ฿1,000 · บอท ฿3,912)');
    expect(byName['Drawdown']).toContain('เพดาน 15.0%');
    expect(byName['ตรวจยอด Binance']).toContain('ยังไม่ได้ตรวจ');
    expect(byName['ไม้ปิดสะสม']).toBe('3 / 50 ไม้');
    svc.onModuleDestroy();
  });

  it('kill switch reports cancel failures (ok=false + count) and its LINE card is Thai and says SL is kept (#55)', async () => {
    const prisma = {
      paperAccount: { update: jest.fn(async () => makeAccount({ circuitBreakerTripped: true })) },
    } as unknown as PrismaService;
    const exec = makeExec('BINANCE_TESTNET', {
      getOpenOrders: jest.fn(async () => [
        { clientOrderId: 'sl_pos_S', symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_LOSS_LIMIT' },
        { clientOrderId: 'eb_entry_B', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT' },
      ]),
      cancelOrderByClientId: jest.fn(async () => {
        throw new Error('HTTP 503');
      }),
    });
    const svc = new TradingService(prisma, makeMarket(), new EventEmitter2(), exec);
    const spy = jest.spyOn(svc, 'dispatchAlert').mockResolvedValue({ ok: true });

    const res = await svc.emergencyKillSwitch({ reason: 'test', flatten: false });
    expect(res.ok).toBe(false);
    expect(res.cancelErrorCount).toBe(1);

    const alert = spy.mock.calls[0][1];
    expect(alert.title).toContain('ไม่ครบ');
    const names = (alert.fields ?? []).map((f) => f.name);
    expect(names).not.toEqual(expect.arrayContaining(['Cancel Entry Orders', 'Flattened Positions']));
    const slField = (alert.fields ?? []).find((f) => f.name === 'Stop-Loss ของไม้ที่ถือ');
    expect(slField?.value).toContain('ไม่ถูกยกเลิก');
    svc.onModuleDestroy();
  });

  it('account state exposes the venue label and per-position SL status from exchange_orders (#54/#78)', async () => {
    const posOk = makeLivePos('pos-ok');
    const posMissing = makeLivePos('pos-miss', { status: 'CLOSING' });
    const sim = makeLivePos('pos-sim', { venue: 'PAPER', isSimulated: true });
    const prisma = {
      paperAccount: { findUnique: jest.fn(async () => makeAccount()) },
      position: { findMany: jest.fn(async () => [posOk, posMissing, sim]) },
      exchangeOrder: {
        findMany: jest.fn(async (args: any) => {
          expect(args.where.positionId.in).toEqual(['pos-ok', 'pos-miss']);
          return [{ positionId: 'pos-ok' }];
        }),
      },
    } as unknown as PrismaService;
    const svc = new TradingService(prisma, makeMarket(), new EventEmitter2(), makeExec('BINANCE_TESTNET'));

    const state = await svc.getAccountState();
    expect(state.account.venueMode).toBe('BINANCE_TESTNET');
    expect(state.account.venueLabelTh).toBe('Testnet (เงินทดสอบ)');
    const byId = Object.fromEntries(state.openPositions.map((p) => [p.id, p]));
    expect(byId['pos-ok'].slOnExchange).toBe('CONFIRMED');
    expect(byId['pos-miss'].slOnExchange).toBe('MISSING');
    expect(byId['pos-sim'].slOnExchange).toBe('NOT_APPLICABLE');
    expect(byId['pos-sim'].venueLabelTh).toContain('SIM');
    // 0.0007 BTC x bid 89,999 x 34 THB
    expect(byId['pos-ok'].notionalThb).toBe('2141.98');
    svc.onModuleDestroy();
  });

  it('a failing SL lookup marks positions UNKNOWN and never fails the account endpoint', async () => {
    const prisma = {
      paperAccount: { findUnique: jest.fn(async () => makeAccount()) },
      position: { findMany: jest.fn(async () => [makeLivePos('pos-x')]) },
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
      position: { findMany: jest.fn(async () => closed) },
      shadowTrade: { findMany: jest.fn(async () => []) },
      ledgerEntry: {
        findMany: jest.fn(async () => []),
        aggregate: jest.fn(async () => ({ _sum: { amountThb: null }, _count: { id: 0 } })),
      },
    } as unknown as PrismaService;
    const svc = new TradingService(prisma, makeMarket(), new EventEmitter2(), makeExec('BINANCE_TESTNET'));
    const j = await svc.getJournalAndAnalytics('live');
    expect(j.closedPositions.map((p) => p.closeReasonTh)).toEqual(['ออกตามจุดเลื่อนกำไร', 'ชนจุดตัดขาดทุน']);
    expect(j.closedPositions[0].venueLabelTh).toBe('Testnet (เงินทดสอบ)');
    expect(j.botExpectancyCi).toMatchObject({ n: 2, meanR: 0.5 });
    svc.onModuleDestroy();
  });
});

import { EventEmitter2 } from '@nestjs/event-emitter';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { filterClosedBars } from './quant.util';
import { TradingService } from './trading.service';

/**
 * Regression guards for the money formulas that size and stop every trade.
 * Numbers mirror the production account (BINANCE_SPOT, 1% risk, ~฿4,912 free bot balance,
 * ATR ~$889 so the 2xATR stop is ~$1,778, USD/THB 34) so a silent formula change turns CI red.
 */

const dec = (v: string) => ({ toString: () => v });

type BookRow = {
  id: string;
  accountId: string;
  status: string;
  isSimulated: boolean;
  marginUsedThb: { toString: () => string };
};

let bookSeq = 0;
const bookRow = (status: string, isSimulated: boolean, marginThb: string): BookRow => ({
  id: `book-${++bookSeq}`,
  accountId: 'personal',
  status,
  isSimulated,
  marginUsedThb: dec(marginThb),
});

/**
 * Rows every open-margin query must EXCLUDE: a large simulated OPEN position and a large live CLOSED one.
 * A query that counts simulated positions or drops the status filter adds ฿50,000 and moves every asserted number.
 */
const decoyRows = (): BookRow[] => [bookRow('OPEN', true, '50000'), bookRow('CLOSED', false, '50000')];

/** The subset of Prisma `where` the margin queries use: equality, `in`, `not`. Any other operator throws. */
function matchWhere(row: Record<string, unknown>, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === null || typeof cond !== 'object') return row[key] === cond;
    const unsupported = Object.keys(cond).filter((op) => op !== 'in' && op !== 'not');
    if (unsupported.length > 0) throw new Error(`matchWhere: unsupported operator ${unsupported.join(',')} on ${key}`);
    const c = cond as { in?: unknown[]; not?: unknown };
    if (c.in !== undefined && !c.in.includes(row[key])) return false;
    if ('not' in c && row[key] === c.not) return false;
    return true;
  });
}

function makeOpenHarness(accountOverrides: Record<string, unknown> = {}, bookRows: BookRow[] = decoyRows()) {
  const account = {
    id: 'personal',
    vaultBalanceThb: dec('21.39'),
    botBalanceThb: dec('4912'),
    initialVaultThb: dec('3000'),
    initialBotThb: dec('2000'),
    botHighWaterMarkThb: dec('4978.70'),
    botPeakEquityThb: dec('4978.70'),
    riskPerTradePct: dec('1'),
    skimTriggerPct: dec('5'),
    skimMode: 'HYBRID_50_50',
    maxDrawdownPct: dec('15'),
    costModel: 'BINANCE_SPOT',
    botEnabled: true,
    turtleEnabled: true,
    macroGuardEnabled: true,
    strategyTimeframe: '4h',
    circuitBreakerTripped: false,
    circuitBreakerReason: null,
    createdAt: new Date(),
    ...accountOverrides,
  };
  const created: any[] = [];
  const tx = {
    $queryRaw: jest.fn(async () => []),
    paperAccount: {
      findUniqueOrThrow: jest.fn(async () => account),
      update: jest.fn(async () => account),
    },
    position: {
      findMany: jest.fn(async (args?: { where?: Record<string, unknown> }) =>
        bookRows.filter((r) => matchWhere(r, args?.where)),
      ),
      create: jest.fn(async (args: any) => {
        const row = { id: `pos-${created.length + 1}`, ...args.data };
        created.push(row);
        return row;
      }),
    },
    ledgerEntry: { createMany: jest.fn(async () => ({ count: 2 })) },
    shadowTrade: { create: jest.fn(async () => ({ id: 'sh-1' })) },
    positionStopEvent: { create: jest.fn(async ({ data }: any) => data) },
  };
  const prisma = {
    paperAccount: { findUnique: jest.fn(async () => account), update: jest.fn(async () => account) },
    position: {
      aggregate: jest.fn(async () => ({ _sum: { marginUsedThb: null } })),
      findMany: jest.fn(async () => []),
    },
    positionStopEvent: { findMany: jest.fn(async () => []) },
    shadowTrade: { findMany: jest.fn(async () => []) },
    runtimeState: { findUnique: jest.fn(async () => null), upsert: jest.fn(async ({ create }: any) => create) },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  } as unknown as PrismaService;
  const market = {
    getLatest: jest.fn(() => ({ usdThb: '34.00', bestBid: '47600', bestAsk: '47600', hasBook: true })),
    getUsdThb: jest.fn(() => '34.00'),
    isFxStale: jest.fn(() => false),
  } as unknown as MarketService;
  const svc = new TradingService(prisma, market, new EventEmitter2());
  return { svc, created };
}

describe('Risk regression guards: position sizing (reviews#60)', () => {
  const open = (svc: TradingService, slDistanceUsd = 1777.78) =>
    svc.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '47600',
      slDistanceUsd,
      setupTag: 'Turtle 4H Steady · Donchian 20/10',
      entryNote: 'sizing regression',
    });

  it('sizes a production-like SPOT trade at exactly 1% of bot equity (cap not engaged)', async () => {
    const { svc, created } = makeOpenHarness();
    await open(svc);
    expect(created).toHaveLength(1);
    const p = created[0];
    // 1% of ฿4,912 = ฿49.12 -> $1.444706 / $1,777.78 = 0.000812646 BTC -> floored to 0.00001 step
    expect(p.quantity.toString()).toBe('0.00081');
    // Stop sits exactly slDistance below entry
    expect(Number(p.stopLoss.toString())).toBeCloseTo(47600 - 1777.78, 2);
    // Realised risk after flooring = 0.00081 * 1777.78 * 34 = ฿48.96 (never above the 1% budget)
    expect(Number(p.initialRiskThb.toString())).toBeCloseTo(48.96, 1);
    expect(Number(p.initialRiskThb.toString())).toBeLessThanOrEqual(49.12);
    // Notional = 0.00081 * 47,600 * 34 = ฿1,310.90 (1x Spot cap of ฿4,912 not engaged)
    expect(Number(p.marginUsedThb.toString())).toBeCloseTo(1310.9, 0);
  });

  it('scales quantity linearly with riskPerTradePct (2% -> ~2x the 1% size)', async () => {
    const one = makeOpenHarness();
    const two = makeOpenHarness({ riskPerTradePct: dec('2') });
    await open(one.svc);
    await open(two.svc);
    // 2% of ฿4,912 = ฿98.24 -> 0.001625 BTC -> 0.00162
    expect(two.created[0].quantity.toString()).toBe('0.00162');
    expect(one.created[0].quantity.toString()).toBe('0.00081');
  });

  it('halves quantity when the stop distance doubles (risk stays constant in THB)', async () => {
    const near = makeOpenHarness();
    const far = makeOpenHarness();
    await open(near.svc, 1777.78);
    await open(far.svc, 3555.56);
    expect(near.created[0].quantity.toString()).toBe('0.00081');
    // $1.444706 / $3,555.56 = 0.000406 -> floored to 0.00040
    expect(Number(far.created[0].quantity.toString())).toBe(0.0004);
    expect(Number(far.created[0].initialRiskThb.toString())).toBeLessThanOrEqual(49.12);
  });

  it('sizes from bot EQUITY = free + open margin, not free balance alone', async () => {
    // live margin = OPEN ฿600 + CLOSING ฿400 = ฿1,000 (decoys: simulated OPEN ฿50,000 + live CLOSED ฿50,000 excluded)
    const { svc, created } = makeOpenHarness({}, [
      bookRow('OPEN', false, '600'),
      bookRow('CLOSING', false, '400'),
      ...decoyRows(),
    ]);
    await open(svc);
    // equity ฿5,912 -> 1% = ฿59.12 -> $1.738824 / $1,777.78 = 0.00097809 -> 0.00097 (free-only would give 0.00081)
    // CLOSING ignored -> ฿5,512 -> 0.00091 ; simulated counted -> ฿55,912 -> notional ~฿14,970 -> 1x cap -> 0.00303
    expect(created[0].quantity.toString()).toBe('0.00097');
  });

  it('caps SPOT notional at the FREE bot balance (1x), not at equity, then floors', async () => {
    const { svc, created } = makeOpenHarness({}, [bookRow('OPEN', false, '1000'), ...decoyRows()]);
    await open(svc, 500);
    // equity 4,912 + 1,000 = ฿5,912 -> 1% ฿59.12 -> $1.738824 / $500 = 0.00347765 BTC
    // notional 0.00347765 x 47,600 x 34 = ฿5,628.22: above free ฿4,912, below equity ฿5,912
    // capped qty = 4,912 / (47,600 x 34 = 1,618,400) = 0.00303510 -> floor 0.00303 (no cap / cap vs equity -> 0.00347)
    expect(created[0].quantity.toString()).toBe('0.00303');
    // margin = min(free, notional) = 0.00303 x 1,618,400 = ฿4,903.752 ; realised risk = 0.00303 x 500 x 34 = ฿51.51
    expect(created[0].marginUsedThb.toString()).toBe('4903.752');
    expect(created[0].initialRiskThb.toString()).toBe('51.51');
  });

  it('floors (never rounds to nearest) when the sixth decimal is >= 5', async () => {
    const { svc, created } = makeOpenHarness();
    await open(svc, 1478);
    // $1.444706 / $1,478 = 0.00097747 -> floor 0.00097 (nearest would be 0.00098)
    expect(created[0].quantity.toString()).toBe('0.00097');
  });
});

/** Other live positions still open after the close: OPEN ฿120 + CLOSING ฿80 = ฿200, plus the decoys. */
const remaining200 = (): BookRow[] => [bookRow('OPEN', false, '120'), bookRow('CLOSING', false, '80'), ...decoyRows()];

// bookRows never contains the position being closed: the update mock does not flip its status.
function makeCloseHarness(peakThb: string, maxDdPct = '15', bookRows: BookRow[] = decoyRows(), hwmThb = '900') {
  const account = {
    id: 'personal',
    vaultBalanceThb: dec('0'),
    botBalanceThb: dec('700'),
    botPeakEquityThb: dec(peakThb),
    // HWM deliberately differs from the drawdown peak so a wrong peak source is detectable.
    // Skim threshold = HWM x 1.05 (default 900 -> ฿945).
    botHighWaterMarkThb: dec(hwmThb),
    skimTriggerPct: dec('5'),
    skimMode: 'HYBRID_50_50',
    maxDrawdownPct: dec(maxDdPct),
    costModel: 'BINANCE_PERP',
    circuitBreakerTripped: false,
    notifyOnClose: false,
    notifyOnCircuitBreaker: false,
    createdAt: new Date(),
  };
  const pos = {
    id: 'pos-dd',
    accountId: 'personal',
    symbol: 'BTCUSDT',
    rule: 'TURTLE_H4',
    isSimulated: false,
    side: 'LONG',
    status: 'OPEN',
    venue: 'PAPER',
    entryPrice: dec('90000'),
    quantity: dec('0.01'),
    marginUsedThb: dec('300'),
    initialRiskUsd: dec('10'),
    initialRiskThb: dec('340'),
    stopLoss: dec('89000'),
    trailLocked: false,
  };
  const updates: any[] = [];
  const { svc } = makeOpenHarness();
  (svc as any).prisma.position.findUnique = jest.fn(async () => pos);
  (svc as any).prisma.$transaction = jest.fn(async (fn: any) =>
    fn({
      $queryRaw: jest.fn(async () => []),
      position: {
        findUnique: jest.fn(async () => pos),
        update: jest.fn(async ({ data }: any) => ({ ...pos, ...data })),
        findMany: jest.fn(async (args?: { where?: Record<string, unknown> }) =>
          bookRows.filter((r) => matchWhere(r, args?.where)),
        ),
      },
      paperAccount: {
        findUniqueOrThrow: jest.fn(async () => account),
        update: jest.fn(async ({ data }: any) => updates.push(data)),
      },
      ledgerEntry: { createMany: jest.fn(async () => ({ count: 4 })) },
      exchangeOrder: { upsert: jest.fn(async () => ({})) },
    }),
  );
  return { svc, updates };
}

describe('Risk regression guards: drawdown circuit breaker (reviews#61)', () => {
  // Equity after close = 700 free + 300 margin + net PnL (no other open margin). Peak ฿1,000, ceiling 15%.
  it('does NOT trip below the ceiling (exit 89,700 -> equity ~฿867.5, DD ~13.3%) while wallet stays positive', async () => {
    const { svc, updates } = makeCloseHarness('1000');
    await svc.closePosition('pos-dd', 'STOP_LOSS', '89700');
    const last = updates[updates.length - 1];
    expect(Number(last.botBalanceThb.toString())).toBeGreaterThan(850);
    expect(last.circuitBreakerTripped).toBeUndefined();
  });

  it('trips on drawdown alone (exit 89,600 -> equity ~฿833.5, DD ~16.7%) even though the wallet is still positive', async () => {
    const { svc, updates } = makeCloseHarness('1000');
    await svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    const last = updates[updates.length - 1];
    expect(Number(last.botBalanceThb.toString())).toBeGreaterThan(0);
    expect(last.circuitBreakerTripped).toBe(true);
    expect(last.botEnabled).toBe(false);
    expect(String(last.circuitBreakerReason)).toContain('Drawdown');
  });

  it('respects the configured ceiling (same loss with a 20% ceiling does not trip)', async () => {
    const { svc, updates } = makeCloseHarness('1000', '20');
    await svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    expect(updates[updates.length - 1].circuitBreakerTripped).toBeUndefined();
  });
  it('trips exactly AT the ceiling (>=): exit 89,600 -> DD 16.6532%', async () => {
    const at = makeCloseHarness('1000', '16.6532');
    await at.svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    expect(at.updates[at.updates.length - 1].circuitBreakerTripped).toBe(true);
    const above = makeCloseHarness('1000', '16.6533');
    await above.svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    expect(above.updates[above.updates.length - 1].circuitBreakerTripped).toBeUndefined();
  });

  it('measures drawdown on equity incl. remaining open margin AFTER the profit skim (peak ฿1,200, ฿200 still open)', async () => {
    // exit 89,600: net = -$4 - $0.898 cost = -$4.898 x 34 = -฿166.532 -> free 700 + 300 - 166.532 = ฿833.468
    // equity = 833.468 + 200 = ฿1,033.468 >= skim threshold 900 x 1.05 = ฿945 -> skim fires:
    //   skim = (1,033.468 - 900) x 50% = 66.734 -> ฿66.73 ; free 766.738 ; equity 966.738
    //   peak = max(966.738, 1,200 - 66.73) = ฿1,133.27 ; DD = 166.532 / 1,133.27 = 14.6948%
    // -> no trip at 15, trips at 14.0. (Pre-skim basis = 13.88% would NOT trip at 14.0; free-only = 30.5% trips at 15.)
    const below = makeCloseHarness('1200', '15', remaining200());
    await below.svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    const saved = below.updates[below.updates.length - 1];
    expect(saved.circuitBreakerTripped).toBeUndefined();
    expect(saved.botBalanceThb.toString()).toBe('766.738');
    expect(saved.vaultBalanceThb.toString()).toBe('66.73');
    expect(saved.botPeakEquityThb.toString()).toBe('1133.27');
    const above = makeCloseHarness('1200', '14.0', remaining200());
    await above.svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    expect(above.updates[above.updates.length - 1].circuitBreakerTripped).toBe(true);
  });

  it('measures drawdown on equity incl. remaining open margin with the skim NOT firing (HWM ฿1,100)', async () => {
    // equity ฿1,033.468 (as above) < skim threshold 1,100 x 1.05 = ฿1,155 -> no skim, peak stays ฿1,200
    // DD = (1,200 - 1,033.468) / 1,200 = 13.8777% -> trips at 13.8, not at 13.9
    // (free-only basis 30.5% would trip at 13.9; HWM-as-peak basis 6.05% would not trip at 13.8)
    const at138 = makeCloseHarness('1200', '13.8', remaining200(), '1100');
    await at138.svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    const saved = at138.updates[at138.updates.length - 1];
    expect(saved.circuitBreakerTripped).toBe(true);
    expect(saved.botBalanceThb.toString()).toBe('833.468');
    expect(saved.vaultBalanceThb.toString()).toBe('0');
    expect(saved.botPeakEquityThb.toString()).toBe('1200');
    const at139 = makeCloseHarness('1200', '13.9', remaining200(), '1100');
    await at139.svc.closePosition('pos-dd', 'STOP_LOSS', '89600');
    expect(at139.updates[at139.updates.length - 1].circuitBreakerTripped).toBeUndefined();
  });

  it('ratchets the saved drawdown peak up to a new equity high on a winning close (skim not firing)', async () => {
    // exit 91,000: gross +$10, cost (90,000 + 91,000) / 2 x 0.01 x 0.1% = $0.905 -> net $9.095 x 34 = ฿309.23
    // equity = 700 + 300 + 309.23 = ฿1,309.23 > old peak ฿1,000 ; HWM 1,250 -> threshold ฿1,312.5 -> no skim
    const { svc, updates } = makeCloseHarness('1000', '15', decoyRows(), '1250');
    await svc.closePosition('pos-dd', 'MANUAL', '91000');
    const saved = updates[updates.length - 1];
    expect(saved.botBalanceThb.toString()).toBe('1309.23');
    expect(saved.botPeakEquityThb.toString()).toBe('1309.23');
    expect(saved.vaultBalanceThb.toString()).toBe('0');
    expect(saved.circuitBreakerTripped).toBeUndefined();
  });
});

describe('Risk regression guards: closed-bar boundary for the ATR stop (reviews#60)', () => {
  // Binance kline: closeTime = openTime + interval - 1 ms, so a bar is CLOSED once openTime + interval <= now.
  const H4 = 4 * 3600;
  const T = 1_700_006_400; // 4h-aligned open time (s) of the boundary bar; it ends at T + 14,400 = 1,700,020,800
  const bar = (time: number) => ({ time, open: 100, high: 110, low: 90, close: 105, volume: 1 });
  const bars = [bar(T - H4), bar(T)];
  const times = (nowMs: number) => filterClosedBars(bars, H4, nowMs).map((b) => b.time);

  it('keeps a bar whose end time equals now exactly (end <= now counts as closed)', () => {
    expect(times(1_700_020_800_000)).toEqual([T - H4, T]);
  });

  it('drops the bar 1 ms before its end (still forming) and keeps it later in that same second (now floored to s)', () => {
    expect(times(1_700_020_799_999)).toEqual([T - H4]);
    expect(times(1_700_020_800_999)).toEqual([T - H4, T]);
  });
});

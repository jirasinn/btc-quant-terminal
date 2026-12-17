import { BadRequestException, ConflictException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import Decimal from 'decimal.js';
import { CandleBar } from '../market/indicators';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { buildBalancedJournalRows, buildPositionCloseLegs } from './ledger.util';
import { checkStopTrigger, computePositionPnl } from './pnl.util';
import {
  applyVenueOrderFilters,
  computeBtcTradeCostsUsd,
  computeD1MacroRegime,
  computeRatchetedTrailingStop,
  computeTurtleH4Snapshot,
  evaluateProfitSkim,
} from './quant.util';
import { runBtcHistoricalReplay } from './replay.util';
import { TradingService } from './trading.service';

function makeBars(count: number, startSec: number, stepSec: number, prices: (i: number) => number): CandleBar[] {
  const bars: CandleBar[] = [];
  for (let i = 0; i < count; i++) {
    const c = prices(i);
    bars.push({
      time: startSec + i * stepSec,
      open: c - 20,
      high: c + 120,
      low: c - 120,
      close: c,
      volume: 100,
    });
  }
  return bars;
}

describe('BTC Turtle H4 + D1 Macro Quant Engine', () => {
  it('computes D1 EMA50 BULL vs BEAR strictly from closed D1 bars', () => {
    const nowMs = Date.UTC(2026, 11, 4, 12, 0, 0);
    const startSec = Math.floor(nowMs / 1000) - 70 * 86_400;
    const rising = makeBars(65, startSec, 86_400, (i) => 70_000 + i * 350);
    const bull = computeD1MacroRegime(rising, nowMs);
    expect(bull.regime).toBe('BULL');
    expect(bull.aboveEma50).toBe(true);

    const falling = makeBars(65, startSec, 86_400, (i) => 100_000 - i * 350);
    const bear = computeD1MacroRegime(falling, nowMs);
    expect(bear.regime).toBe('BEAR');
    expect(bear.aboveEma50).toBe(false);
  });

  it('triggers LONG on Donchian 20 H4 breakout in BULL regime and blocks LONG in BEAR regime', () => {
    const nowMs = Date.UTC(2026, 11, 4, 12, 0, 0);
    const startSec = Math.floor(nowMs / 1000) - 40 * 4 * 3600;
    const bars = makeBars(30, startSec, 4 * 3600, () => 90_000);
    // Final closed bar breaks strictly above prior 20-bar high (90,120)
    bars[bars.length - 1] = {
      ...bars[bars.length - 1],
      open: 90_050,
      high: 91_200,
      low: 90_000,
      close: 91_100,
    };

    const bullMacro = { regime: 'BULL' as const, lastClosedClose: 91_000, ema50: 85_000, aboveEma50: true };
    const snapBull = computeTurtleH4Snapshot(bars, bullMacro, true, nowMs);
    expect(snapBull.signal).toBe('LONG');
    expect(snapBull.blockedByMacro).toBe(false);

    const bearMacro = { regime: 'BEAR' as const, lastClosedClose: 91_000, ema50: 96_000, aboveEma50: false };
    const snapBear = computeTurtleH4Snapshot(bars, bearMacro, true, nowMs);
    expect(snapBear.signal).toBeNull();
    expect(snapBear.blockedByMacro).toBe(true);

    // Also verify 1H Fast Turtle mode (intervalSeconds = 3600)
    const bars1h = makeBars(30, Math.floor(nowMs / 1000) - 40 * 3600, 3600, () => 90_000);
    bars1h[bars1h.length - 1] = { ...bars1h[bars1h.length - 1], open: 90_050, high: 91_200, low: 90_000, close: 91_100 };
    const snap1h = computeTurtleH4Snapshot(bars1h, bullMacro, true, nowMs, 3600);
    expect(snap1h.signal).toBe('LONG');
    expect(snap1h.reasonTh).toContain('1 ชม.');
  });

  it('ratchets Donchian 10 trailing stop only in the profitable direction and flags profit lock', () => {
    // LONG: moves up from 88,000 -> 89,500 (not locked), then -> 91,000 (locked above 90,000 entry), ignores pullback to 89,000
    const step1 = computeRatchetedTrailingStop('LONG', '88000', '90000', 93000, 89500);
    expect(step1.moved).toBe(true);
    expect(step1.newStopLoss.toFixed(2)).toBe('89500.00');
    expect(step1.lockedInProfit).toBe(false);

    const step2 = computeRatchetedTrailingStop('LONG', '89500', '90000', 95000, 91000);
    expect(step2.moved).toBe(true);
    expect(step2.newStopLoss.toFixed(2)).toBe('91000.00');
    expect(step2.lockedInProfit).toBe(true);

    const step3 = computeRatchetedTrailingStop('LONG', '91000', '90000', 95000, 89000);
    expect(step3.moved).toBe(false);
    expect(step3.newStopLoss.toFixed(2)).toBe('91000.00');
  });

  it('calculates BTC execution cost accurately for BINANCE_PERP (0.10%) vs BINANCE_SPOT (0.20%)', () => {
    const perp = computeBtcTradeCostsUsd(90_000, 90_000, 0.01, 'BINANCE_PERP');
    const spot = computeBtcTradeCostsUsd(90_000, 90_000, 0.01, 'BINANCE_SPOT');
    expect(perp.toFixed(2)).toBe('0.90'); // 0.01 BTC * $90k = $900 notional * 0.10% = $0.90
    expect(spot.toFixed(2)).toBe('1.80');
  });

  it('enforces True Double-Entry Ledger conservation (SUM === 0.0000)', () => {
    const legs = buildPositionCloseLegs({
      marginThb: new Decimal('200.00'),
      grossPnlThb: new Decimal('35.50'),
      costThb: new Decimal('1.25'),
      netPnlThb: new Decimal('34.25'),
      botAfterRelease: new Decimal('1000.00'),
      botFinalFree: new Decimal('1034.25'),
      closeMemo: 'Close LONG BTC (+3.4R)',
      releaseMemo: 'Release Margin',
    });
    const rows = buildBalancedJournalRows('personal', legs, 'pos-1');
    const sum = rows.reduce((acc, r) => acc.plus(r.amountThb.toString()), new Decimal(0));
    expect(sum.toFixed(4)).toBe('0.0000');

    expect(() =>
      buildBalancedJournalRows('personal', [
        { wallet: 'BOT_FREE', type: 'DEPOSIT', amountThb: new Decimal('100'), memo: 'bad' },
        { wallet: 'EXTERNAL', type: 'DEPOSIT', amountThb: new Decimal('-99'), memo: 'bad' },
      ]),
    ).toThrow(/Unbalanced/);
  });

  it('skims profit cleanly at +5% HWM in HYBRID_50_50 mode', () => {
    const res = evaluateProfitSkim(new Decimal('1060'), new Decimal('1000'), new Decimal('5'), 'HYBRID_50_50');
    expect(res.triggered).toBe(true);
    expect(res.skimToVaultThb.toFixed(2)).toBe('30.00');
    expect(res.newHighWaterMarkThb.toFixed(2)).toBe('1030.00');
  });

  it('computes P&L and SL/TP stop triggers accurately', () => {
    expect(computePositionPnl('LONG', '90000', '92000', '0.01').toFixed(2)).toBe('20.00');
    expect(computePositionPnl('SHORT', '90000', '88000', '0.01').toFixed(2)).toBe('20.00');
    expect(checkStopTrigger('LONG', '87999', '88000', null)).toBe('STOP_LOSS');
    expect(checkStopTrigger('SHORT', '92001', '92000', null)).toBe('STOP_LOSS');
  });

  it('runs deterministic H4 Replay with seeded 10,000-run Monte Carlo', () => {
    const startSec = Math.floor(Date.UTC(2026, 0, 1) / 1000);
    const d1 = makeBars(120, startSec - 70 * 86_400, 86_400, (i) => 80_000 + i * 200);
    const h4 = makeBars(300, startSec, 4 * 3600, (i) => 85_000 + Math.sin(i / 10) * 1500 + i * 40);
    const r1 = runBtcHistoricalReplay(h4, d1, {
      days: 40,
      initialVaultThb: 1000,
      initialBotThb: 1000,
      riskPerTradePct: 1,
      skimTriggerPct: 5,
      skimMode: 'HYBRID_50_50',
      maxDrawdownPct: 15,
      costModel: 'BINANCE_PERP',
      macroGuardEnabled: true,
      usdThb: 34,
    });
    const r2 = runBtcHistoricalReplay(h4, d1, {
      days: 40,
      initialVaultThb: 1000,
      initialBotThb: 1000,
      riskPerTradePct: 1,
      skimTriggerPct: 5,
      skimMode: 'HYBRID_50_50',
      maxDrawdownPct: 15,
      costModel: 'BINANCE_PERP',
      macroGuardEnabled: true,
      usdThb: 34,
    });
    expect(r1.totalTrades).toBeGreaterThan(0);
    expect(r1.shadowMonteCarlo.samples).toBe(10_000);
    expect(r1.shadowMonteCarlo.pValue).toBe(r2.shadowMonteCarlo.pValue);
  });

  it('disallows SHORT when replay costModel is BINANCE_SPOT (precondition: PERP shorts the same bars)', () => {
    // reviews#76: the old fixture never broke its 20-bar low, so it produced 0 trades on every venue.
    // Here each 40-bar cycle falls 150/bar (> the 120 low offset, so it breaks down) and then gaps up,
    // which stops the SHORT out. The 1x-notional cap has its own hand-computed test in replay.util.spec.ts.
    const startSec = Math.floor(Date.UTC(2026, 0, 1) / 1000);
    const d1 = makeBars(120, startSec - 70 * 86_400, 86_400, (i) => 120_000 - i * 300);
    const h4 = makeBars(200, startSec, 4 * 3600, (i) => 90_000 - 150 * (i % 40) + 2_000 * Math.floor(i / 40));
    const baseOpts = {
      days: 30,
      initialVaultThb: 0,
      initialBotThb: 3000,
      riskPerTradePct: 2,
      skimTriggerPct: 5,
      skimMode: 'COMPOUND' as const,
      maxDrawdownPct: 100,
      macroGuardEnabled: true,
      usdThb: 34,
    };
    const perpRes = runBtcHistoricalReplay(h4, d1, { ...baseOpts, costModel: 'BINANCE_PERP' });
    const spotRes = runBtcHistoricalReplay(h4, d1, { ...baseOpts, costModel: 'BINANCE_SPOT' });
    expect(perpRes.trades.filter((t) => t.side === 'SHORT').length).toBeGreaterThan(0);
    expect(spotRes.trades.filter((t) => t.side === 'SHORT')).toHaveLength(0);
    expect(spotRes.trades.length).toBeLessThanOrEqual(perpRes.trades.length);
  });

  it('produces deterministic regimeTimingNull, mtmMaxDrawdownR, and totalRWithoutTop5 in replay (P0-2)', () => {
    const startSec = Math.floor(Date.UTC(2026, 0, 1) / 1000);
    const d1 = makeBars(120, startSec - 70 * 86_400, 86_400, (i) => 70_000 + i * 250);
    const h4 = makeBars(360, startSec, 4 * 3600, (i) => 80_000 + Math.sin(i / 8) * 1800 + i * 45);
    const baseOpts = {
      days: 50,
      initialVaultThb: 0,
      initialBotThb: 5000,
      riskPerTradePct: 2,
      skimTriggerPct: 5,
      skimMode: 'COMPOUND' as const,
      maxDrawdownPct: 25,
      costModel: 'BINANCE_PERP' as const,
      macroGuardEnabled: true,
      usdThb: 34,
    };
    const r1 = runBtcHistoricalReplay(h4, d1, baseOpts);
    const r2 = runBtcHistoricalReplay(h4, d1, baseOpts);
    expect(r1.regimeTimingNull).toBeDefined();
    expect(r1.regimeTimingNull.samples).toBe(2_000);
    expect(r1.regimeTimingNull.pValue).toBe(r2.regimeTimingNull.pValue);
    // reviews#76: values, not types. Independent oracles from the trade list (rounded to 2 dp per trade).
    const rs = r1.trades.map((t) => t.rMultiple);
    expect(rs.length).toBeGreaterThan(5); // precondition: dropping the top 5 leaves something
    const withoutTop5 = [...rs].sort((a, b) => b - a).slice(5).reduce((a, b) => a + b, 0);
    expect(Math.abs(r1.botQuant.totalRWithoutTop5 - withoutTop5)).toBeLessThan(0.005 * rs.length + 0.01);
    let eq = 0;
    let peak = 0;
    let closedDd = 0;
    for (const r of rs) {
      eq += r;
      peak = Math.max(peak, eq);
      closedDd = Math.max(closedDd, peak - eq);
    }
    expect(closedDd).toBeGreaterThan(0); // precondition: the fixture has a drawdown
    expect(Math.abs(r1.botQuant.maxDrawdownR - closedDd)).toBeLessThan(0.005 * rs.length + 0.01);
    // MTM drawdown also sees intrabar excursions, so it can never be below the closed-trade drawdown
    expect(r1.botQuant.mtmMaxDrawdownR).toBeGreaterThanOrEqual(r1.botQuant.maxDrawdownR);
  });

  it('updates HWM in COMPOUND mode on winning replay trades (E-M6)', () => {
    const res = evaluateProfitSkim(new Decimal('1200'), new Decimal('1000'), new Decimal('5'), 'COMPOUND');
    expect(res.triggered).toBe(false);
    expect(res.newHighWaterMarkThb.toFixed(2)).toBe('1200.00');
  });
});

describe('TradingService safety guards (Spot 1x/No-Short, strict margin guard, CB peak reset)', () => {
  function makeTradingMock(accountOverrides: Record<string, unknown> = {}) {
    const baseAccount = {
      id: 'personal',
      vaultBalanceThb: { toString: () => '0' },
      botBalanceThb: { toString: () => '3000' },
      initialVaultThb: { toString: () => '0' },
      initialBotThb: { toString: () => '3000' },
      botHighWaterMarkThb: { toString: () => '3000' },
      botPeakEquityThb: { toString: () => '4000' },
      riskPerTradePct: { toString: () => '2' },
      skimTriggerPct: { toString: () => '5' },
      skimMode: 'HYBRID_50_50',
      maxDrawdownPct: { toString: () => '18' },
      // Production runs BINANCE_SPOT (exchange mode forces it); PERP-only cases opt in explicitly. reviews#40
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

    const createdPositions: any[] = [];
    const accountUpdateCalls: any[] = [];
    const tx = {
      $queryRaw: jest.fn(async () => []),
      paperAccount: {
        findUniqueOrThrow: jest.fn(async () => baseAccount),
        update: jest.fn(async (args) => {
          accountUpdateCalls.push(args);
          return baseAccount;
        }),
      },
      position: {
        findMany: jest.fn(async () => []),
        create: jest.fn(async (args) => {
          const row = { id: `pos-${createdPositions.length + 1}`, ...args.data };
          createdPositions.push(row);
          return row;
        }),
      },
      ledgerEntry: { createMany: jest.fn(async () => ({ count: 2 })) },
      shadowTrade: { create: jest.fn(async () => ({ id: 'sh-1' })) },
      positionStopEvent: { create: jest.fn(async ({ data }: any) => data) },
    };

    const prisma = {
      paperAccount: {
        findUnique: jest.fn(async () => baseAccount),
        update: jest.fn(async (args) => {
          accountUpdateCalls.push(args);
          return baseAccount;
        }),
      },
      position: {
        aggregate: jest.fn(async () => ({ _sum: { marginUsedThb: { toString: () => '250' } } })),
        findMany: jest.fn(async () => []),
      },
      positionStopEvent: {
        findMany: jest.fn(async () => []),
      },
      shadowTrade: {
        findMany: jest.fn(async () => []),
      },
      runtimeState: {
        findUnique: jest.fn(async () => null),
        upsert: jest.fn(async ({ create }: any) => create),
      },
      $transaction: jest.fn(async (fn) => fn(tx)),
    } as unknown as PrismaService;

    const market = {
      getLatest: jest.fn(() => ({ usdThb: '34.00', bestBid: '90000', bestAsk: '90000', hasBook: true })),
      getUsdThb: jest.fn(() => '34.00'),
      isFxStale: jest.fn(() => false),
    } as unknown as MarketService;

    const svc = new TradingService(prisma, market, new EventEmitter2());
    return { svc, createdPositions, accountUpdateCalls };
  }

  it('rejects SHORT and enforces 1x notional cap when costModel is BINANCE_SPOT', async () => {
    const { svc, createdPositions } = makeTradingMock({
      costModel: 'BINANCE_SPOT',
      botBalanceThb: { toString: () => '3000' },
      riskPerTradePct: { toString: () => '2' },
    });

    await expect(
      svc.openBotPosition({
        rule: 'TURTLE_H4',
        side: 'SHORT',
        entryPrice: '50000',
        slDistanceUsd: 1000,
        setupTag: 'Spot Short',
        entryNote: 'should reject',
      }),
    ).rejects.toThrow(BadRequestException);

    // 2% risk (฿60) with tight $500 SL on $50k BTC -> uncapped notional = ฿6,000 -> capped to 1x (฿3,000)
    await svc.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '50000',
      slDistanceUsd: 500,
      setupTag: 'Spot Cap',
      entryNote: '1x cap test',
    });
    expect(createdPositions).toHaveLength(1);
    expect(Number(createdPositions[0].marginUsedThb.toString())).toBeLessThanOrEqual(3000);
    // Floored to Spot stepSize 0.00001 -> 0.00176 BTC * $500 SL * 34 THB = ฿29.92
    expect(Number(createdPositions[0].initialRiskThb.toString())).toBeCloseTo(29.92, 2);
  });

  it('floors quantities by venue stepSize and skips/rejects sub-minimum orders without rounding up (E-H2)', async () => {
    const perpTiny = applyVenueOrderFilters(new Decimal('0.00045'), new Decimal('50000'), 'BINANCE_PERP');
    expect(perpTiny.executable).toBe(false);
    const perpBelowNotional = applyVenueOrderFilters(new Decimal('0.0014'), new Decimal('48000'), 'BINANCE_PERP');
    // Floored to 0.001 * $48,000 = $48 < $50 -> NOT rounded up to 0.002!
    expect(perpBelowNotional.executable).toBe(false);
    const spotValid = applyVenueOrderFilters(new Decimal('0.000459'), new Decimal('50000'), 'BINANCE_SPOT');
    expect(spotValid.executable).toBe(true);
    expect(spotValid.qty.toFixed(5)).toBe('0.00045');

    // Automated BOT order on ฿3,000 PERP @ 2% risk ($48.8k BTC, $3,938 SL -> ~0.00045 BTC) skips gracefully (returns null)
    const { svc } = makeTradingMock({
      costModel: 'BINANCE_PERP',
      botBalanceThb: { toString: () => '3000' },
      riskPerTradePct: { toString: () => '2' },
    });
    const res = await svc.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'SHORT',
      entryPrice: '48800',
      slDistanceUsd: 3938,
      setupTag: 'Too small for perp',
      entryNote: 'should skip instead of upsizing',
    });
    expect(res).toBeNull();
  });

  it('rejects closePosition without explicitExitPrice when quote is missing or stale >15s (E-H1)', async () => {
    const openPos = {
      id: 'pos-stale',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: { toString: () => '90000' },
      quantity: { toString: () => '0.002' },
      marginUsedThb: { toString: () => '600' },
      initialRiskUsd: { toString: () => '4' },
      initialRiskThb: { toString: () => '136' },
      stopLoss: { toString: () => '88000' },
      trailLocked: false,
    };

    const { svc: svcNoTick } = makeTradingMock();
    (svcNoTick as any).market.getLatest = jest.fn(() => null);
    (svcNoTick as any).prisma.$transaction = jest.fn(async (fn: any) =>
      fn({
        $queryRaw: jest.fn(async () => []),
        position: { findUnique: jest.fn(async () => openPos) },
        paperAccount: { findUniqueOrThrow: jest.fn(async () => ({ id: 'personal' })) },
      }),
    );
    await expect(svcNoTick.closePosition('pos-stale', 'MANUAL')).rejects.toThrow(ConflictException);

    const { svc: svcOldTick } = makeTradingMock();
    (svcOldTick as any).market.getLatest = jest.fn(() => ({
      usdThb: '34.00',
      bestBid: '89000',
      bestAsk: '89001',
      hasBook: true,
      updatedAt: new Date(Date.now() - 25_000).toISOString(),
    }));
    await expect(svcOldTick.closePosition('pos-stale', 'MANUAL')).rejects.toThrow(ConflictException);
  });

  it('re-checks circuitBreakerTripped inside locked transaction for automated rules (E-M4)', async () => {
    const { svc } = makeTradingMock({
      circuitBreakerTripped: true,
      botEnabled: true,
      botBalanceThb: { toString: () => '10000' },
    });
    const res = await svc.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '90000',
      slDistanceUsd: 1500,
      setupTag: 'CB Race',
      entryNote: 'should abort inside lock',
    });
    expect(res).toBeNull();
  });

  it('scales peak and HWM proportionally on BOT_TO_VAULT withdrawal (E-M5)', async () => {
    const { svc, accountUpdateCalls } = makeTradingMock({
      botBalanceThb: { toString: () => '900' },
      botPeakEquityThb: { toString: () => '1000' },
      botHighWaterMarkThb: { toString: () => '1000' },
    });
    // Patch aggregate inside tx to have 0 locked margin -> eqBefore=900, withdraw 400 -> eqAfter=500 -> peak = 1000*(500/900) = 555.5556
    const origTx = (svc as any).prisma.$transaction;
    (svc as any).prisma.$transaction = jest.fn(async (fn: any) =>
      origTx(async (tx: any) => {
        tx.position.aggregate = jest.fn(async () => ({ _sum: { marginUsedThb: null } }));
        return fn(tx);
      }),
    );

    await svc.transferWallet({ direction: 'BOT_TO_VAULT', amountThb: '400' });
    const updateData = accountUpdateCalls[0].data;
    expect(Number(updateData.botPeakEquityThb.toString())).toBeCloseTo(555.5556, 3);
    expect(Number(updateData.botHighWaterMarkThb.toString())).toBeCloseTo(555.5556, 3);
  });

  it('records full loss in ledger without silent 0-clamping and trips CB, updating COMPOUND HWM on win (E-M6, E-M7)', async () => {
    const accLoss = {
      id: 'personal',
      vaultBalanceThb: { toString: () => '1000' },
      botBalanceThb: { toString: () => '100' },
      botPeakEquityThb: { toString: () => '500' },
      botHighWaterMarkThb: { toString: () => '500' },
      skimTriggerPct: { toString: () => '5' },
      skimMode: 'COMPOUND',
      maxDrawdownPct: { toString: () => '18' },
      costModel: 'BINANCE_PERP',
      circuitBreakerTripped: false,
      notifyOnClose: false,
      notifyOnCircuitBreaker: false,
      createdAt: new Date(),
    };
    const posLoss = {
      id: 'pos-big-loss',
      accountId: 'personal',
      symbol: 'BTCUSDT',
      rule: 'TURTLE_H4',
      isSimulated: false,
      side: 'LONG',
      status: 'OPEN',
      entryPrice: { toString: () => '90000' },
      quantity: { toString: () => '0.01' },
      marginUsedThb: { toString: () => '200' },
      initialRiskUsd: { toString: () => '10' },
      initialRiskThb: { toString: () => '340' },
      stopLoss: { toString: () => '89000' },
      trailLocked: false,
    };

    const ledgerBatches: any[] = [];
    const accountUpdates: any[] = [];
    const { svc } = makeTradingMock();
    (svc as any).prisma.position.findUnique = jest.fn(async () => ({ ...posLoss, venue: 'PAPER' }));
    (svc as any).prisma.$transaction = jest.fn(async (fn: any) =>
      fn({
        $queryRaw: jest.fn(async () => []),
        position: {
          findUnique: jest.fn(async () => posLoss),
          update: jest.fn(async ({ data }: any) => ({ ...posLoss, ...data })),
          findMany: jest.fn(async () => []),
        },
        paperAccount: {
          findUniqueOrThrow: jest.fn(async () => accLoss),
          update: jest.fn(async ({ data }: any) => accountUpdates.push(data)),
        },
        ledgerEntry: {
          createMany: jest.fn(async ({ data }: any) => ledgerBatches.push(data)),
        },
      }),
    );

    // Exit at $70,000 -> -0.01 * $20,000 = -$200 USD (~ -฿6,800) exceeds free+margin (฿300)
    await svc.closePosition('pos-big-loss', 'STOP_LOSS', '70000');
    const pnlLegs = ledgerBatches[0].filter((l: any) => l.type === 'REALIZED_PNL' && l.wallet === 'BOT_FREE');
    expect(Number(pnlLegs[0].amountThb.toString())).toBeLessThan(-3000);
    expect(accountUpdates[0].circuitBreakerTripped).toBe(true);

    // COMPOUND win updates botHighWaterMarkThb upward
    ledgerBatches.length = 0;
    accountUpdates.length = 0;
    const accWin = { ...accLoss, botBalanceThb: { toString: () => '1000' }, botPeakEquityThb: { toString: () => '1000' }, botHighWaterMarkThb: { toString: () => '1000' } };
    const posWin = { ...posLoss, quantity: { toString: () => '0.002' }, marginUsedThb: { toString: () => '100' } };
    (svc as any).prisma.$transaction = jest.fn(async (fn: any) =>
      fn({
        $queryRaw: jest.fn(async () => []),
        position: {
          findUnique: jest.fn(async () => posWin),
          update: jest.fn(async ({ data }: any) => ({ ...posWin, ...data })),
          findMany: jest.fn(async () => []),
        },
        paperAccount: {
          findUniqueOrThrow: jest.fn(async () => accWin),
          update: jest.fn(async ({ data }: any) => accountUpdates.push(data)),
        },
        ledgerEntry: {
          createMany: jest.fn(async ({ data }: any) => ledgerBatches.push(data)),
        },
      }),
    );
    await svc.closePosition('pos-big-loss', 'TRAILING_EXIT', '95000');
    expect(Number(accountUpdates[0].botHighWaterMarkThb.toString())).toBeGreaterThan(1100);
  });

  it('reconciles missed stop-losses across 1m downtime candles on boot/reconnect (E-M1)', async () => {
    const openedAt = new Date(Date.UTC(2026, 11, 6, 12, 0, 0));
    const { svc } = makeTradingMock();
    (svc as any).prisma.position.findMany = jest.fn(async () => [
      {
        id: 'pos-missed-sl',
        venue: 'PAPER',
        side: 'LONG',
        status: 'OPEN',
        isSimulated: false,
        entryPrice: { toString: () => '90000' },
        stopLoss: { toString: () => '88000' },
        openedAt,
        stopEvents: [{ stopLoss: { toString: () => '88000' }, effectiveFrom: openedAt, stopClientOrderId: 'sl_pos-missed-sl_S' }],
      },
    ]);
    (svc as any).market.get1mKlinesSince = jest.fn(async () => [
      { time: Math.floor(openedAt.getTime() / 1000) + 60, open: 89900, high: 90000, low: 89500, close: 89700, volume: 10 },
      { time: Math.floor(openedAt.getTime() / 1000) + 120, open: 88200, high: 88300, low: 87400, close: 87800, volume: 20 },
    ]);
    const closeSpy = jest.spyOn(svc, 'closePosition').mockResolvedValue(null);

    const closedCount = await svc.reconcileMissedStops();
    expect(closedCount).toBe(1);
    expect(closeSpy).toHaveBeenCalledWith('pos-missed-sl', 'STOP_LOSS', '88000.00', {
      closedAt: new Date((Math.floor(openedAt.getTime() / 1000) + 120) * 1000),
    });
  });

  it('rejects BINANCE_PERP entry when botFree is 0 or insufficient for margin', async () => {
    const { svc } = makeTradingMock({
      costModel: 'BINANCE_PERP',
      botBalanceThb: { toString: () => '0' },
    });

    await expect(
      svc.openBotPosition({
        rule: 'TURTLE_H4',
        side: 'LONG',
        entryPrice: '50000',
        slDistanceUsd: 2000,
        setupTag: 'Zero Balance',
        entryNote: 'should fail',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('refuses botEnabled=true while Circuit Breaker is tripped and resets botPeakEquityThb via resetCircuitBreaker()', async () => {
    const { svc, accountUpdateCalls } = makeTradingMock({
      circuitBreakerTripped: true,
      circuitBreakerKind: 'DRAWDOWN',
      botEnabled: false,
      botBalanceThb: { toString: () => '1800' },
      botPeakEquityThb: { toString: () => '3000' },
    });
    const origTx = (svc as any).prisma.$transaction;
    (svc as any).prisma.position.findMany = jest.fn(async () => []);
    (svc as any).prisma.$transaction = jest.fn(async (fn: any) =>
      origTx(async (tx: any) => {
        tx.position.findMany = jest.fn(async (args?: any) =>
          args?.where?.venue?.not || args?.where?.status === 'CLOSING'
            ? []
            : [{ marginUsedThb: { toString: () => '250' } }],
        );
        return fn(tx);
      }),
    );

    await expect(svc.updateBotConfig({ botEnabled: true })).rejects.toThrow(ConflictException);
    expect(accountUpdateCalls).toHaveLength(0);

    await svc.resetCircuitBreaker({ enableBot: true });
    expect(accountUpdateCalls).toHaveLength(1);
    // 1800 free + 250 locked margin = 2050.0000
    expect(accountUpdateCalls[0].data.botPeakEquityThb.toFixed(4)).toBe('2050.0000');
  });

  it('guards watermark during boot race and failed reconcile + 10 live ticks, and dedupes failure alert (P0-1)', async () => {
    const dbWatermark = new Date(Date.UTC(2026, 11, 8, 10, 0, 0));
    const watermarkUpserts: Date[] = [];
    const alertsSent: any[] = [];
    const { svc } = makeTradingMock({ notifyOnCircuitBreaker: true });

    (svc as any).prisma.runtimeState = {
      findUnique: jest.fn(async () => ({ key: 'last_processed_tick_at', at: dbWatermark })),
      upsert: jest.fn(async ({ create }: any) => {
        watermarkUpserts.push(create.at);
        return { key: 'last_processed_tick_at', at: create.at };
      }),
    };
    (svc as any).prisma.position.findMany = jest.fn(async () => []);
    (svc as any).dispatchAlert = jest.fn(async (_acc: any, payload: any) => {
      alertsSent.push(payload);
      return { ok: true };
    });

    jest.useFakeTimers();
    try {
      // 1. Boot race: tick arrives before reconcile reads watermark, while gapPending=true
      const bootTickMs = dbWatermark.getTime() + 60_000;
      jest.setSystemTime(bootTickMs);
      (svc as any).markGapPending();
      await svc.handleLiveTick({
        symbol: 'BTCUSDT',
        price: '95000',
        bestBid: '94999',
        bestAsk: '95001',
        spreadUsd: '2',
        spreadBps: '0.2',
        hasBook: true,
        usdThb: '34',
        updatedAt: new Date(bootTickMs).toISOString(),
      } as any);
      expect(watermarkUpserts).toHaveLength(0);

      // 2. Failed reconcile + 10 fresh ticks -> watermark unchanged & alert deduped to 1
      (svc as any).prisma.position.findMany = jest.fn(async () => [
        {
          id: 'pos-err',
          venue: 'PAPER',
          side: 'LONG',
          status: 'OPEN',
          isSimulated: false,
          entryPrice: { toString: () => '90000' },
          stopLoss: { toString: () => '88000' },
          openedAt: new Date(dbWatermark.getTime() - 3600_000),
          stopEvents: [
            {
              stopLoss: { toString: () => '88000' },
              effectiveFrom: new Date(dbWatermark.getTime() - 3600_000),
              stopClientOrderId: 'sl_pos-err_S',
            },
          ],
        },
      ]);
      (svc as any).market.get1mKlinesSince = jest.fn(async () => {
        throw new Error('Binance 500');
      });

      await svc.reconcileMissedStops();
      await svc.reconcileMissedStops();
      for (let i = 1; i <= 10; i++) {
        const tickMs = dbWatermark.getTime() + i * 60_000;
        jest.setSystemTime(tickMs);
        await svc.handleLiveTick({
          symbol: 'BTCUSDT',
          price: '95000',
          bestBid: '94999',
          bestAsk: '95001',
          spreadUsd: '2',
          spreadBps: '0.2',
          hasBook: true,
          usdThb: '34',
          updatedAt: new Date(tickMs).toISOString(),
        } as any);
      }
      expect(watermarkUpserts).toHaveLength(0);
      expect(alertsSent).toHaveLength(1);
    } finally {
      jest.useRealTimers();
      svc.onModuleDestroy();
    }
  });

  it('reconcileMissedStops (PAPER) respects stop event history: Test 5 (88k->95k + control) and Test 4 spanning bar (10:00 no close, 10:01 closes) and multiple ratchets (P0-1)', async () => {
    const t0 = Date.UTC(2026, 11, 8, 9, 50, 0);
    const t1 = Date.UTC(2026, 11, 8, 10, 0, 30); // mid-bar 10:00!
    const t2 = Date.UTC(2026, 11, 8, 10, 5, 0);

    // Test 5: initial 88k @t0, ratchet 95k @t1, watermark t2 > t1 (past 89.5k bar). Gap bars >95k -> NO close.
    const { svc: svc5 } = makeTradingMock();
    (svc5 as any).prisma.runtimeState = {
      findUnique: jest.fn(async () => ({ key: 'last_processed_tick_at', at: new Date(t2) })),
      upsert: jest.fn(async () => ({})),
    };
    (svc5 as any).prisma.position.findMany = jest.fn(async () => [
      {
        id: 'pos-t5',
        venue: 'PAPER',
        side: 'LONG',
        status: 'OPEN',
        isSimulated: false,
        entryPrice: { toString: () => '90000' },
        stopLoss: { toString: () => '95000' },
        openedAt: new Date(t0),
        stopEvents: [
          { stopLoss: { toString: () => '88000' }, effectiveFrom: new Date(t0), stopClientOrderId: 'sl_t5_S' },
          { stopLoss: { toString: () => '95000' }, effectiveFrom: new Date(t1), stopClientOrderId: 'tsl_t5_95000_S' },
        ],
      },
    ]);
    (svc5 as any).market.get1mKlinesSince = jest.fn(async (startMs: number) => {
      if (startMs < t2) {
        return [{ time: Math.floor((t0 + 60_000) / 1000), open: 89900, high: 90000, low: 89500, close: 89800, volume: 1 }];
      }
      return [{ time: Math.floor((t2 + 60_000) / 1000), open: 100500, high: 101000, low: 99000, close: 101000, volume: 1 }];
    });
    const close5 = jest.spyOn(svc5, 'closePosition').mockResolvedValue(null);
    expect(await svc5.reconcileMissedStops()).toBe(0);
    expect(close5).not.toHaveBeenCalled();

    // Test 5 Positive Control: gap bar after t2 with low 94k -> closes at min(open, 95k)
    (svc5 as any).market.get1mKlinesSince = jest.fn(async () => [
      { time: Math.floor((t2 + 60_000) / 1000), open: 96000, high: 96200, low: 94000, close: 94500, volume: 1 },
    ]);
    expect(await svc5.reconcileMissedStops()).toBe(1);
    expect(close5).toHaveBeenCalledWith('pos-t5', 'STOP_LOSS', '95000.00', {
      closedAt: new Date(Math.floor((t2 + 60_000) / 1000) * 1000),
    });

    // Test 4: Spanning bar 10:00:00 (low 91k) while stop moved 88k->95k at 10:00:30 -> must use 88k (NO close)
    const { svc: svc4 } = makeTradingMock();
    (svc4 as any).prisma.runtimeState = {
      findUnique: jest.fn(async () => ({ key: 'last_processed_tick_at', at: new Date(t0) })),
      upsert: jest.fn(async () => ({})),
    };
    (svc4 as any).prisma.position.findMany = jest.fn(async () => [
      {
        id: 'pos-t4',
        venue: 'PAPER',
        side: 'LONG',
        status: 'OPEN',
        isSimulated: false,
        entryPrice: { toString: () => '90000' },
        stopLoss: { toString: () => '95000' },
        openedAt: new Date(t0),
        stopEvents: [
          { stopLoss: { toString: () => '88000' }, effectiveFrom: new Date(t0), stopClientOrderId: 'sl_t4_S' },
          { stopLoss: { toString: () => '95000' }, effectiveFrom: new Date(t1), stopClientOrderId: 'tsl_t4_95000_S' },
        ],
      },
    ]);
    const bar1000Sec = Math.floor(Date.UTC(2026, 11, 8, 10, 0, 0) / 1000);
    const bar1001Sec = Math.floor(Date.UTC(2026, 11, 8, 10, 1, 0) / 1000);
    (svc4 as any).market.get1mKlinesSince = jest.fn(async () => [
      { time: bar1000Sec, open: 96000, high: 96200, low: 91000, close: 95500, volume: 1 },
    ]);
    const close4 = jest.spyOn(svc4, 'closePosition').mockResolvedValue(null);
    expect(await svc4.reconcileMissedStops()).toBe(0);
    expect(close4).not.toHaveBeenCalled();

    // Test 4 Positive Control: bar 10:01 with low 91k -> closes at 95k stop
    (svc4 as any).market.get1mKlinesSince = jest.fn(async () => [
      { time: bar1000Sec, open: 96000, high: 96200, low: 91000, close: 95500, volume: 1 },
      { time: bar1001Sec, open: 95500, high: 95600, low: 91000, close: 92000, volume: 1 },
    ]);
    expect(await svc4.reconcileMissedStops()).toBe(1);
    expect(close4).toHaveBeenCalledWith('pos-t4', 'STOP_LOSS', '95000.00', {
      closedAt: new Date(bar1001Sec * 1000),
    });
  });

  it('writes position_stop_events in the same tx when opening a MANUAL position (P0-1)', async () => {
    const stopEventCreates: any[] = [];
    const { svc } = makeTradingMock({
      costModel: 'BINANCE_SPOT',
      botBalanceThb: { toString: () => '5000' },
    });
    (svc as any).market.getLatest = jest.fn(() => ({
      symbol: 'BTCUSDT',
      bestBid: '90000.00',
      bestAsk: '90001.00',
      hasBook: true,
      usdThb: '34.00',
      updatedAt: new Date().toISOString(),
    }));
    const origTx = (svc as any).prisma.$transaction;
    (svc as any).prisma.$transaction = jest.fn(async (fn: any) =>
      origTx(async (tx: any) => {
        tx.positionStopEvent = {
          create: jest.fn(async ({ data }: any) => {
            stopEventCreates.push(data);
            return data;
          }),
        };
        return fn(tx);
      }),
    );

    await svc.openPosition({ side: 'LONG', stopLoss: '88000', riskThb: '50' } as any);
    expect(stopEventCreates).toHaveLength(1);
    expect(stopEventCreates[0].stopLoss.toFixed(2)).toBe('88000.00');
    expect(stopEventCreates[0].stopClientOrderId).toMatch(/^sl_/);
  });

  it('coalesces overlapping runRecoveryCycle() calls to exactly 1 rerun and releases mutex when a serialized op rejects (P0-1)', async () => {
    const { svc } = makeTradingMock();
    let releaseFirst!: () => void;
    let calls = 0;

    jest.spyOn(svc, 'reconcileMissedStops').mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
      }
      return 0;
    });
    jest.spyOn(svc, 'reconcileExchangeState').mockResolvedValue({ ok: true } as any);

    const p1 = svc.runRecoveryCycle();
    await new Promise((r) => setTimeout(r, 5));
    // Two overlapping reconnects during in-flight recovery -> must coalesce to 1 rerun (total 2)
    await svc.runRecoveryCycle();
    await svc.runRecoveryCycle();
    releaseFirst();
    await p1;
    expect(calls).toBe(2);

    // Hung/timed-out operation inside runSerialized must release mutex for next caller
    await expect(
      (svc as any).runSerialized(async () => {
        throw new Error('Request timeout after 8000ms');
      }),
    ).rejects.toThrow('Request timeout');
    const nextRes = await (svc as any).runSerialized(async () => 'unlocked');
    expect(nextRes).toBe('unlocked');
  });

  it('evaluates multiple ratchets inside a single downtime gap with positive and negative controls (P0-1)', async () => {
    const t0 = Date.UTC(2026, 11, 8, 10, 0, 0);
    const t1 = Date.UTC(2026, 11, 8, 10, 10, 0);
    const t2 = Date.UTC(2026, 11, 8, 10, 20, 0);
    const events = [
      { stopLoss: { toString: () => '88000' }, effectiveFrom: new Date(t0), stopClientOrderId: 'sl_m_S' },
      { stopLoss: { toString: () => '91000' }, effectiveFrom: new Date(t1), stopClientOrderId: 'tsl_m_91000_S' },
      { stopLoss: { toString: () => '95000' }, effectiveFrom: new Date(t2), stopClientOrderId: 'tsl_m_95000_S' },
    ];

    const { svc } = makeTradingMock();
    (svc as any).prisma.runtimeState = {
      findUnique: jest.fn(async () => ({ key: 'last_processed_tick_at', at: new Date(t0) })),
      upsert: jest.fn(async () => ({})),
    };
    (svc as any).prisma.position.findMany = jest.fn(async () => [
      {
        id: 'pos-multi',
        venue: 'PAPER',
        side: 'LONG',
        status: 'OPEN',
        isSimulated: false,
        entryPrice: { toString: () => '90000' },
        stopLoss: { toString: () => '95000' },
        openedAt: new Date(t0),
        stopEvents: events,
      },
    ]);
    const closeSpy = jest.spyOn(svc, 'closePosition').mockResolvedValue(null);

    // Negative control: every bar stays above its interval stop (89k > 88k, 92k > 91k, 96k > 95k)
    (svc as any).market.get1mKlinesSince = jest.fn(async () => [
      { time: Math.floor((t0 + 60_000) / 1000), open: 89500, high: 90000, low: 89000, close: 89800, volume: 1 },
      { time: Math.floor((t1 + 60_000) / 1000), open: 92500, high: 93000, low: 92000, close: 92800, volume: 1 },
      { time: Math.floor((t2 + 60_000) / 1000), open: 96500, high: 97000, low: 96000, close: 96800, volume: 1 },
    ]);
    expect(await svc.reconcileMissedStops()).toBe(0);
    expect(closeSpy).not.toHaveBeenCalled();

    // Positive control: bar between T1 and T2 dips to 90.5k (< 91k) -> closes at 91000.00
    (svc as any).market.get1mKlinesSince = jest.fn(async () => [
      { time: Math.floor((t0 + 60_000) / 1000), open: 89500, high: 90000, low: 89000, close: 89800, volume: 1 },
      { time: Math.floor((t1 + 60_000) / 1000), open: 92000, high: 92100, low: 90500, close: 90800, volume: 1 },
    ]);
    expect(await svc.reconcileMissedStops()).toBe(1);
    expect(closeSpy).toHaveBeenCalledWith('pos-multi', 'STOP_LOSS', '91000.00', {
      closedAt: new Date(Math.floor((t1 + 60_000) / 1000) * 1000),
    });
  });

  it('advances tick watermark from happy path (>=30s), blocks on position.findMany throw, uses gapGen counter, and enforces monotonic watermark (#3)', async () => {
    const { svc } = makeTradingMock();
    let storedWatermark = new Date(Date.UTC(2026, 11, 8, 10, 0, 0));
    const upsertCalls: Date[] = [];

    (svc as any).prisma.runtimeState = {
      findUnique: jest.fn(async () => ({ key: 'last_processed_tick_at', at: storedWatermark })),
      upsert: jest.fn(async ({ create }: any) => {
        upsertCalls.push(create.at);
        storedWatermark = create.at;
        return { key: 'last_processed_tick_at', at: create.at };
      }),
    };
    (svc as any).prisma.position.findMany = jest.fn(async () => []);
    (svc as any).prisma.shadowTrade = { findMany: jest.fn(async () => []) };

    const t1 = storedWatermark.getTime() + 60_000;
    const t2 = t1 + 40_000;
    jest.useFakeTimers().setSystemTime(t1);
    await svc.handleLiveTick({
      symbol: 'BTCUSDT',
      price: '95000',
      bestBid: '94999',
      bestAsk: '95001',
      spreadUsd: '2',
      spreadBps: '0.2',
      hasBook: true,
      usdThb: '34',
      updatedAt: new Date(t1).toISOString(),
    } as any);
    jest.setSystemTime(t2);
    await svc.handleLiveTick({
      symbol: 'BTCUSDT',
      price: '95050',
      bestBid: '95049',
      bestAsk: '95051',
      spreadUsd: '2',
      spreadBps: '0.2',
      hasBook: true,
      usdThb: '34',
      updatedAt: new Date(t2).toISOString(),
    } as any);
    // Positive control: happy-path ticks advance watermark!
    expect(upsertCalls.length).toBeGreaterThanOrEqual(1);
    expect(upsertCalls[upsertCalls.length - 1].getTime()).toBe(t2);

    // position.findMany throws -> must NOT advance watermark.
    // Keep fake time at the tick's own timestamp: with real timers this tick would be
    // dropped as stale before findMany runs, and the assertion would pass vacuously (reviews#3).
    upsertCalls.length = 0;
    const throwingFindMany = jest.fn(async () => {
      throw new Error('DB blip');
    });
    (svc as any).prisma.position.findMany = throwingFindMany;
    jest.setSystemTime(t2 + 40_000);
    await svc.handleLiveTick({
      symbol: 'BTCUSDT',
      price: '95100',
      bestBid: '95099',
      bestAsk: '95101',
      spreadUsd: '2',
      spreadBps: '0.2',
      hasBook: true,
      usdThb: '34',
      updatedAt: new Date(t2 + 40_000).toISOString(),
    } as any);
    jest.useRealTimers();
    // Reachability control: the tick was evaluated (not dropped as stale) and hit the failing read.
    expect(throwingFindMany).toHaveBeenCalled();
    expect(upsertCalls).toHaveLength(0);

    // Monotonic watermark: older t1 < storedWatermark (t2) must NOT overwrite
    await (svc as any).writeWatermark(new Date(t1));
    expect(storedWatermark.getTime()).toBe(t2);

    // Generation counter race: markGapPending() arrives while reconcile A is in-flight -> A must NOT clear gapPending
    let releaseFindMany!: (rows: any[]) => void;
    (svc as any).prisma.position.findMany = jest.fn(
      () => new Promise<any[]>((r) => { releaseFindMany = r; }),
    );
    (svc as any).markGapPending();
    const recA = svc.reconcileMissedStops();
    await new Promise((r) => setTimeout(r, 5));
    (svc as any).markGapPending(); // new gap arrives mid-flight!
    releaseFindMany([]);
    await recA;
    expect((svc as any).gapPending).toBe(true);

    // Rerun B completes with no newer gap -> clears gapPending
    (svc as any).prisma.position.findMany = jest.fn(async () => []);
    await svc.reconcileMissedStops();
    expect((svc as any).gapPending).toBe(false);
    svc.onModuleDestroy();
  });

  it('keeps gapPending=true and schedules runRecoveryCycle retry when writeWatermark throws, and clears on retry (#4)', async () => {
    const { svc } = makeTradingMock();
    (svc as any).prisma.position.findMany = jest.fn(async () => []);
    (svc as any).prisma.runtimeState = {
      findUnique: jest.fn(async () => null),
      upsert: jest
        .fn()
        .mockRejectedValueOnce(new Error('DB write timeout'))
        .mockResolvedValue({}),
    };
    const exSpy = jest.spyOn(svc, 'reconcileExchangeState').mockResolvedValue({ ok: true } as any);

    await svc.reconcileMissedStops();
    expect((svc as any).gapPending).toBe(true);
    expect((svc as any).reconcileRetryTimer).not.toBeNull();

    // Verify retry calls runRecoveryCycle -> reconcileExchangeState & clears gapPending
    await svc.runRecoveryCycle();
    expect((svc as any).gapPending).toBe(false);
    expect(exSpy).toHaveBeenCalled();

    // Control: upsert succeeds on first run -> no retry timer scheduled
    expect((svc as any).reconcileRetryTimer).toBeNull();
    svc.onModuleDestroy();
  });

  it('fails loudly when positionStopEvent.create throws in create tx and ratchet tx (#6)', async () => {
    const { svc } = makeTradingMock({
      costModel: 'BINANCE_SPOT',
      botBalanceThb: { toString: () => '5000' },
    });
    const origTx = (svc as any).prisma.$transaction;
    (svc as any).prisma.$transaction = jest.fn(async (fn: any) =>
      origTx(async (tx: any) => {
        tx.positionStopEvent = {
          create: jest.fn(async () => {
            throw new Error('stop_events insert failed');
          }),
        };
        return fn(tx);
      }),
    );

    await expect(
      svc.openBotPosition({
        rule: 'TURTLE_H4',
        side: 'LONG',
        entryPrice: '90000',
        slDistanceUsd: 2000,
        setupTag: 'Fail loud',
        entryNote: 'test',
      }),
    ).rejects.toThrow('stop_events insert failed');
  });

  it('ratchet: positionStopEvent.create failure rolls back the stop move and rejects; no TRAIL alert (#6)', async () => {
    const { svc } = makeTradingMock();
    // Committed state + a tiny tx emulation: writes inside $transaction are staged and only
    // committed when the callback resolves, like Postgres. A stop event written outside the
    // tx (or a swallowed create error) would leave the stop moved with no history row.
    const committed = {
      id: 'pos-r6',
      venue: 'PAPER',
      rule: 'TURTLE_H4',
      side: 'LONG',
      status: 'OPEN',
      isSimulated: false,
      trailLocked: false,
      entryPrice: { toString: () => '90000' },
      stopLoss: { toString: () => '88000' } as { toString(): string },
      initialStopLoss: { toString: () => '88000' },
      openedAt: new Date(Date.UTC(2026, 11, 8, 9, 0, 0)),
    };
    (svc as any).prisma.position.findMany = jest.fn(async () => [{ ...committed }]);
    const createStopEvent = jest.fn(async () => {
      throw new Error('stop_events insert failed');
    });
    (svc as any).prisma.$transaction = jest.fn(async (fn: any) => {
      let staged: { toString(): string } | null = null;
      const tx = {
        position: {
          updateMany: jest.fn(async ({ data }: any) => {
            staged = data.stopLoss;
            return { count: 1 };
          }),
        },
        positionStopEvent: { create: createStopEvent },
      };
      const out = await fn(tx);
      if (staged) committed.stopLoss = staged;
      return out;
    });
    const alertSpy = jest.spyOn(svc as any, 'dispatchAlert').mockResolvedValue(undefined);

    // Donchian low 10 = 89,000 > current stop 88,000 -> the ratchet wants to move the stop up.
    await expect(svc.ratchetTrailingStops(96_000, 89_000)).rejects.toThrow('stop_events insert failed');

    expect(createStopEvent).toHaveBeenCalledTimes(1); // reachability: the move was attempted
    expect(committed.stopLoss.toString()).toBe('88000'); // rolled back with the failed history write
    expect(alertSpy).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ event: 'TRAIL_LOCKED' }));
    svc.onModuleDestroy();
  });

  it('runSerialized warns when an operation held the lock longer than 60s, and not below it (reviews#5)', async () => {
    const { svc } = makeTradingMock();
    const warnSpy = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    jest.useFakeTimers().setSystemTime(Date.UTC(2026, 11, 8, 10, 0, 0));
    try {
      const hold = (ms: number) =>
        (svc as any).runSerialized(async () => {
          jest.setSystemTime(Date.now() + ms); // the operation "takes" ms while holding the lock
          return 'done';
        });

      await expect(hold(59_000)).resolves.toBe('done');
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('Serialized operation took'));

      await expect(hold(61_000)).resolves.toBe('done');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Serialized operation took 61000ms'));
    } finally {
      jest.useRealTimers();
      svc.onModuleDestroy();
    }
  });

  it('PAPER replay with NO stop-event history never falls back to the current (trailed) stop from openedAt (#6)', async () => {
    const t0 = Date.UTC(2026, 11, 8, 9, 50, 0);
    const { svc } = makeTradingMock();
    (svc as any).prisma.runtimeState = {
      findUnique: jest.fn(async () => ({ key: 'last_processed_tick_at', at: new Date(t0) })),
      upsert: jest.fn(async () => ({})),
    };
    (svc as any).prisma.position.findMany = jest.fn(async () => [
      {
        id: 'pos-nohist',
        venue: 'PAPER',
        side: 'LONG',
        status: 'OPEN',
        isSimulated: false,
        entryPrice: { toString: () => '90000' },
        stopLoss: { toString: () => '95000' }, // trailed up from 88,000; history rows missing
        openedAt: new Date(t0),
      },
    ]);
    const historyRead = jest.fn(async () => []);
    (svc as any).prisma.positionStopEvent = { findMany: historyRead };
    // An old bar below the CURRENT stop (95k) but above the initial stop (88k).
    (svc as any).market.get1mKlinesSince = jest.fn(async () => [
      { time: Math.floor((t0 + 60_000) / 1000), open: 89900, high: 90000, low: 89500, close: 89800, volume: 1 },
    ]);
    const closeSpy = jest.spyOn(svc, 'closePosition').mockResolvedValue(null);
    const errSpy = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);

    expect(await svc.reconcileMissedStops()).toBe(0);

    expect(historyRead).toHaveBeenCalled(); // reachability: the replay looked for history
    expect(closeSpy).not.toHaveBeenCalled(); // no retroactive close at a stop that did not exist then
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('pos-nohist'));
    svc.onModuleDestroy();
  });
});

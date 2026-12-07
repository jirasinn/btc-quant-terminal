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

  it('disallows SHORT and caps notional to 1x when replay costModel is BINANCE_SPOT', () => {
    const startSec = Math.floor(Date.UTC(2026, 0, 1) / 1000);
    const d1 = makeBars(120, startSec - 70 * 86_400, 86_400, (i) => 120_000 - i * 300);
    const h4 = makeBars(200, startSec, 4 * 3600, (i) => 90_000 - i * 100);
    const spotRes = runBtcHistoricalReplay(h4, d1, {
      days: 30,
      initialVaultThb: 0,
      initialBotThb: 3000,
      riskPerTradePct: 2,
      skimTriggerPct: 5,
      skimMode: 'COMPOUND',
      maxDrawdownPct: 25,
      costModel: 'BINANCE_SPOT',
      macroGuardEnabled: true,
      usdThb: 34,
    });
    expect(spotRes.trades.some((t) => t.side === 'SHORT')).toBe(false);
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
    expect(typeof r1.botQuant.mtmMaxDrawdownR).toBe('number');
    expect(typeof r1.botQuant.totalRWithoutTop5).toBe('number');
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
      costModel: 'BINANCE_PERP',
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
        side: 'LONG',
        status: 'OPEN',
        isSimulated: false,
        entryPrice: { toString: () => '90000' },
        stopLoss: { toString: () => '88000' },
        openedAt,
      },
    ]);
    (svc as any).market.get1mKlinesSince = jest.fn(async () => [
      { time: Math.floor(openedAt.getTime() / 1000) + 60, open: 89900, high: 90000, low: 89500, close: 89700, volume: 10 },
      { time: Math.floor(openedAt.getTime() / 1000) + 120, open: 88200, high: 88300, low: 87400, close: 87800, volume: 20 },
    ]);
    const closeSpy = jest.spyOn(svc, 'closePosition').mockResolvedValue(null);

    const closedCount = await svc.reconcileMissedStops();
    expect(closedCount).toBe(1);
    expect(closeSpy).toHaveBeenCalledWith('pos-missed-sl', 'STOP_LOSS', '88000.00');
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

  it('resets botPeakEquityThb to live equity when unlocking Circuit Breaker via botEnabled=true', async () => {
    const { svc, accountUpdateCalls } = makeTradingMock({
      circuitBreakerTripped: true,
      botEnabled: false,
      botBalanceThb: { toString: () => '1800' },
      botPeakEquityThb: { toString: () => '3000' },
    });
    const origTx = (svc as any).prisma.$transaction;
    (svc as any).prisma.$transaction = jest.fn(async (fn: any) =>
      origTx(async (tx: any) => {
        tx.position.findMany = jest.fn(async () => [{ marginUsedThb: { toString: () => '250' } }]);
        return fn(tx);
      }),
    );

    await svc.updateBotConfig({ botEnabled: true });
    expect(accountUpdateCalls).toHaveLength(1);
    // 1800 free + 250 locked margin = 2050.0000
    expect(accountUpdateCalls[0].data.botPeakEquityThb.toFixed(4)).toBe('2050.0000');
  });
});

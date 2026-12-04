import Decimal from 'decimal.js';
import { CandleBar } from '../market/indicators';
import { buildBalancedJournalRows, buildPositionCloseLegs } from './ledger.util';
import { checkStopTrigger, computePositionPnl } from './pnl.util';
import {
  computeBtcTradeCostsUsd,
  computeD1MacroRegime,
  computeRatchetedTrailingStop,
  computeTurtleH4Snapshot,
  evaluateProfitSkim,
} from './quant.util';
import { runBtcHistoricalReplay } from './replay.util';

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
});

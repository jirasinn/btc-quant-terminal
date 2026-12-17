/**
 * Unit tests for the money / ledger / risk helpers added for
 * jirasinn/btc-quant-terminal-reviews#52 reviews#53 reviews#62 reviews#63 reviews#70 reviews#71.
 */
import Decimal from 'decimal.js';
import {
  conservativeNetBuyQty,
  evaluateUsdtCashDrift,
  fillsFromMyTrades,
  SpotOrderExecutionResult,
} from './execution.adapter';
import {
  applyEstimatedBuyFee,
  bookingFxForPosition,
  computeEntryRiskThb,
  computeExchangeEntryBooking,
  computeSinceStartDrawdownR,
  evaluateLedgerInvariants,
} from './trading.service';

const fill = (over: Partial<SpotOrderExecutionResult> = {}): SpotOrderExecutionResult => ({
  mode: 'BINANCE_TESTNET',
  exchangeOrderId: '1',
  clientOrderId: 'eb_1',
  status: 'FILLED',
  executedQtyBtc: '0.00150',
  netReceivedQtyBtc: '0.00149',
  avgFillPriceUsd: '95000.00',
  cumQuoteUsd: '142.50000000',
  commissionUsd: '0.142500',
  commission: '0.00000150',
  commissionAsset: 'BTC',
  commissionBtc: '0.00000150',
  signalPriceUsd: '95000.00',
  slippageBps: '0.00',
  latencyMs: 1,
  rawFillsCount: 1,
  executedAt: new Date().toISOString(),
  ...over,
});

describe('computeEntryRiskThb (#62)', () => {
  const base = { equityThb: new Decimal('10000'), riskPerTradePct: new Decimal('1') };

  it('caps a MANUAL request above 1R and reports the requested amount', () => {
    const r = computeEntryRiskThb({ ...base, rule: 'MANUAL', explicitRiskThb: '900' });
    expect(r.riskThb.toFixed(2)).toBe('100.00');
    expect(r.cappedFromThb?.toFixed(2)).toBe('900.00');
  });

  it('keeps a MANUAL request below 1R as is, without a 1 THB floor', () => {
    expect(computeEntryRiskThb({ ...base, rule: 'MANUAL', explicitRiskThb: '40' }).riskThb.toFixed(2)).toBe('40.00');
    const tiny = computeEntryRiskThb({ equityThb: new Decimal('50'), riskPerTradePct: new Decimal('1'), rule: 'MANUAL' });
    expect(tiny.riskThb.toFixed(2)).toBe('0.50');
  });

  it('never goes negative on negative equity', () => {
    const r = computeEntryRiskThb({ equityThb: new Decimal('-5'), riskPerTradePct: new Decimal('1'), rule: 'TURTLE_H4' });
    expect(r.riskThb.toFixed(2)).toBe('0.00');
  });
});

describe('computeExchangeEntryBooking (#52)', () => {
  it('splits the USDT spent into margin (net BTC), fee and dust', () => {
    const b = computeExchangeEntryBooking(fill(), new Decimal('34'));
    expect(b.spentThb.toFixed(4)).toBe('4845.0000');
    expect(b.entryFeeUsd.toFixed(6)).toBe('0.142500');
    expect(b.feeThb.toFixed(4)).toBe('4.8450');
    expect(b.dustBtc.toFixed(8)).toBe('0.00000850');
    expect(b.dustThb.toFixed(4)).toBe('27.4550');
    expect(b.marginThb.toFixed(4)).toBe('4812.7000');
    expect(b.marginThb.plus(b.feeThb).plus(b.dustThb).toFixed(4)).toBe(b.spentThb.toFixed(4));
  });

  it('a USDT commission is paid on top of cumQuote; a BNB commission has no USD value and no dust', () => {
    const usdt = computeExchangeEntryBooking(
      fill({ commission: '0.14250000', commissionAsset: 'USDT', commissionBtc: '0.00000000', netReceivedQtyBtc: '0.00150' }),
      new Decimal('34'),
    );
    expect(usdt.spentThb.toFixed(4)).toBe(new Decimal('142.6425').mul(34).toDecimalPlaces(4).toFixed(4));
    expect(usdt.dustBtc.toFixed(8)).toBe('0.00000000');
    const bnb = computeExchangeEntryBooking(
      fill({ commission: '0.00030000', commissionAsset: 'BNB', commissionBtc: '0.00000000', netReceivedQtyBtc: '0.00150' }),
      new Decimal('34'),
    );
    expect(bnb.entryFeeUsd.toFixed(6)).toBe('0.000000');
    expect(bnb.marginThb.toFixed(4)).toBe('4845.0000');
  });
});

describe('bookingFxForPosition (#70)', () => {
  it('uses the entry FX and falls back to the current rate only without one', () => {
    expect(bookingFxForPosition({ fxRateAtEntry: new Decimal('34') }, new Decimal('36')).toFixed(2)).toBe('34.00');
    expect(bookingFxForPosition({ fxRateAtEntry: null }, new Decimal('36')).toFixed(2)).toBe('36.00');
    expect(bookingFxForPosition({ fxRateAtEntry: '0' }, new Decimal('36')).toFixed(2)).toBe('36.00');
  });
});

describe('conservative fallback for BUYs without a known commission (#52)', () => {
  it('conservativeNetBuyQty deducts the taker fee and floors to the 0.00001 step', () => {
    expect(conservativeNetBuyQty('0.00150')).toBe('0.00149');
    expect(conservativeNetBuyQty('0.01000')).toBe('0.00999');
    expect(conservativeNetBuyQty('0')).toBe('0.00000');
  });

  it('applyEstimatedBuyFee books the modelled BTC fee and the conservative net', () => {
    const r = applyEstimatedBuyFee(fill({ netReceivedQtyBtc: '0.00150', commissionBtc: '0.00000000', commission: undefined, commissionAsset: null }));
    expect(r.netReceivedQtyBtc).toBe('0.00149');
    expect(r.commissionBtc).toBe('0.00000150');
    expect(r.commissionUsd).toBe('0.142500');
  });

  it('fillsFromMyTrades maps trade rows to fills', () => {
    expect(
      fillsFromMyTrades([
        { id: 1, orderId: 7, price: '95000', qty: '0.001', quoteQty: '95', commission: '0.000001', commissionAsset: 'BTC', isBuyer: true },
      ]),
    ).toEqual([{ price: '95000', qty: '0.001', commission: '0.000001', commissionAsset: 'BTC' }]);
  });
});

describe('evaluateUsdtCashDrift (#53)', () => {
  const at = (free: string, ledgerThb: string) =>
    evaluateUsdtCashDrift({
      exchangeFreeUsdt: new Decimal(free),
      exchangeLockedUsdt: new Decimal('0'),
      ledgerBotFreeThb: new Decimal(ledgerThb),
      usdThb: new Decimal('34'),
    });

  it('flags only a deficit beyond max($1, 3% of the ledger amount)', () => {
    expect(at('96', '3400').deficit).toBe(true); // ledger $100, tolerance $3, drift -$4
    expect(at('98', '3400').deficit).toBe(false); // drift -$2 within tolerance
    expect(at('5000', '3400').deficit).toBe(false); // surplus is not a finding
    const r = at('96', '3400');
    expect(r.toleranceUsdt).toBe('3.00');
    expect(r.driftUsdt).toBe('-4.00');
    expect(r.reasonTh).toBeDefined();
  });
});

describe('evaluateLedgerInvariants (#71)', () => {
  const healthy = {
    walletSums: [
      { wallet: 'BOT_FREE', sumThb: '5000' },
      { wallet: 'BOT_MARGIN', sumThb: '3000' },
      { wallet: 'VAULT', sumThb: '1000' },
      { wallet: 'EXTERNAL', sumThb: '-9000' },
    ],
    ledgerNetSumThb: '0',
    botBalanceThb: '5000',
    vaultBalanceThb: '1000',
    openMarginThb: '3000',
  };

  it('passes on a consistent ledger', () => {
    expect(evaluateLedgerInvariants(healthy).every((i) => i.ok)).toBe(true);
  });

  it('flags BOT_MARGIN that does not match open positions', () => {
    const r = evaluateLedgerInvariants({ ...healthy, openMarginThb: '2500' });
    expect(r.filter((i) => !i.ok).map((i) => i.key)).toEqual(['BOT_MARGIN_MATCHES_OPEN_POSITIONS']);
  });

  it('flags a VAULT mismatch and a non-zero journal sum', () => {
    const r = evaluateLedgerInvariants({ ...healthy, vaultBalanceThb: '900', ledgerNetSumThb: '0.0001' });
    expect(r.filter((i) => !i.ok).map((i) => i.key)).toEqual(['JOURNAL_SUM_ZERO', 'VAULT_MATCHES_ACCOUNT']);
  });
});

describe('computeSinceStartDrawdownR (#63)', () => {
  it('measures the cumulative R drawdown over every trade and the current depth', () => {
    expect(computeSinceStartDrawdownR([2, -1, -1.5, 0.5, 3, -2])).toEqual({
      closedLiveTrades: 6,
      totalR: 1,
      maxDrawdownR: 2.5,
      currentDrawdownR: 2,
    });
    expect(computeSinceStartDrawdownR([])).toEqual({ closedLiveTrades: 0, totalR: 0, maxDrawdownR: 0, currentDrawdownR: 0 });
  });
});

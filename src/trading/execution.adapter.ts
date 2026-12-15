import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomUUID } from 'crypto';
import Decimal from 'decimal.js';

export type ExecutionMode = 'PAPER' | 'BINANCE_TESTNET' | 'BINANCE_LIVE';
export type SpotOrderType = 'LIMIT_IOC' | 'MARKET';

/**
 * Thrown when Binance returns a definite 4xx rejection with an API error code
 * (order did not execute and does not need UNKNOWN spaced polling).
 */
export class ExchangeOrderRejectedError extends BadRequestException {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly binanceCode?: number,
  ) {
    super(message);
  }
}

export const DEFAULT_TESTNET_BASE_URL = 'https://testnet.binance.vision';
export const DEFAULT_LIVE_BASE_URL = 'https://api.binance.com';
export const DEFAULT_MAX_SLIPPAGE_BPS = 35; // 0.35%
export const DEFAULT_EXIT_LADDER_RETRY_BPS = 75; // 0.75% SL-anchored fallback cap
export const DEFAULT_SL_LIMIT_BUFFER_BPS = 50; // 0.50% below stopPrice for STOP_LOSS_LIMIT
const MAX_RECENT_EXECUTIONS = 25;
const BINANCE_UNKNOWN_EXECUTION_CODES = new Set([-1006, -1007]);

export interface PlaceSpotOrderRequest {
  symbol: string;
  side: 'BUY' | 'SELL';
  quantityBtc: string;
  signalPriceUsd: string;
  referenceBookPriceUsd: string;
  clientOrderId: string;
  maxSlippageBps?: number;
  orderType?: SpotOrderType;
  limitPriceOverrideUsd?: string;
}

export interface SpotOrderExecutionResult {
  mode: ExecutionMode;
  exchangeOrderId: string | null;
  clientOrderId: string;
  status: 'FILLED' | 'PARTIALLY_FILLED' | 'EXPIRED' | 'REJECTED';
  executedQtyBtc: string;
  netReceivedQtyBtc: string;
  avgFillPriceUsd: string;
  cumQuoteUsd?: string;
  commissionUsd: string;
  commission?: string;
  commissionAsset?: string | null;
  /** BTC deducted as commission across all fills (BUY side). */
  commissionBtc?: string;
  requestedLimitPriceUsd?: string | null;
  signalPriceUsd: string;
  slippageBps: string;
  latencyMs: number;
  rawFillsCount: number;
  executedAt: string;
  rejectReason?: string;
}

export interface BinanceSpotFillRaw {
  price: string;
  qty: string;
  commission: string;
  commissionAsset: string;
}

export interface BinanceSpotOrderRaw {
  symbol: string;
  orderId: number | string;
  clientOrderId: string;
  transactTime?: number;
  updateTime?: number;
  price?: string;
  stopPrice?: string;
  origQty: string;
  executedQty: string;
  cummulativeQuoteQty?: string;
  status: string;
  type?: string;
  side?: string;
  fills?: BinanceSpotFillRaw[];
}

export interface ExchangeBalanceEntry {
  asset: string;
  free: string;
  locked: string;
}

export interface PlaceStopLossRequest {
  symbol: string;
  quantityBtc: string;
  stopPriceUsd: string;
  clientOrderId: string;
  limitBufferBps?: number;
}

export interface StopLossOrderResult {
  mode: ExecutionMode;
  exchangeOrderId: string | null;
  clientOrderId: string;
  stopPriceUsd: string;
  limitPriceUsd: string;
  status: string;
}

export interface OpenExchangeOrder {
  orderId: string;
  clientOrderId: string;
  symbol: string;
  side: string;
  type: string;
  origQty: string;
  price: string;
  stopPrice: string;
  status: string;
}

export type QueryOrderResult =
  | { kind: 'found'; order: BinanceSpotOrderRaw }
  | { kind: 'not_found' };

export interface ReconciliationReport {
  mode: ExecutionMode;
  checkedAt: string;
  ok: boolean;
  skipped?: boolean;
  localOpenQtyBtc: string;
  exchangeFreeBtc: string;
  exchangeLockedBtc: string;
  exchangeTotalBtc: string;
  driftBtc: string;
  openOrdersCount: number;
  slCoveredQtyBtc: string;
  exchangeFreeUsdt?: string;
  missingStopOrder: boolean;
  reasonTh?: string;
  /** USDT cash check (reviews#53). Informational + alert only; never part of `ok` (see evaluateUsdtCashDrift). */
  usdt?: UsdtCashDrift;
}

export interface BinanceMyTradeRaw {
  id?: number | string;
  orderId?: number | string;
  price: string;
  qty: string;
  quoteQty?: string;
  commission: string;
  commissionAsset: string;
  isBuyer?: boolean;
}

export interface UsdtCashDrift {
  checked: boolean;
  exchangeTotalUsdt: string;
  ledgerBotFreeUsdt: string;
  driftUsdt: string;
  toleranceUsdt: string;
  deficit: boolean;
  reasonTh?: string;
}

/** Binance Spot BTCUSDT LOT_SIZE stepSize. */
export const SPOT_BTC_STEP = '0.00001';
/** Spot taker commission used ONLY when the real commission of a BUY cannot be fetched. */
export const SPOT_TAKER_FEE_RATE = '0.001';

/**
 * Net BTC to book for a BUY whose real commission is unknown (GET /api/v3/order has no fills
 * and GET /api/v3/myTrades failed). Assumes the taker fee was charged in BTC and floors to the
 * step, so the stop and the exit never try to sell more than the account holds.
 */
export function conservativeNetBuyQty(executedQtyBtc: Decimal | string): string {
  const exec = new Decimal(executedQtyBtc);
  if (exec.lte(0)) return '0.00000';
  return exec
    .mul(new Decimal(1).minus(SPOT_TAKER_FEE_RATE))
    .div(SPOT_BTC_STEP)
    .toDecimalPlaces(0, Decimal.ROUND_DOWN)
    .mul(SPOT_BTC_STEP)
    .toFixed(5);
}

/** Maps GET /api/v3/myTrades rows of one order to the `fills[]` shape of a FULL order response. */
export function fillsFromMyTrades(trades: BinanceMyTradeRaw[]): BinanceSpotFillRaw[] {
  return trades.map((t) => ({
    price: t.price,
    qty: t.qty,
    commission: t.commission,
    commissionAsset: t.commissionAsset,
  }));
}

/**
 * Compares the bot's free cash in the ledger (THB converted at the current FX) with the USDT
 * held on the exchange. Only a DEFICIT is a finding: a surplus is expected (testnet faucet,
 * owner funds, vault money that was never withdrawn). The ledger is THB at historical FX
 * (reviews#70), so an FX move alone can open a gap; the tolerance absorbs `fxBandPct` of the
 * ledger amount for that reason and the result is alert-only.
 */
export function evaluateUsdtCashDrift(params: {
  exchangeFreeUsdt: Decimal;
  exchangeLockedUsdt: Decimal;
  ledgerBotFreeThb: Decimal;
  usdThb: Decimal;
  minToleranceUsdt?: Decimal;
  fxBandPct?: Decimal;
}): UsdtCashDrift {
  const exchangeTotal = params.exchangeFreeUsdt.plus(params.exchangeLockedUsdt);
  const ledgerUsdt = params.usdThb.gt(0) ? params.ledgerBotFreeThb.div(params.usdThb) : new Decimal(0);
  const drift = exchangeTotal.minus(ledgerUsdt);
  const tol = Decimal.max(
    params.minToleranceUsdt ?? new Decimal(1),
    Decimal.max(0, ledgerUsdt).mul(params.fxBandPct ?? new Decimal(3)).div(100),
  );
  const deficit = drift.lt(tol.neg());
  return {
    checked: true,
    exchangeTotalUsdt: exchangeTotal.toFixed(2),
    ledgerBotFreeUsdt: ledgerUsdt.toFixed(2),
    driftUsdt: drift.toFixed(2),
    toleranceUsdt: tol.toFixed(2),
    deficit,
    ...(deficit
      ? {
          reasonTh: `USDT บน Binance ($${exchangeTotal.toFixed(2)}) น้อยกว่าเงินว่างของบอทในสมุดบัญชี ($${ledgerUsdt.toFixed(2)} ที่ FX ${params.usdThb.toFixed(2)}) อยู่ $${drift.abs().toFixed(2)}`,
        }
      : {}),
  };
}

export interface ExecutionAdapterStatus {
  mode: ExecutionMode;
  baseUrl: string;
  configured: boolean;
  liveArmed: boolean;
  maxSlippageBps: number;
  orderType: SpotOrderType;
  recentExecutions: SpotOrderExecutionResult[];
  lastReconciliation: ReconciliationReport | null;
}

/**
 * Builds a Binance-safe clientOrderId (<= 36 chars, `[a-zA-Z0-9_-]`) as a lookup key
 * for `GET /api/v3/order?origClientOrderId=...`. Binance allows reusing a `newClientOrderId`
 * only when the previous order with that id is filled, so this key alone does NOT prevent duplicate orders on retries.
 */
export function buildDeterministicClientOrderId(
  prefix: string,
  tag: string,
  side: 'BUY' | 'SELL',
): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 6) || 'ord';
  const cleanTag = tag.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || '0';
  const sideCode = side === 'BUY' ? 'B' : 'S';
  return `${cleanPrefix}_${cleanTag}_${sideCode}`.slice(0, 36);
}

/**
 * Generates a globally unique Binance-safe clientOrderId (<= 36 chars) for each order intent
 * so every attempt has its own independent lookup key regardless of price, qty, or attempt count.
 */
export function buildUniqueIntentClientOrderId(prefix: string, side: 'BUY' | 'SELL'): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 6) || 'ord';
  const token = randomUUID().replace(/-/g, '').slice(0, 20);
  const sideCode = side === 'BUY' ? 'B' : 'S';
  return `${cleanPrefix}_${token}_${sideCode}`.slice(0, 36);
}

/** Returns true if an open exchange order is a protective stop (SL / TSL / RSL / OSL) that must NOT be canceled by /kill. */
export function isProtectiveOrder(o: OpenExchangeOrder): boolean {
  const cid = (o.clientOrderId || '').trim();
  if (/^(sl_|tsl_|rsl_|osl_)/.test(cid)) return true;
  const side = (o.side || '').toUpperCase();
  const type = (o.type || '').toUpperCase();
  return side === 'SELL' && (type === 'STOP_LOSS' || type === 'STOP_LOSS_LIMIT');
}

/** Signs a Binance REST query string using HMAC-SHA256 hex digest. */
export function signBinanceQuery(queryString: string, apiSecret: string): string {
  return createHmac('sha256', apiSecret).update(queryString).digest('hex');
}

/**
 * Computes a limit price for LIMIT_IOC orders bounded by maxSlippageBps:
 * - BUY:  reference * (1 + bps/10000) floored to tickSize
 * - SELL: reference * (1 - bps/10000) ceiled to tickSize
 */
export function computeLimitIocPrice(
  side: 'BUY' | 'SELL',
  referencePriceUsd: string,
  maxSlippageBps: number,
  tickSize = '0.01',
): string {
  const ref = new Decimal(referencePriceUsd);
  const tick = new Decimal(tickSize);
  const bpsRatio = new Decimal(Math.max(0, maxSlippageBps)).div(10_000);

  if (side === 'BUY') {
    const raw = ref.mul(new Decimal(1).plus(bpsRatio));
    return raw.div(tick).toDecimalPlaces(0, Decimal.ROUND_DOWN).mul(tick).toFixed(2);
  }

  const raw = ref.mul(new Decimal(1).minus(bpsRatio));
  const bounded = Decimal.max(tick, raw);
  return bounded.div(tick).toDecimalPlaces(0, Decimal.ROUND_UP).mul(tick).toFixed(2);
}

/**
 * Computes limit price for a Spot STOP_LOSS_LIMIT SELL slightly below stopPrice
 * so fast market drops still fill immediately on the exchange.
 */
export function computeStopLossLimitPrice(
  stopPriceUsd: string,
  limitBufferBps = DEFAULT_SL_LIMIT_BUFFER_BPS,
  tickSize = '0.01',
): string {
  const stop = new Decimal(stopPriceUsd);
  const tick = new Decimal(tickSize);
  const bpsRatio = new Decimal(Math.max(0, limitBufferBps)).div(10_000);
  const raw = stop.mul(new Decimal(1).minus(bpsRatio));
  const bounded = Decimal.max(tick, raw);
  return bounded.div(tick).toDecimalPlaces(0, Decimal.ROUND_DOWN).mul(tick).toFixed(2);
}

/**
 * Verifies that a Spot protective STOP_LOSS_LIMIT order still clears Binance's minNotional ($5)
 * after subtracting the SL distance and SL limit buffer, preventing -1013 NOTIONAL errors after entry.
 */
export function checkSpotStopLossMinNotional(
  quantityBtc: Decimal | string,
  stopPriceUsd: Decimal | string,
  minNotionalUsd = 5,
  limitBufferBps = DEFAULT_SL_LIMIT_BUFFER_BPS,
): { ok: boolean; slLimitPriceUsd: string; slNotionalUsd: string; reasonTh?: string } {
  const qty = new Decimal(quantityBtc);
  const stopStr = new Decimal(stopPriceUsd).toFixed(2);
  const slLimitPriceUsd = computeStopLossLimitPrice(stopStr, limitBufferBps);
  const slNotional = qty.mul(slLimitPriceUsd);
  const slNotionalUsd = slNotional.toFixed(2);

  if (slNotional.lt(minNotionalUsd)) {
    return {
      ok: false,
      slLimitPriceUsd,
      slNotionalUsd,
      reasonTh: `มูลค่า Stop-Loss บน Spot (${qty.toFixed(5)} BTC × $${slLimitPriceUsd} ≈ $${slNotionalUsd}) ต่ำกว่าขั้นต่ำ $${minNotionalUsd} — ข้ามเพื่อกัน Binance ปฏิเสธ SL (-1013 NOTIONAL)`,
    };
  }
  return { ok: true, slLimitPriceUsd, slNotionalUsd };
}

/**
 * Compares local open LONG BTC quantity against Exchange (free + locked) BTC balance
 * and verifies that any open position has a resting protective stop order on Binance.
 */
export function evaluateReconciliationDrift(params: {
  localOpenQtyBtc: Decimal;
  exchangeFreeBtc: Decimal;
  exchangeLockedBtc: Decimal;
  openOrdersCount: number;
  openOrders?: OpenExchangeOrder[];
  exchangeFreeUsdt?: string;
  toleranceBtc?: Decimal;
  baselineBtc?: Decimal;
  knownDustBtc?: Decimal;
  knownPositionSlClientIds?: Set<string> | string[];
}): Omit<ReconciliationReport, 'mode' | 'checkedAt'> {
  const tol = params.toleranceBtc ?? new Decimal('0.00001');
  const exchangeTotal = params.exchangeFreeBtc.plus(params.exchangeLockedBtc);
  const expectedExchangeBtc = params.localOpenQtyBtc
    .plus(params.knownDustBtc ?? 0)
    .plus(params.baselineBtc ?? 0);
  const drift = exchangeTotal.minus(expectedExchangeBtc);

  const knownSlSet =
    params.knownPositionSlClientIds === undefined
      ? null
      : params.knownPositionSlClientIds instanceof Set
        ? params.knownPositionSlClientIds
        : new Set(params.knownPositionSlClientIds);

  const slCoveredQty = params.openOrders
    ? params.openOrders
        .filter(
          (o) =>
            o.side.toUpperCase() === 'SELL' &&
            (o.type.toUpperCase() === 'STOP_LOSS_LIMIT' || o.type.toUpperCase() === 'STOP_LOSS') &&
            (knownSlSet === null || knownSlSet.has(o.clientOrderId)),
        )
        .reduce((sum, o) => sum.plus(o.origQty || '0'), new Decimal(0))
    : params.openOrdersCount > 0
      ? params.localOpenQtyBtc
      : new Decimal(0);

  const missingStopOrder = params.openOrders
    ? params.localOpenQtyBtc.gt(tol) && slCoveredQty.lt(params.localOpenQtyBtc.minus(tol))
    : params.localOpenQtyBtc.gt(tol) && params.openOrdersCount === 0;

  const deficit = drift.lt(tol.neg());
  const surplus = drift.gt(tol);

  const reasons: string[] = [];
  if (deficit) {
    reasons.push(
      `ยอด BTC บน Binance (${exchangeTotal.toFixed(5)}) น้อยกว่าที่คาด (${expectedExchangeBtc.toFixed(5)}) อยู่ ${drift.toFixed(5)} BTC`,
    );
  }
  if (surplus) {
    reasons.push(
      `ยอด BTC บน Binance (${exchangeTotal.toFixed(5)}) มากกว่าที่คาด (${expectedExchangeBtc.toFixed(5)}) อยู่ +${drift.toFixed(5)} BTC`,
    );
  }
  if (missingStopOrder) {
    reasons.push(
      `พบ Position เปิดอยู่ (${params.localOpenQtyBtc.toFixed(5)} BTC) แต่ Stop-Loss SELL บน Binance ครอบคลุมเพียง ${slCoveredQty.toFixed(5)} BTC`,
    );
  }

  return {
    ok: !deficit && !surplus && !missingStopOrder,
    localOpenQtyBtc: params.localOpenQtyBtc.toFixed(5),
    exchangeFreeBtc: params.exchangeFreeBtc.toFixed(5),
    exchangeLockedBtc: params.exchangeLockedBtc.toFixed(5),
    exchangeTotalBtc: exchangeTotal.toFixed(5),
    driftBtc: drift.toFixed(5),
    openOrdersCount: params.openOrders ? params.openOrders.length : params.openOrdersCount,
    slCoveredQtyBtc: slCoveredQty.toFixed(5),
    ...(params.exchangeFreeUsdt !== undefined ? { exchangeFreeUsdt: params.exchangeFreeUsdt } : {}),
    missingStopOrder,
    ...(reasons.length ? { reasonTh: reasons.join(' · ') } : {}),
  };
}

/**
 * Computes adverse slippage in bps relative to the signal price.
 * Positive values mean worse execution (BUY higher than signal, SELL lower than signal).
 */
export function checkMaxSlippage(
  side: 'BUY' | 'SELL',
  signalPriceUsd: string,
  currentBookPriceUsd: string,
  maxSlippageBps: number,
): { ok: boolean; slippageBps: string; reasonTh?: string } {
  const sig = new Decimal(signalPriceUsd);
  const book = new Decimal(currentBookPriceUsd);
  if (sig.lte(0) || book.lte(0)) {
    return { ok: false, slippageBps: '0.00', reasonTh: 'ราคาอ้างอิงไม่ถูกต้องสำหรับคำนวณ Slippage' };
  }

  const adverseBps =
    side === 'BUY'
      ? book.minus(sig).div(sig).mul(10_000)
      : sig.minus(book).div(sig).mul(10_000);

  const formatted = adverseBps.toFixed(2);
  if (adverseBps.gt(maxSlippageBps)) {
    return {
      ok: false,
      slippageBps: formatted,
      reasonTh: `ราคาวิ่งหนีสัญญาณ ${formatted} bps เกินเพดาน ${maxSlippageBps} bps — ปฏิเสธเพื่อคุม Slippage`,
    };
  }
  return { ok: true, slippageBps: formatted };
}

/**
 * Resolves the exchange fill timestamp from Binance order fields (`updateTime` from query-order
 * or `transactTime` from order-placement response), returning `undefined` when neither is present.
 */
export function resolveBinanceOrderFillDate(
  raw: Pick<BinanceSpotOrderRaw, 'updateTime' | 'transactTime'>,
): Date | undefined {
  const ts =
    typeof raw.updateTime === 'number' && Number.isFinite(raw.updateTime) && raw.updateTime > 0
      ? raw.updateTime
      : typeof raw.transactTime === 'number' && Number.isFinite(raw.transactTime) && raw.transactTime > 0
        ? raw.transactTime
        : null;
  return ts !== null ? new Date(ts) : undefined;
}

/**
 * Parses Binance Spot order response (`newOrderRespType=FULL`), computing weighted average
 * fill price across `fills[]`, USD-equivalent commission, and realized adverse slippage.
 */
export function parseBinanceSpotOrderResponse(
  raw: BinanceSpotOrderRaw,
  signalPriceUsd: string,
  side: 'BUY' | 'SELL',
  latencyMs: number,
  mode: ExecutionMode,
): SpotOrderExecutionResult {
  const executedQty = new Decimal(raw.executedQty || '0');
  const fills = Array.isArray(raw.fills) ? raw.fills : [];
  const fillDate = resolveBinanceOrderFillDate(raw);
  const executedAt = (fillDate ?? new Date()).toISOString();

  if (executedQty.lte(0)) {
    return {
      mode,
      exchangeOrderId: raw.orderId !== undefined ? String(raw.orderId) : null,
      clientOrderId: raw.clientOrderId,
      status: raw.status === 'REJECTED' ? 'REJECTED' : 'EXPIRED',
      executedQtyBtc: '0.00000',
      netReceivedQtyBtc: '0.00000',
      avgFillPriceUsd: '0.00',
      commissionUsd: '0.000000',
      signalPriceUsd: new Decimal(signalPriceUsd).toFixed(2),
      slippageBps: '0.00',
      latencyMs,
      rawFillsCount: fills.length,
      executedAt,
    };
  }

  let avgPrice = new Decimal(0);
  if (fills.length > 0) {
    let totalQuote = new Decimal(0);
    let totalQty = new Decimal(0);
    for (const f of fills) {
      const fq = new Decimal(f.qty);
      const fp = new Decimal(f.price);
      totalQuote = totalQuote.plus(fq.mul(fp));
      totalQty = totalQty.plus(fq);
    }
    avgPrice = totalQty.gt(0) ? totalQuote.div(totalQty) : new Decimal(0);
  } else if (raw.cummulativeQuoteQty && new Decimal(raw.cummulativeQuoteQty).gt(0)) {
    avgPrice = new Decimal(raw.cummulativeQuoteQty).div(executedQty);
  } else if (raw.price && new Decimal(raw.price).gt(0)) {
    avgPrice = new Decimal(raw.price);
  }

  let commissionUsd = new Decimal(0);
  let btcFeeQty = new Decimal(0);
  let rawCommission = new Decimal(0);
  let commissionAsset: string | null = null;
  for (const f of fills) {
    const comm = new Decimal(f.commission || '0');
    if (comm.lte(0)) continue;
    const asset = (f.commissionAsset || '').toUpperCase();
    if (!commissionAsset && asset) commissionAsset = asset;
    if (commissionAsset === asset) {
      rawCommission = rawCommission.plus(comm);
    }
    if (asset === 'USDT' || asset === 'USDC' || asset === 'FDUSD' || asset === 'BUSD') {
      commissionUsd = commissionUsd.plus(comm);
    } else if (asset === 'BTC') {
      btcFeeQty = btcFeeQty.plus(comm);
      commissionUsd = commissionUsd.plus(comm.mul(avgPrice));
    }
  }
  const cumQuote =
    raw.cummulativeQuoteQty && new Decimal(raw.cummulativeQuoteQty).gt(0)
      ? new Decimal(raw.cummulativeQuoteQty)
      : avgPrice.mul(executedQty);

  const netReceivedQtyBtc =
    side === 'BUY'
      ? Decimal.max(0, executedQty.minus(btcFeeQty))
          .div('0.00001')
          .toDecimalPlaces(0, Decimal.ROUND_DOWN)
          .mul('0.00001')
          .toFixed(5)
      : executedQty.toFixed(5);

  const sig = new Decimal(signalPriceUsd);
  const adverseSlippage =
    sig.gt(0) && avgPrice.gt(0)
      ? side === 'BUY'
        ? avgPrice.minus(sig).div(sig).mul(10_000)
        : sig.minus(avgPrice).div(sig).mul(10_000)
      : new Decimal(0);

  return {
    mode,
    exchangeOrderId: raw.orderId !== undefined ? String(raw.orderId) : null,
    clientOrderId: raw.clientOrderId,
    status: raw.status === 'FILLED' ? 'FILLED' : 'PARTIALLY_FILLED',
    executedQtyBtc: executedQty.toFixed(5),
    netReceivedQtyBtc,
    avgFillPriceUsd: avgPrice.toFixed(2),
    cumQuoteUsd: cumQuote.toFixed(8),
    commissionUsd: commissionUsd.toFixed(6),
    commission: rawCommission.toFixed(8),
    commissionAsset,
    commissionBtc: btcFeeQty.toFixed(8),
    signalPriceUsd: sig.toFixed(2),
    slippageBps: adverseSlippage.toFixed(2),
    latencyMs,
    rawFillsCount: fills.length,
    executedAt,
  };
}

@Injectable()
export class ExecutionAdapterService {
  private readonly logger = new Logger(ExecutionAdapterService.name);
  private readonly recentExecutions: SpotOrderExecutionResult[] = [];
  private lastReconciliation: ReconciliationReport | null = null;

  constructor(@Optional() private readonly config?: ConfigService) {}

  getMode(): ExecutionMode {
    const raw = (this.config?.get<string>('EXECUTION_MODE') ?? process.env.EXECUTION_MODE ?? 'PAPER')
      .trim()
      .toUpperCase();
    if (raw === 'BINANCE_TESTNET' || raw === 'BINANCE_LIVE') return raw;
    return 'PAPER';
  }

  isExchangeMode(): boolean {
    return this.getMode() !== 'PAPER';
  }

  getBaseUrl(): string {
    const override = (this.config?.get<string>('BINANCE_BASE_URL') ?? process.env.BINANCE_BASE_URL ?? '').trim();
    if (override) return override.replace(/\/+$/, '');
    return this.getMode() === 'BINANCE_LIVE' ? DEFAULT_LIVE_BASE_URL : DEFAULT_TESTNET_BASE_URL;
  }

  private getCredentials(): { apiKey: string; apiSecret: string } {
    const clean = (v?: string) => (v ?? '').trim().replace(/^["']|["']$/g, '').trim();
    const apiKey = clean(this.config?.get<string>('BINANCE_API_KEY') ?? process.env.BINANCE_API_KEY);
    const apiSecret = clean(this.config?.get<string>('BINANCE_API_SECRET') ?? process.env.BINANCE_API_SECRET);
    return { apiKey, apiSecret };
  }

  private isLiveArmed(): boolean {
    const raw = (this.config?.get<string>('BINANCE_LIVE_ARMED') ?? process.env.BINANCE_LIVE_ARMED ?? 'false')
      .trim()
      .toLowerCase();
    return raw === 'true';
  }

  private getDefaultMaxSlippageBps(): number {
    const raw = Number(
      this.config?.get<string>('MAX_SLIPPAGE_BPS') ?? process.env.MAX_SLIPPAGE_BPS ?? DEFAULT_MAX_SLIPPAGE_BPS,
    );
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_SLIPPAGE_BPS;
  }

  private getDefaultOrderType(): SpotOrderType {
    const raw = (this.config?.get<string>('SPOT_ORDER_TYPE') ?? process.env.SPOT_ORDER_TYPE ?? 'LIMIT_IOC')
      .trim()
      .toUpperCase();
    return raw === 'MARKET' ? 'MARKET' : 'LIMIT_IOC';
  }

  getStatus(): ExecutionAdapterStatus {
    const mode = this.getMode();
    const { apiKey, apiSecret } = this.getCredentials();
    return {
      mode,
      baseUrl: mode === 'PAPER' ? 'in-process://paper' : this.getBaseUrl(),
      configured: mode === 'PAPER' || Boolean(apiKey && apiSecret),
      liveArmed: this.isLiveArmed(),
      maxSlippageBps: this.getDefaultMaxSlippageBps(),
      orderType: this.getDefaultOrderType(),
      recentExecutions: [...this.recentExecutions],
      lastReconciliation: this.lastReconciliation,
    };
  }

  setLastReconciliation(report: ReconciliationReport): void {
    this.lastReconciliation = report;
  }

  private recordExecution(res: SpotOrderExecutionResult): SpotOrderExecutionResult {
    this.recentExecutions.unshift(res);
    if (this.recentExecutions.length > MAX_RECENT_EXECUTIONS) {
      this.recentExecutions.length = MAX_RECENT_EXECUTIONS;
    }
    return res;
  }

  private async safeReadJson<T>(res: globalThis.Response): Promise<{ json: T | null; rawText: string }> {
    const rawText = typeof res.text === 'function' ? await res.text() : '';
    if (!rawText && typeof res.json === 'function') {
      try {
        const j = (await res.json()) as T;
        return { json: j, rawText: '' };
      } catch {
        return { json: null, rawText: '' };
      }
    }
    try {
      return { json: JSON.parse(rawText) as T, rawText };
    } catch {
      return { json: null, rawText };
    }
  }

  private assertExchangeReady(): { mode: ExecutionMode; baseUrl: string; apiKey: string; apiSecret: string } {
    const mode = this.getMode();
    if (mode === 'BINANCE_LIVE' && !this.isLiveArmed()) {
      throw new BadRequestException(
        'ปฏิเสธการส่งคำสั่ง BINANCE_LIVE: ยังไม่ได้ตั้งค่า BINANCE_LIVE_ARMED=true',
      );
    }
    const { apiKey, apiSecret } = this.getCredentials();
    if (!apiKey || !apiSecret) {
      throw new BadRequestException(
        `โหมด ${mode} ต้องตั้งค่า BINANCE_API_KEY และ BINANCE_API_SECRET ก่อนส่งคำสั่ง`,
      );
    }
    const baseUrl = this.getBaseUrl();
    let hostname = '';
    try {
      hostname = new URL(baseUrl).hostname.toLowerCase();
    } catch {
      throw new BadRequestException(`BINANCE_BASE_URL ไม่ถูกต้อง: ${baseUrl}`);
    }
    if (mode === 'BINANCE_TESTNET' && hostname !== 'testnet.binance.vision') {
      throw new BadRequestException(
        `โหมด BINANCE_TESTNET ต้องใช้ testnet.binance.vision เท่านั้น (พบ ${hostname})`,
      );
    }
    if (mode === 'BINANCE_LIVE' && !/^api([1-4]|-gcp)?\.binance\.com$/.test(hostname)) {
      throw new BadRequestException(
        `โหมด BINANCE_LIVE ต้องใช้ api*.binance.com เท่านั้น (พบ ${hostname})`,
      );
    }
    return { mode, baseUrl, apiKey, apiSecret };
  }

  async executeSpotOrder(req: PlaceSpotOrderRequest): Promise<SpotOrderExecutionResult> {
    const mode = this.getMode();
    const maxSlippageBps = req.maxSlippageBps ?? this.getDefaultMaxSlippageBps();
    const orderType = req.orderType ?? this.getDefaultOrderType();

    const slipCheck = checkMaxSlippage(
      req.side,
      req.signalPriceUsd,
      req.referenceBookPriceUsd,
      maxSlippageBps,
    );
    if (!slipCheck.ok) {
      this.logger.warn(slipCheck.reasonTh ?? 'Max slippage exceeded');
      return this.recordExecution({
        mode,
        exchangeOrderId: null,
        clientOrderId: req.clientOrderId,
        status: 'REJECTED',
        executedQtyBtc: '0.00000',
        netReceivedQtyBtc: '0.00000',
        avgFillPriceUsd: '0.00',
        commissionUsd: '0.000000',
        signalPriceUsd: new Decimal(req.signalPriceUsd).toFixed(2),
        slippageBps: slipCheck.slippageBps,
        latencyMs: 0,
        rawFillsCount: 0,
        executedAt: new Date().toISOString(),
        rejectReason: slipCheck.reasonTh,
      });
    }

    if (mode === 'PAPER') {
      const refPrice = new Decimal(req.referenceBookPriceUsd);
      const qty = new Decimal(req.quantityBtc);
      const notional = refPrice.mul(qty);
      const feeUsd = notional.mul('0.001'); // 0.10% Spot taker estimate
      return this.recordExecution({
        mode: 'PAPER',
        exchangeOrderId: null,
        clientOrderId: req.clientOrderId,
        status: 'FILLED',
        executedQtyBtc: qty.toFixed(5),
        netReceivedQtyBtc: qty.toFixed(5),
        avgFillPriceUsd: refPrice.toFixed(2),
        commissionUsd: feeUsd.toFixed(6),
        signalPriceUsd: new Decimal(req.signalPriceUsd).toFixed(2),
        slippageBps: slipCheck.slippageBps,
        latencyMs: 0,
        rawFillsCount: 1,
        executedAt: new Date().toISOString(),
      });
    }

    const { baseUrl, apiKey, apiSecret } = this.assertExchangeReady();
    const params = new URLSearchParams({
      symbol: req.symbol.toUpperCase(),
      side: req.side,
      type: orderType === 'LIMIT_IOC' ? 'LIMIT' : 'MARKET',
      quantity: new Decimal(req.quantityBtc).toFixed(5),
      newClientOrderId: req.clientOrderId,
      newOrderRespType: 'FULL',
      recvWindow: '5000',
      timestamp: String(Date.now()),
    });

    if (orderType === 'LIMIT_IOC') {
      params.set('timeInForce', 'IOC');
      params.set(
        'price',
        req.limitPriceOverrideUsd ??
          computeLimitIocPrice(req.side, req.referenceBookPriceUsd, maxSlippageBps),
      );
    }

    const signature = signBinanceQuery(params.toString(), apiSecret);
    params.set('signature', signature);

    const startedAt = Date.now();
    const res = await fetch(`${baseUrl}/api/v3/order?${params.toString()}`, {
      method: 'POST',
      headers: { 'X-MBX-APIKEY': apiKey },
      signal: AbortSignal.timeout(8_000),
    });
    const latencyMs = Date.now() - startedAt;

    const { json: payload, rawText } = await this.safeReadJson<
      BinanceSpotOrderRaw & { code?: number; msg?: string }
    >(res);
    if (!res.ok || !payload) {
      const snippet = rawText.replace(/\s+/g, ' ').slice(0, 120);
      const errMsg = `Binance Spot API error (${res.status} / code=${payload?.code ?? 'non-json'}): ${payload?.msg ?? (snippet || 'Request failed')}`;
      this.logger.warn(errMsg);
      if (payload && typeof payload.code === 'number' && BINANCE_UNKNOWN_EXECUTION_CODES.has(payload.code)) {
        throw new BadRequestException(errMsg);
      }
      if (res.status >= 400 && res.status < 500 && payload && typeof payload.code === 'number') {
        throw new ExchangeOrderRejectedError(errMsg, res.status, payload.code);
      }
      throw new BadRequestException(errMsg);
    }

    return this.recordExecution(
      parseBinanceSpotOrderResponse(payload, req.signalPriceUsd, req.side, latencyMs, mode),
    );
  }

  async queryOrderByClientId(symbol: string, clientOrderId: string): Promise<QueryOrderResult> {
    if (!this.isExchangeMode()) return { kind: 'not_found' };
    const { baseUrl, apiKey, apiSecret } = this.assertExchangeReady();

    const params = new URLSearchParams({
      symbol: symbol.toUpperCase(),
      origClientOrderId: clientOrderId,
      recvWindow: '5000',
      timestamp: String(Date.now()),
    });
    params.set('signature', signBinanceQuery(params.toString(), apiSecret));

    const res = await fetch(`${baseUrl}/api/v3/order?${params.toString()}`, {
      method: 'GET',
      headers: { 'X-MBX-APIKEY': apiKey },
      signal: AbortSignal.timeout(8_000),
    });
    const { json, rawText } = await this.safeReadJson<
      BinanceSpotOrderRaw & { code?: number; msg?: string }
    >(res);

    if (res.ok && json) {
      return { kind: 'found', order: json };
    }
    if (json?.code === -2013) {
      return { kind: 'not_found' };
    }

    throw new BadRequestException(
      `Failed to query order ${clientOrderId} (${res.status} / code=${json?.code ?? 'non-json'}): ${json?.msg ?? (rawText.slice(0, 100) || 'Failed')}`,
    );
  }

  /**
   * GET /api/v3/myTrades?symbol=&orderId= (signed, weight 5 with orderId). Returns the trades of
   * one order with their real commission and commission asset. Used for BUYs learned via
   * GET /api/v3/order, whose response carries no fills[].
   * Docs: https://developers.binance.com/docs/binance-spot-api-docs/rest-api/account-endpoints
   */
  async getMyTrades(symbol: string, orderId: string | number): Promise<BinanceMyTradeRaw[]> {
    if (!this.isExchangeMode()) return [];
    const { baseUrl, apiKey, apiSecret } = this.assertExchangeReady();
    const params = new URLSearchParams({
      symbol: symbol.toUpperCase(),
      orderId: String(orderId),
      recvWindow: '5000',
      timestamp: String(Date.now()),
    });
    params.set('signature', signBinanceQuery(params.toString(), apiSecret));

    const res = await fetch(`${baseUrl}/api/v3/myTrades?${params.toString()}`, {
      method: 'GET',
      headers: { 'X-MBX-APIKEY': apiKey },
      signal: AbortSignal.timeout(8_000),
    });
    const { json, rawText } = await this.safeReadJson<unknown>(res);
    if (!res.ok || !Array.isArray(json)) {
      const errJson = json as { code?: number; msg?: string } | null;
      throw new BadRequestException(
        `Failed to fetch myTrades for order ${orderId} (${res.status} / code=${errJson?.code ?? 'non-json'}): ${errJson?.msg ?? (rawText.slice(0, 100) || 'Failed')}`,
      );
    }
    return json as BinanceMyTradeRaw[];
  }

  async getExchangeBalances(): Promise<{ mode: ExecutionMode; balances: ExchangeBalanceEntry[] }> {
    const mode = this.getMode();
    if (mode === 'PAPER') {
      return { mode: 'PAPER', balances: [] };
    }

    const { baseUrl, apiKey, apiSecret } = this.assertExchangeReady();
    const params = new URLSearchParams({
      recvWindow: '5000',
      timestamp: String(Date.now()),
    });
    params.set('signature', signBinanceQuery(params.toString(), apiSecret));

    const res = await fetch(`${baseUrl}/api/v3/account?${params.toString()}`, {
      method: 'GET',
      headers: { 'X-MBX-APIKEY': apiKey },
      signal: AbortSignal.timeout(8_000),
    });
    const { json: data, rawText } = await this.safeReadJson<{
      balances?: Array<{ asset: string; free: string; locked: string }>;
      code?: number;
      msg?: string;
    }>(res);
    if (!res.ok || !data) {
      throw new BadRequestException(
        `Binance account error (${res.status}): ${data?.msg ?? (rawText.slice(0, 120) || 'Failed')}`,
      );
    }

    const wanted = new Set(['BTC', 'USDT']);
    const balances = (data.balances ?? [])
      .filter((b) => wanted.has(b.asset.toUpperCase()))
      .map((b) => ({ asset: b.asset, free: b.free, locked: b.locked }));

    return { mode, balances };
  }

  async placeSpotStopLossOrder(req: PlaceStopLossRequest): Promise<StopLossOrderResult> {
    const mode = this.getMode();
    const stopPriceUsd = new Decimal(req.stopPriceUsd).toFixed(2);
    const limitPriceUsd = computeStopLossLimitPrice(stopPriceUsd, req.limitBufferBps);

    if (mode === 'PAPER') {
      return {
        mode: 'PAPER',
        exchangeOrderId: null,
        clientOrderId: req.clientOrderId,
        stopPriceUsd,
        limitPriceUsd,
        status: 'PAPER_VIRTUAL',
      };
    }

    const { baseUrl, apiKey, apiSecret } = this.assertExchangeReady();
    const params = new URLSearchParams({
      symbol: req.symbol.toUpperCase(),
      side: 'SELL',
      type: 'STOP_LOSS_LIMIT',
      timeInForce: 'GTC',
      quantity: new Decimal(req.quantityBtc).toFixed(5),
      stopPrice: stopPriceUsd,
      price: limitPriceUsd,
      newClientOrderId: req.clientOrderId,
      recvWindow: '5000',
      timestamp: String(Date.now()),
    });
    params.set('signature', signBinanceQuery(params.toString(), apiSecret));

    const res = await fetch(`${baseUrl}/api/v3/order?${params.toString()}`, {
      method: 'POST',
      headers: { 'X-MBX-APIKEY': apiKey },
      signal: AbortSignal.timeout(8_000),
    });
    const { json: payload, rawText } = await this.safeReadJson<{
      orderId?: number | string;
      clientOrderId?: string;
      status?: string;
      code?: number;
      msg?: string;
    }>(res);
    if (!res.ok || !payload) {
      const errMsg = `Binance Stop-Loss API error (${res.status} / code=${payload?.code ?? 'non-json'}): ${payload?.msg ?? (rawText.slice(0, 120) || 'Failed')}`;
      if (payload && typeof payload.code === 'number' && BINANCE_UNKNOWN_EXECUTION_CODES.has(payload.code)) {
        throw new BadRequestException(errMsg);
      }
      if (res.status >= 400 && res.status < 500 && payload && typeof payload.code === 'number') {
        throw new ExchangeOrderRejectedError(errMsg, res.status, payload.code);
      }
      throw new BadRequestException(errMsg);
    }

    return {
      mode,
      exchangeOrderId: payload.orderId !== undefined ? String(payload.orderId) : null,
      clientOrderId: payload.clientOrderId ?? req.clientOrderId,
      stopPriceUsd,
      limitPriceUsd,
      status: payload.status ?? 'NEW',
    };
  }

  async getOpenOrders(symbol = 'BTCUSDT'): Promise<OpenExchangeOrder[]> {
    if (!this.isExchangeMode()) return [];
    const { baseUrl, apiKey, apiSecret } = this.assertExchangeReady();

    const params = new URLSearchParams({
      symbol: symbol.toUpperCase(),
      recvWindow: '5000',
      timestamp: String(Date.now()),
    });
    params.set('signature', signBinanceQuery(params.toString(), apiSecret));

    const res = await fetch(`${baseUrl}/api/v3/openOrders?${params.toString()}`, {
      method: 'GET',
      headers: { 'X-MBX-APIKEY': apiKey },
      signal: AbortSignal.timeout(8_000),
    });
    const { json: data, rawText } = await this.safeReadJson<
      | Array<{
          orderId: number | string;
          clientOrderId: string;
          symbol: string;
          side: string;
          type: string;
          origQty: string;
          price: string;
          stopPrice?: string;
          status: string;
        }>
      | { code?: number; msg?: string }
    >(res);

    if (!res.ok || !Array.isArray(data)) {
      const errObj = data && !Array.isArray(data) ? data : undefined;
      throw new BadRequestException(
        `Binance openOrders error (${res.status}): ${errObj?.msg ?? (rawText.slice(0, 120) || 'Failed')}`,
      );
    }

    return data.map((o) => ({
      orderId: String(o.orderId),
      clientOrderId: o.clientOrderId,
      symbol: o.symbol,
      side: o.side,
      type: o.type,
      origQty: o.origQty,
      price: o.price,
      stopPrice: o.stopPrice ?? '0',
      status: o.status,
    }));
  }

  async getRestBookTicker(
    symbol = 'BTCUSDT',
  ): Promise<{ bidPrice: string; askPrice: string; price: string }> {
    const { baseUrl } = this.assertExchangeReady();
    const qs = new URLSearchParams({ symbol: symbol.toUpperCase() });
    const res = await fetch(`${baseUrl}/api/v3/ticker/bookTicker?${qs.toString()}`, {
      method: 'GET',
      signal: AbortSignal.timeout(8_000),
    });
    const { json: payload, rawText } = await this.safeReadJson<{
      bidPrice?: string;
      askPrice?: string;
      code?: number;
      msg?: string;
    }>(res);
    if (!res.ok || !payload) {
      throw new BadRequestException(
        `Binance bookTicker error (${res.status}): ${payload?.msg ?? (rawText.slice(0, 120) || 'Failed')}`,
      );
    }
    const bid = new Decimal(payload.bidPrice || '0');
    const ask = new Decimal(payload.askPrice || '0');
    if (!bid.isFinite() || bid.lte(0) || !ask.isFinite() || ask.lte(0)) {
      throw new BadRequestException('Binance bookTicker returned invalid bid/ask prices');
    }
    return {
      bidPrice: bid.toFixed(2),
      askPrice: ask.toFixed(2),
      price: bid.toFixed(2),
    };
  }

  async cancelOpenOrders(symbol = 'BTCUSDT'): Promise<{ canceledCount: number }> {
    if (!this.isExchangeMode()) return { canceledCount: 0 };
    const { baseUrl, apiKey, apiSecret } = this.assertExchangeReady();

    const params = new URLSearchParams({
      symbol: symbol.toUpperCase(),
      recvWindow: '5000',
      timestamp: String(Date.now()),
    });
    params.set('signature', signBinanceQuery(params.toString(), apiSecret));

    const res = await fetch(`${baseUrl}/api/v3/openOrders?${params.toString()}`, {
      method: 'DELETE',
      headers: { 'X-MBX-APIKEY': apiKey },
      signal: AbortSignal.timeout(8_000),
    });
    const { json: data, rawText } = await this.safeReadJson<unknown[] | { code?: number; msg?: string }>(res);

    if (!res.ok) {
      const errObj = data && !Array.isArray(data) ? data : undefined;
      if (errObj?.code === -2011) {
        return { canceledCount: 0 };
      }
      throw new BadRequestException(
        `Binance cancelOpenOrders error (${res.status} / code=${errObj?.code ?? 'non-json'}): ${errObj?.msg ?? (rawText.slice(0, 120) || 'Failed')}`,
      );
    }

    return { canceledCount: Array.isArray(data) ? data.length : 0 };
  }

  async cancelOrderByClientId(
    symbol: string,
    clientOrderId: string,
  ): Promise<{ canceled: boolean }> {
    if (!this.isExchangeMode()) return { canceled: false };
    const { baseUrl, apiKey, apiSecret } = this.assertExchangeReady();

    const params = new URLSearchParams({
      symbol: symbol.toUpperCase(),
      origClientOrderId: clientOrderId,
      recvWindow: '5000',
      timestamp: String(Date.now()),
    });
    params.set('signature', signBinanceQuery(params.toString(), apiSecret));

    const res = await fetch(`${baseUrl}/api/v3/order?${params.toString()}`, {
      method: 'DELETE',
      headers: { 'X-MBX-APIKEY': apiKey },
      signal: AbortSignal.timeout(8_000),
    });
    const { json: payload, rawText } = await this.safeReadJson<{
      orderId?: number | string;
      status?: string;
      code?: number;
      msg?: string;
    }>(res);

    if (!res.ok) {
      if (res.status === 404 || payload?.code === -2011) {
        return { canceled: false };
      }
      throw new BadRequestException(
        `Binance cancelOrder error (${res.status} / code=${payload?.code ?? 'non-json'}): ${payload?.msg ?? (rawText.slice(0, 120) || 'Failed')}`,
      );
    }

    return { canceled: true };
  }
}

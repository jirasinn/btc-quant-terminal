import { AsyncLocalStorage } from 'node:async_hooks';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import {
  CircuitBreakerKind,
  CloseReason,
  CostModel,
  ExchangeOrderRole,
  ExchangeOrderStatus,
  ExecutionVenue,
  PaperAccount,
  PositionStatus,
  Prisma,
  Side,
  StrategyRule,
} from '@prisma/client';
import Decimal from 'decimal.js';
import { classifyBangkokSession, PRIMARY_SYMBOL } from '../config/assets.config';
import { POSITION_CLOSED_EVENT } from '../market/market.gateway';
import { BTC_TICK_EVENT, BtcTick, MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  DepositVaultDto,
  OpenPositionDto,
  ResetAccountDto,
  TestWebhookDto,
  TransferWalletDto,
  UpdateBotConfigDto,
} from './dto/trading.dto';
import { buildBalancedJournalRows, buildPositionCloseLegs } from './ledger.util';
import {
  BotUiState,
  botStateHeadlineTh,
  closeReasonTh,
  computeExpectancyCi,
  fmtMoney,
  getVaultCopy,
  getVenueLabel,
  getVenueLabelFor,
  openCardTitleTh,
  sideTh,
  skimAlertNoteTh,
  stampVenueTitle,
  TRAIL_LOCKED_DESCRIPTION_TH,
} from './owner-copy.util';
import {
  BinanceSpotOrderRaw,
  buildDeterministicClientOrderId,
  buildUniqueIntentClientOrderId,
  checkSpotStopLossMinNotional,
  computeLimitIocPrice,
  computeStopLossLimitPrice,
  conservativeNetBuyQty,
  DEFAULT_EXIT_LADDER_RETRY_BPS,
  DEFAULT_MAX_SLIPPAGE_BPS,
  diffSpotSymbolFilters,
  evaluateReconciliationDrift,
  evaluateUsdtCashDrift,
  ExchangeOrderRejectedError,
  ExecutionAdapterService,
  fillsFromMyTrades,
  isInsufficientBalanceRejection,
  isPercentPriceFilterRejection,
  isProtectiveOrder,
  parseBinanceSpotOrderResponse,
  QueryOrderResult,
  ReconciliationReport,
  FINAL_BINANCE_ORDER_STATUSES,
  resolveBinanceOrderFillDate,
  SL_LIMIT_BUFFER_FALLBACK_BPS,
  SPOT_TAKER_FEE_RATE,
  SpotOrderExecutionResult,
  StopLossOrderResult,
  UsdtCashDrift,
} from './execution.adapter';
import { checkStopTrigger, computePositionPnl } from './pnl.util';
import {
  applyVenueOrderFilters,
  computeBtcTradeCostsUsd,
  computeQuantStats,
  computeRatchetedTrailingStop,
  COST_MODEL_ROUND_TRIP_RATE,
  evaluateProfitSkim,
  VENUE_ORDER_FILTERS,
} from './quant.util';
import {
  buildLineBridgeBody,
  buildLineFlexPushBody,
  buildWebhookBody,
  LINE_PUSH_API_URL,
  maskWebhookUrl,
  resolveLineBridgeUrl,
  resolveNotifyApiKey,
  WebhookAlertPayload,
} from './webhook.util';

export const PERSONAL_ACCOUNT_ID = 'personal';
export const BOT_ACTIVITY_EVENT = 'bot.activity';

export interface OpenBotPositionParams {
  rule: StrategyRule;
  isSimulated?: boolean;
  side: Side;
  entryPrice: string;
  slDistanceUsd: number;
  tpDistanceUsd?: number | null;
  explicitRiskThb?: string | null;
  setupTag: string;
  entryNote: string;
  signalPriceUsd?: string;
  clientOrderId?: string;
  liveGuards?: {
    maxOpenSameRule?: number;
    forbidOppositeBotSide?: boolean;
  };
}

export const MONEY_TX_OPTIONS = { maxWait: 5_000, timeout: 10_000 } as const;

/** closePosition sold only part (or none) of the position; slRestored tells whether a RESTORE_SL now protects the rest. */
export class IncompleteCloseError extends ConflictException {
  constructor(
    message: string,
    readonly slRestored: boolean,
  ) {
    super(message);
  }
}

/** New non-SIM entries are refused when the USD/THB rate is older than this (reviews#70). */
export const DEFAULT_FX_MAX_STALE_HOURS = 48;

const STABLE_QUOTE_ASSETS = new Set(['USDT', 'USDC', 'FDUSD', 'BUSD']);

/**
 * Risk budget (THB) for a new entry (reviews#62). 1R = equity × riskPerTradePct / 100.
 * MANUAL may ask for less than 1R but never more: a larger explicit value is capped to 1R.
 * There is no 1 THB floor any more: a budget too small for the exchange minimum is skipped by
 * applyVenueOrderFilters instead of being silently raised above riskPerTradePct.
 */
export function computeEntryRiskThb(params: {
  equityThb: Decimal;
  riskPerTradePct: Decimal;
  rule: StrategyRule;
  explicitRiskThb?: string | null;
}): { riskThb: Decimal; cappedFromThb: Decimal | null } {
  const oneR = Decimal.max(0, params.equityThb).mul(params.riskPerTradePct).div(100);
  if (!params.explicitRiskThb) return { riskThb: oneR, cappedFromThb: null };
  const explicit = new Decimal(params.explicitRiskThb);
  if (params.rule === 'MANUAL' && explicit.gt(oneR)) {
    return { riskThb: oneR, cappedFromThb: explicit };
  }
  return { riskThb: explicit, cappedFromThb: null };
}

export interface ExchangeEntryBooking {
  netQtyBtc: Decimal;
  entryFeeUsd: Decimal;
  dustBtc: Decimal;
  spentThb: Decimal;
  marginThb: Decimal;
  feeThb: Decimal;
  dustThb: Decimal;
}

/**
 * Books an exchange BUY from what actually filled (reviews#52):
 * - spent    = cummulativeQuoteQty (+ commission when it was charged in the quote asset): the USDT that left the account
 * - margin   = net BTC received (after a BTC commission, floored to the step) × average fill
 * - fee      = BTC commission × average fill (+ quote-asset commission)
 * - dust     = executed − BTC commission − net: BTC the account holds but cannot sell or protect
 *              (below one step). It is an asset kept in the BTC_DUST bucket, not a loss.
 * spent = margin + fee + dust; the margin leg absorbs the 0.0001 THB rounding so the journal sums to 0.
 * Commission paid in BNB is stored on exchange_orders but has no USD value here (no BNB price feed).
 */
export function computeExchangeEntryBooking(
  execRes: SpotOrderExecutionResult,
  fxThb: Decimal,
): ExchangeEntryBooking {
  const executed = new Decimal(execRes.executedQtyBtc || '0');
  const net = new Decimal(execRes.netReceivedQtyBtc || '0');
  const cumQuote =
    execRes.cumQuoteUsd && new Decimal(execRes.cumQuoteUsd).gt(0)
      ? new Decimal(execRes.cumQuoteUsd)
      : executed.mul(execRes.avgFillPriceUsd || '0');
  const avg = executed.gt(0) ? cumQuote.div(executed) : new Decimal(execRes.avgFillPriceUsd || '0');
  const asset = (execRes.commissionAsset || '').toUpperCase();
  const commission = new Decimal(execRes.commission || '0');
  const btcFee = execRes.commissionBtc !== undefined
    ? new Decimal(execRes.commissionBtc)
    : asset === 'BTC'
      ? commission
      : new Decimal(0);
  const quoteFee = STABLE_QUOTE_ASSETS.has(asset) ? commission : new Decimal(0);
  const dustBtc = Decimal.max(0, executed.minus(btcFee).minus(net));
  const entryFeeUsd = btcFee.mul(avg).plus(quoteFee);
  const spentThb = cumQuote.plus(quoteFee).mul(fxThb).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const feeThb = entryFeeUsd.mul(fxThb).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const dustThb = dustBtc.mul(avg).mul(fxThb).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  return {
    netQtyBtc: net,
    entryFeeUsd,
    dustBtc,
    spentThb,
    marginThb: spentThb.minus(feeThb).minus(dustThb),
    feeThb,
    dustThb,
  };
}

/**
 * FX basis of a position's close (reviews#70): every THB amount of one trade (margin at open, P&L and
 * cost at close) is converted at the FX of its entry, so THB R == USD R and FX moves never leak
 * into trade P&L. USDT capital itself is NOT revalued: the ledger is THB at historical FX, and
 * the USDT reconcile (evaluateUsdtCashDrift) shows the gap to the exchange instead.
 * Falls back to the current rate only for rows without an entry rate.
 */
export function bookingFxForPosition(
  pos: { fxRateAtEntry?: Prisma.Decimal | Decimal | string | null },
  currentFx: Decimal,
): Decimal {
  const raw = pos.fxRateAtEntry;
  if (raw === null || raw === undefined) return currentFx;
  const fx = new Decimal(raw.toString());
  return fx.gt(0) ? fx : currentFx;
}

/** Owner-facing cause of a circuit-breaker trip (reviews#63); the UI shows this instead of assuming a loss. */
export const CIRCUIT_BREAKER_KIND_TH: Record<CircuitBreakerKind, string> = {
  DRAWDOWN: 'ขาดทุนสะสมถึงเพดาน Drawdown',
  OPERATIONAL: 'ปัญหาทางระบบ/คำสั่งซื้อขาย (ไม่ใช่การขาดทุน)',
  USER_KILL: 'เจ้าของสั่งหยุดฉุกเฉิน (Kill Switch)',
  RECONCILE_MISMATCH: 'ยอดบน Exchange ไม่ตรงกับระบบ',
};

export interface LedgerInvariant {
  key: 'JOURNAL_SUM_ZERO' | 'BOT_FREE_MATCHES_ACCOUNT' | 'VAULT_MATCHES_ACCOUNT' | 'BOT_MARGIN_MATCHES_OPEN_POSITIONS';
  labelTh: string;
  ledgerThb: string;
  expectedThb: string;
  ok: boolean;
}

/**
 * Ledger badge invariants (reviews#71): the ledger must agree with the balances the bot trades from.
 * - all rows sum to 0 (double entry)
 * - Σ BOT_FREE rows == paper_accounts.bot_balance_thb
 * - Σ VAULT rows == paper_accounts.vault_balance_thb
 * - Σ BOT_MARGIN rows == Σ margin_used_thb of open / closing live positions
 */
export function evaluateLedgerInvariants(params: {
  walletSums: Array<{ wallet: string; sumThb: string }>;
  ledgerNetSumThb: string;
  botBalanceThb: string;
  vaultBalanceThb: string;
  openMarginThb: string;
}): LedgerInvariant[] {
  const sumOf = (wallet: string) =>
    params.walletSums
      .filter((w) => w.wallet === wallet)
      .reduce((acc, w) => acc.plus(w.sumThb || '0'), new Decimal(0));
  const row = (key: LedgerInvariant['key'], labelTh: string, ledger: Decimal, expected: Decimal): LedgerInvariant => ({
    key,
    labelTh,
    ledgerThb: ledger.toFixed(4),
    expectedThb: expected.toFixed(4),
    ok: ledger.toFixed(4) === expected.toFixed(4),
  });
  return [
    row('JOURNAL_SUM_ZERO', 'ผลรวมสมุดบัญชีไม่เป็นศูนย์', new Decimal(params.ledgerNetSumThb), new Decimal(0)),
    row('BOT_FREE_MATCHES_ACCOUNT', 'เงินว่างบอทในสมุดบัญชีไม่ตรงกับยอดบัญชี', sumOf('BOT_FREE'), new Decimal(params.botBalanceThb)),
    row('VAULT_MATCHES_ACCOUNT', 'ตู้เซฟในสมุดบัญชีไม่ตรงกับยอดบัญชี', sumOf('VAULT'), new Decimal(params.vaultBalanceThb)),
    row('BOT_MARGIN_MATCHES_OPEN_POSITIONS', 'Margin ในสมุดบัญชีไม่ตรงกับไม้ที่เปิดอยู่', sumOf('BOT_MARGIN'), new Decimal(params.openMarginThb)),
  ];
}

/** Cumulative R drawdown over every closed live trade since the forward test started (reviews#63). */
export function computeSinceStartDrawdownR(rMultiples: number[]) {
  let eq = 0;
  let peak = 0;
  let maxDd = 0;
  for (const r of rMultiples) {
    eq += r;
    if (eq > peak) peak = eq;
    if (peak - eq > maxDd) maxDd = peak - eq;
  }
  return {
    closedLiveTrades: rMultiples.length,
    totalR: Number(eq.toFixed(2)),
    maxDrawdownR: Number(maxDd.toFixed(2)),
    currentDrawdownR: Number((peak - eq).toFixed(2)),
  };
}

/** Every drawdown trip reason starts with this; it also marks a drawdown note already appended. */
const DRAWDOWN_REASON_PREFIX = 'Drawdown แตะ';

/**
 * Account fields to write for a drawdown breach (reviews#63), or null when nothing changes.
 * - not tripped          -> trip as DRAWDOWN with the drawdown reason
 * - tripped as DRAWDOWN  -> nothing (already a drawdown trip)
 * - tripped for another cause (OPERATIONAL, RECONCILE_MISMATCH, USER_KILL) -> keep that kind and
 *   reason: it is the owner's cue (e.g. "SL placement failed", an unresolved ENTRY_BUY) and must
 *   not be replaced by "Drawdown…". The drawdown figure is appended once (idempotent: the
 *   mark-to-market check runs every minute). The drawdown is not lost: resetCircuitBreaker
 *   re-checks it against the kept peak and turns the trip into DRAWDOWN at reset time.
 */
export function drawdownTripUpdate(
  acc: Pick<PaperAccount, 'circuitBreakerTripped' | 'circuitBreakerKind' | 'circuitBreakerReason'>,
  drawdownReason: string,
): { circuitBreakerReason: string; circuitBreakerKind?: CircuitBreakerKind } | null {
  if (!acc.circuitBreakerTripped) return { circuitBreakerReason: drawdownReason, circuitBreakerKind: 'DRAWDOWN' };
  if (acc.circuitBreakerKind === 'DRAWDOWN') return null;
  const prior = acc.circuitBreakerReason ?? '';
  if (prior.includes(DRAWDOWN_REASON_PREFIX)) return null;
  return { circuitBreakerReason: prior ? `${prior} · ${drawdownReason}` : drawdownReason };
}

export interface PreBuyUsdtCheck {
  verdict: 'OK' | 'FEE_BAND' | 'SHORTFALL';
  /** qty × IOC limit: the most USDT the BUY itself can take. */
  maxSpendUsdt: Decimal;
  /** maxSpendUsdt plus a taker fee, in case the commission were charged in USDT. */
  withFeeUsdt: Decimal;
}

/**
 * Pre-BUY USDT check on the exchange (reviews#53). Before the fill nobody knows which asset the
 * commission is taken in: Binance takes a Spot BUY's fee from the asset received (BTC) or from BNB
 * when the BNB discount is on; a USDT fee is the unusual case. So the taker fee must not decide
 * whether the ledger and the exchange disagree:
 * - free < qty × limit                                 -> SHORTFALL: a real mismatch, trip RECONCILE_MISMATCH
 * - qty × limit <= free < qty × limit × (1 + taker fee) -> FEE_BAND: refuse this size (retry later), no trip
 * - otherwise                                          -> OK
 * The sizing cap already reserves the taker fee on the ledger side (worst-case spend <= ledger free
 * even with a USDT fee), so the fee band is only reached when the exchange holds a hair less USDT
 * than the ledger (FX drift, rounding): too small to call a mismatch, too tight to spend in full.
 */
export function evaluatePreBuyUsdt(qtyBtc: Decimal, limitPriceUsd: Decimal, freeUsdt: Decimal): PreBuyUsdtCheck {
  const maxSpendUsdt = qtyBtc.mul(limitPriceUsd);
  const withFeeUsdt = maxSpendUsdt.mul(new Decimal(1).plus(SPOT_TAKER_FEE_RATE));
  const verdict = freeUsdt.lt(maxSpendUsdt) ? 'SHORTFALL' : freeUsdt.lt(withFeeUsdt) ? 'FEE_BAND' : 'OK';
  return { verdict, maxSpendUsdt, withFeeUsdt };
}

/**
 * reviews#52: a BUY whose real commission could not be fetched (query response without fills and
 * myTrades unavailable). Book the conservative net (taker fee deducted, rounded down to the lot
 * step) and a modelled BTC fee, so the position and its SL never claim BTC the account lacks.
 */
export function applyEstimatedBuyFee(execRes: SpotOrderExecutionResult): SpotOrderExecutionResult {
  const exec = new Decimal(execRes.executedQtyBtc || '0');
  if (exec.lte(0)) return execRes;
  const feeBtc = exec.mul(SPOT_TAKER_FEE_RATE);
  return {
    ...execRes,
    netReceivedQtyBtc: conservativeNetBuyQty(exec),
    commissionBtc: feeBtc.toFixed(8),
    commissionUsd: feeBtc.mul(execRes.avgFillPriceUsd || '0').toFixed(6),
  };
}

/** Bot-side context for the LINE daily summary (TradingService cannot see the D1 regime). */
export interface DailySummaryBotContext {
  state: BotUiState;
  plainStatusTh: string;
  d1RegimeLineTh: string;
  /** reviews#57: bars the bot evaluated are stale: the card title and colour are flagged. */
  stale?: boolean;
  /** reviews#57: data freshness and execution mode lines appended to the card. */
  fields?: Array<{ name: string; value: string }>;
}

/**
 * Per-position stop status for the dashboard, from the LAST KNOWN exchange_orders row
 * (not a live exchange query): CONFIRMED = a NEW/PARTIALLY_FILLED SL row exists.
 * NOT_APPLICABLE = Paper position while Paper mode is active (the paper engine watches its SL).
 * UNWATCHED = Paper position while an exchange mode is active: handleLiveTick skips cross-venue
 * positions, so nothing watches its stop.
 */
export type SlOnExchangeStatus = 'CONFIRMED' | 'MISSING' | 'UNKNOWN' | 'NOT_APPLICABLE' | 'UNWATCHED';

const SL_ORDER_ROLES: ExchangeOrderRole[] = ['INITIAL_SL', 'TRAILING_SL', 'RESTORE_SL'];

/** A dust sell or write-off is decided only when the WS bid and the REST book agree within this many bps (reviews#69). */
const DUST_PRICE_MAX_DEVIATION_BPS = 200;

/** The same for our own exchange_orders rows. */
const TERMINAL_ORDER_STATUSES: ReadonlySet<ExchangeOrderStatus> = new Set(['REJECTED', 'CANCELED', 'FILLED', 'EXPIRED']);

/**
 * In-memory RESTORE_SL retry state of one CLOSING position (reviews#50). Not persisted: a restart or a manual
 * POST trading/execution/recover starts the schedule over, which allows one more attempt.
 */
interface RestoreRetryState {
  failures: number;
  nextAttemptAtMs: number;
  lastReason: string;
  parked: boolean;
  escalationAlerted: boolean;
}

/** Shadow-trade round-trip commission: same cost model as the bot's own trades, so the comparison is fair. */
function shadowCostRate(costModel: CostModel): Decimal {
  return new Decimal(COST_MODEL_ROUND_TRIP_RATE[costModel] ?? COST_MODEL_ROUND_TRIP_RATE.BINANCE_PERP);
}

/*
 * Note (reviews#40, god-class nit): this service is a known god class and its spec drives private
 * internals, so a refactor breaks many tests at once. Before splitting it, pin behaviour with
 * characterization tests at the public seams (open/close/ratchet/reconcile), then move code.
 */
@Injectable()
export class TradingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TradingService.name);
  private evaluating = false;
  private opsChain: Promise<void> = Promise.resolve();
  private readonly serializedCtx = new AsyncLocalStorage<boolean>();
  private readonly unknownOrderPollDelaysMs = [1_000, 3_000, 6_000];
  private slPlacementPollDelaysMs = [1_000, 3_000, 6_000];
  /** Waits before each state check of an SL that was just sent a cancel (reviews#87); the serialized lock is held. */
  private slCancelConfirmDelaysMs = [0, 250, 500, 1_000, 1_500];
  /** No further check starts this long after the first cancel, so hanging queries cannot hold the lock for long. */
  private slCancelConfirmBudgetMs = 8_000;
  private gapPending = false;
  private gapGen = 0;
  private recoveryRunning = false;
  private rerunRequested = false;
  private reconcileFailureAlerted = false;
  private reconcileRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcileRetryAttempt = 0;
  private retryBaseDelayMs = 5_000;
  private lastEvaluatedTickAt: Date | null = null;
  private lastWatermarkFlushMs = 0;
  private readonly alertedStuckClosingIds = new Set<string>();
  private readonly alertedCrossVenueIds = new Set<string>();
  private lastReconcileFailKey: string | null = null;
  private usdtDeficitAlerted = false;
  private crossVenueLocked = false;
  /** Exchange mode only: new entries stay refused until exchangeInfo confirms the hardcoded Spot filters. */
  private venueFilterCheck: { state: 'UNVERIFIED' | 'OK' | 'MISMATCH'; reasons: string[]; checkedMs: number } = {
    state: 'UNVERIFIED',
    reasons: [],
    checkedMs: 0,
  };
  private venueFilterCheckInFlight: Promise<void> | null = null;
  private venueFilterRecheckMs = 60_000;
  /**
   * reviews#50: RESTORE_SL retry schedule for a CLOSING position after a failed restore (delay after the Nth failure;
   * the last one repeats), parked after restoreRetryMaxFailures failures or at once on insufficient balance.
   */
  private restoreRetryDelaysMs = [60_000, 120_000, 300_000, 900_000, 3_600_000];
  private restoreRetryMaxFailures = 8;
  private readonly restoreRetry = new Map<string, RestoreRetryState>();
  private restoreRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private restoreRetryDueMs: number | null = null;
  /**
   * An EXIT_SELL whose outcome is UNKNOWN counts as never executed only when Binance still does not show it this long
   * after it was sent: the POST times out after 8 s and Binance refuses requests older than recvWindow (5 s), so 60 s
   * leaves a wide margin for a late match before a full-qty RESTORE_SL is sent for BTC that may be sold.
   */
  private unknownOrderSettleMs = 60_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly market: MarketService,
    private readonly events: EventEmitter2,
    @Optional() private readonly execution?: ExecutionAdapterService,
  ) {}

  private getActiveVenue(): ExecutionVenue {
    return this.execution?.isExchangeMode()
      ? (this.execution.getMode() as ExecutionVenue)
      : 'PAPER';
  }

  private getConfiguredMaxSlippageBps(): number {
    const raw = Number(process.env.MAX_SLIPPAGE_BPS ?? DEFAULT_MAX_SLIPPAGE_BPS);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_SLIPPAGE_BPS;
  }

  private getFxMaxStaleMs(): number {
    const raw = Number(process.env.FX_MAX_STALE_HOURS ?? DEFAULT_FX_MAX_STALE_HOURS);
    const hours = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_FX_MAX_STALE_HOURS;
    return hours * 3600_000;
  }

  /** True when USD/THB was never fetched or is older than FX_MAX_STALE_HOURS (reviews#70). */
  private isFxTooStaleForEntry(): boolean {
    return this.market.isFxStale(this.getFxMaxStaleMs());
  }

  /**
   * Shared entry gate for every non-SIM open (reviews#62), used by both the PAPER transaction and the
   * exchange pre-check. A tripped Circuit Breaker (drawdown, operational, or Kill Switch) blocks
   * every rule, MANUAL included; a paused bot only blocks automated rules.
   * Returns false for automated rules (silent skip, as before); throws for MANUAL so the caller sees why.
   */
  private isEntryAllowed(
    acc: Pick<PaperAccount, 'botEnabled' | 'turtleEnabled' | 'circuitBreakerTripped' | 'circuitBreakerReason'>,
    rule: StrategyRule,
  ): boolean {
    if (acc.circuitBreakerTripped) {
      if (rule === 'MANUAL') {
        throw new ConflictException(
          `Circuit Breaker / Kill Switch ทำงานอยู่ — ปฏิเสธการเปิดไม้ใหม่ทุกประเภท รวมไม้ MANUAL (${acc.circuitBreakerReason ?? 'ไม่ระบุเหตุผล'})`,
        );
      }
      return false;
    }
    if (rule !== 'MANUAL' && (!acc.botEnabled || !acc.turtleEnabled)) return false;
    return true;
  }

  private getConfiguredBaselineBtc(): Decimal {
    const raw = (process.env.EXCHANGE_BASELINE_BTC ?? '').trim();
    if (!raw) return new Decimal(0);
    try {
      const d = new Decimal(raw);
      return d.isFinite() && d.gt(0) ? d : new Decimal(0);
    } catch {
      return new Decimal(0);
    }
  }

  async onModuleInit(): Promise<void> {
    const acc = await this.ensureAccount();
    const activeVenue = this.getActiveVenue();
    if (this.execution?.isExchangeMode() && acc.costModel !== 'BINANCE_SPOT') {
      this.logger.warn(
        `Account costModel was ${acc.costModel} in ${activeVenue} mode — auto-switching to BINANCE_SPOT`,
      );
      await this.prisma.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: { costModel: 'BINANCE_SPOT' },
      });
    }

    const crossVenue = await this.prisma.position.findMany({
      where: {
        accountId: PERSONAL_ACCOUNT_ID,
        status: { in: ['OPEN', 'CLOSING'] },
        isSimulated: false,
        venue: { not: activeVenue },
      },
      select: { id: true, venue: true, status: true },
    });
    if (crossVenue.length > 0) {
      this.crossVenueLocked = true;
      const detail = crossVenue.map((p) => `${p.id}(${p.venue}/${p.status})`).join(', ');
      const reason = `Cross-venue active positions in ${activeVenue}: ${detail}`;
      this.logger.error(`Cross-venue lock active on boot: ${reason}`);
      if (!(acc.circuitBreakerTripped && acc.circuitBreakerReason === reason)) {
        await this.tripUnprotectedStopBreaker(
          acc,
          '🚨 พบไม้เปิดค้างจาก Venue อื่น — ล็อกบอทอัตโนมัติ',
          `โหมด ${activeVenue} พบไม้จาก venue อื่น: ${detail} (บูตในโหมดล็อกเพื่อความปลอดภัย)`,
          reason,
          crossVenue.map((p) => p.venue),
        );
      }
    } else {
      this.crossVenueLocked = false;
    }

    if (this.execution?.isExchangeMode()) {
      // Non-blocking: a mismatch trips the breaker, a read failure leaves entries refused until a later check passes
      void this.verifyVenueFilters().catch((err) =>
        this.logger.warn(`Venue filter boot check failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }

    if (this.execution?.getMode() === 'BINANCE_LIVE') {
      // Pre-arm result gates every LIVE BUY inside the adapter; boot only surfaces a failure early
      void this.execution
        .runLivePreArmChecks()
        .then(async (pre) => {
          if (pre.ok) return;
          await this.dispatchAlert(acc, {
            event: 'CIRCUIT_BREAKER',
            title: '🚨 BINANCE_LIVE pre-arm checks ไม่ผ่าน — ระบบจะไม่เปิดไม้ใหม่ (BUY)',
            description: pre.reasons.join(' · '),
            color: 'bad',
          });
        })
        .catch((err) =>
          this.logger.warn(`LIVE pre-arm boot check failed: ${err instanceof Error ? err.message : String(err)}`),
        );
    }
  }

  /** Single-flight exchangeInfo check of the hardcoded Spot filters (tickSize/stepSize/minQty/minNotional). */
  private verifyVenueFilters(): Promise<void> {
    if (!this.venueFilterCheckInFlight) {
      this.venueFilterCheckInFlight = this.runVenueFilterCheck().finally(() => {
        this.venueFilterCheckInFlight = null;
      });
    }
    return this.venueFilterCheckInFlight;
  }

  private async runVenueFilterCheck(): Promise<void> {
    if (!this.execution) return;
    let reasons: string[];
    try {
      reasons = diffSpotSymbolFilters(await this.execution.getSpotSymbolFilters(PRIMARY_SYMBOL));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.venueFilterCheck = { state: 'UNVERIFIED', reasons: [`โหลด exchangeInfo ไม่สำเร็จ: ${msg}`], checkedMs: Date.now() };
      this.logger.warn(`Venue filter check could not read exchangeInfo (new entries refused until verified): ${msg}`);
      return;
    }
    if (reasons.length === 0) {
      this.venueFilterCheck = { state: 'OK', reasons: [], checkedMs: Date.now() };
      this.logger.log('Venue filters verified against exchangeInfo');
      return;
    }
    this.venueFilterCheck = { state: 'MISMATCH', reasons, checkedMs: Date.now() };
    const reason = `Venue filter mismatch: ${reasons.join('; ')}`;
    this.logger.error(`${reason} — new entries refused`);
    const acc = await this.ensureAccount();
    if (!(acc.circuitBreakerTripped && acc.circuitBreakerReason === reason)) {
      await this.tripUnprotectedStopBreaker(
        acc,
        '🚨 ค่า filter ของ Binance ไม่ตรงกับที่ระบบตั้งไว้ — หยุดเปิดไม้ใหม่',
        `${reasons.join(' · ')} (ไม้ที่เปิดอยู่ยังดูแล SL และปิดไม้ได้ตามปกติ)`,
        reason,
        this.execution?.getMode(),
        'OPERATIONAL',
      );
    }
  }

  /** Refuses a new exchange entry while the filters are unverified or mismatched; re-checks at most once per venueFilterRecheckMs. */
  private async assertVenueFiltersVerified(): Promise<void> {
    if (
      this.venueFilterCheck.state !== 'OK' &&
      (this.venueFilterCheckInFlight || Date.now() - this.venueFilterCheck.checkedMs >= this.venueFilterRecheckMs)
    ) {
      await this.verifyVenueFilters();
    }
    const check = this.venueFilterCheck;
    if (check.state !== 'OK') {
      throw new ConflictException(
        `ปฏิเสธการเปิดไม้ใหม่: ${check.state === 'MISMATCH' ? 'ค่า filter ไม่ตรงกับ exchangeInfo' : 'ยังยืนยันค่า filter กับ exchangeInfo ไม่ได้'} (${check.reasons.join('; ')})`,
      );
    }
  }

  onModuleDestroy(): void {
    if (this.reconcileRetryTimer) {
      clearTimeout(this.reconcileRetryTimer);
      this.reconcileRetryTimer = null;
    }
    if (this.restoreRetryTimer) {
      clearTimeout(this.restoreRetryTimer);
      this.restoreRetryTimer = null;
      this.restoreRetryDueMs = null;
    }
  }

  markGapPending(): void {
    this.gapPending = true;
    this.gapGen += 1;
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    if (this.serializedCtx.getStore()) {
      throw new Error('Re-entrant runSerialized deadlock prevented');
    }
    const startedMs = Date.now();
    const run = this.opsChain.then(async () => {
      try {
        return await this.serializedCtx.run(true, fn);
      } finally {
        const elapsedMs = Date.now() - startedMs;
        if (elapsedMs > 60_000) {
          this.logger.warn(`Serialized operation took ${elapsedMs}ms`);
        }
      }
    });
    this.opsChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Manual trigger (POST trading/execution/recover) for the same recovery cycle the boot/reconnect/retry paths run. */
  async recoverExecution(): Promise<{ ok: boolean; alreadyRunning: boolean; stillClosingIds: string[] }> {
    const alreadyRunning = this.recoveryRunning;
    // The owner asked for a retry: parked or backed-off RESTORE_SL positions get one immediate attempt again
    this.restoreRetry.clear();
    await this.runRecoveryCycle();
    const stillClosing = await this.prisma.position.findMany({
      where: { accountId: PERSONAL_ACCOUNT_ID, status: 'CLOSING', isSimulated: false },
      select: { id: true },
    });
    return {
      ok: !alreadyRunning && stillClosing.length === 0,
      alreadyRunning,
      stillClosingIds: stillClosing.map((p) => p.id),
    };
  }

  async runRecoveryCycle(): Promise<void> {
    if (this.recoveryRunning) {
      this.rerunRequested = true;
      return;
    }
    this.recoveryRunning = true;
    try {
      do {
        this.rerunRequested = false;
        await this.reconcileMissedStops();
        await this.reconcileExchangeState();
      } while (this.rerunRequested);
    } finally {
      this.recoveryRunning = false;
    }
  }

  async ensureAccount() {
    const existing = await this.prisma.paperAccount.findUnique({
      where: { id: PERSONAL_ACCOUNT_ID },
    });
    if (existing) return existing;

    const initialVault = new Decimal('1000');
    const initialBot = new Decimal('1000');
    const seedEntries = buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, [
      {
        wallet: 'VAULT',
        type: 'DEPOSIT',
        amountThb: initialVault,
        balanceAfter: initialVault,
        memo: 'ฝากตั้งต้นเข้าตู้เซฟ (Safe Vault ฿1,000)',
      },
      {
        wallet: 'BOT_FREE',
        type: 'DEPOSIT',
        amountThb: initialBot,
        balanceAfter: initialBot,
        memo: 'จัดสรรทุนให้บอท BTC (Bot Wallet ฿1,000 · เสี่ยงไม้ละ 1% = ฿10)',
      },
      {
        wallet: 'EXTERNAL',
        type: 'DEPOSIT',
        amountThb: initialVault.plus(initialBot).neg(),
        memo: 'แหล่งเงินฝากตั้งต้นภายนอก (External Capital)',
      },
    ]);

    try {
      return await this.prisma.paperAccount.create({
        data: {
          id: PERSONAL_ACCOUNT_ID,
          vaultBalanceThb: new Prisma.Decimal('1000'),
          botBalanceThb: new Prisma.Decimal('1000'),
          initialVaultThb: new Prisma.Decimal('1000'),
          initialBotThb: new Prisma.Decimal('1000'),
          botHighWaterMarkThb: new Prisma.Decimal('1000'),
          botPeakEquityThb: new Prisma.Decimal('1000'),
          skimTriggerPct: new Prisma.Decimal('5'),
          skimMode: 'HYBRID_50_50',
          riskPerTradePct: new Prisma.Decimal('1'),
          maxDrawdownPct: new Prisma.Decimal('15'),
          costModel: this.execution?.isExchangeMode() ? 'BINANCE_SPOT' : 'BINANCE_PERP',
          botEnabled: true,
          turtleEnabled: true,
          macroGuardEnabled: true,
          ledgerEntries: {
            createMany: {
              data: seedEntries.map(({ accountId: _ignored, ...rest }) => rest),
            },
          },
        },
      });
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2002') {
        return this.prisma.paperAccount.findUniqueOrThrow({
          where: { id: PERSONAL_ACCOUNT_ID },
        });
      }
      throw err;
    }
  }

  async getAccountState() {
    const account = await this.ensureAccount();
    const openPositions = await this.prisma.position.findMany({
      where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] } },
      orderBy: { openedAt: 'desc' },
    });

    const latest = this.market.getLatest();
    const fx = new Decimal(latest?.usdThb ?? this.market.getUsdThb());
    let totalMarginUsedThb = new Decimal(0);
    let totalUnrealizedPnlUsd = new Decimal(0);
    let totalUnrealizedPnlThb = new Decimal(0);
    const slStatusById = await this.loadSlOnExchangeStatus(openPositions);
    const activeVenue = getVenueLabel(this.getActiveVenue());

    const enrichedOpen = openPositions.map((p) => {
      const countsTowardBalances = !p.isSimulated;
      if (countsTowardBalances) {
        totalMarginUsedThb = totalMarginUsedThb.plus(p.marginUsedThb.toString());
      }

      const markPrice = latest
        ? p.side === 'LONG'
          ? latest.bestBid
          : latest.bestAsk
        : p.entryPrice.toString();

      const unrealizedUsd = latest
        ? computePositionPnl(p.side, p.entryPrice.toString(), markPrice, p.quantity.toString())
        : new Decimal(0);
      // Same FX basis as the margin and the eventual close (reviews#70): the trade's entry rate.
      const unrealizedThb = unrealizedUsd.mul(bookingFxForPosition(p, fx));

      if (countsTowardBalances) {
        totalUnrealizedPnlUsd = totalUnrealizedPnlUsd.plus(unrealizedUsd);
        totalUnrealizedPnlThb = totalUnrealizedPnlThb.plus(unrealizedThb);
      }

      const initRiskUsd = new Decimal(p.initialRiskUsd.toString());
      const unrealizedR = initRiskUsd.gt(0) ? unrealizedUsd.div(initRiskUsd) : new Decimal(0);

      const notionalUsd = new Decimal(p.quantity.toString()).mul(markPrice);

      return {
        ...p,
        unrealizedPnlUsd: unrealizedUsd.toFixed(4),
        unrealizedPnlThb: unrealizedThb.toFixed(2),
        unrealizedR: unrealizedR.toFixed(2),
        notionalUsd: notionalUsd.toFixed(2),
        notionalThb: notionalUsd.mul(fx).toFixed(2),
        venueLabelTh: p.isSimulated ? 'SIM (ไม่ใช้เงิน)' : getVenueLabel(p.venue).labelTh,
        slOnExchange: slStatusById.get(p.id) ?? 'NOT_APPLICABLE',
      };
    });

    const vaultThb = new Decimal(account.vaultBalanceThb.toString());
    const botFreeThb = new Decimal(account.botBalanceThb.toString());
    const botRealizedEquityThb = botFreeThb.plus(totalMarginUsedThb);
    const botEquityThb = botRealizedEquityThb.plus(totalUnrealizedPnlThb);
    const totalEquityThb = vaultThb.plus(botEquityThb);

    const hwmThb = new Decimal(account.botHighWaterMarkThb.toString());
    const skimTriggerPct = new Decimal(account.skimTriggerPct.toString());
    const skimTargetThb = hwmThb.mul(new Decimal(1).plus(skimTriggerPct.div(100)));
    const skimSpanThb = skimTargetThb.minus(hwmThb);
    const skimProgressPct = skimSpanThb.gt(0)
      ? Decimal.min(
          new Decimal(100),
          Decimal.max(new Decimal(0), botRealizedEquityThb.minus(hwmThb).div(skimSpanThb).mul(100)),
        )
      : new Decimal(0);

    const peakThb = new Decimal(account.botPeakEquityThb.toString());
    const currentDrawdownPct = peakThb.gt(0)
      ? Decimal.max(new Decimal(0), peakThb.minus(botEquityThb).div(peakThb).mul(100))
      : new Decimal(0);

    const riskPerTradePct = new Decimal(account.riskPerTradePct.toString());
    const oneRThb = botRealizedEquityThb.mul(riskPerTradePct).div(100);
    const oneRUsd = fx.gt(0) ? oneRThb.div(fx) : new Decimal(0);

    return {
      account: {
        id: account.id,
        usdThb: fx.toFixed(2),
        fxStale: typeof this.market.isFxStale === 'function' ? this.market.isFxStale() : false,
        fxUpdatedAt: typeof this.market.getFxUpdatedAt === 'function' ? this.market.getFxUpdatedAt() : null,
        fxBlocksNewEntries: typeof this.market.isFxStale === 'function' ? this.isFxTooStaleForEntry() : false,
        fxBasisNote: 'Ledger THB = USDT at the FX of each trade entry; USDT capital is not revalued',
        vaultBalanceThb: vaultThb.toFixed(2),
        vaultBalanceUsd: fx.gt(0) ? vaultThb.div(fx).toFixed(2) : '0.00',
        botFreeBalanceThb: botFreeThb.toFixed(2),
        botMarginUsedThb: totalMarginUsedThb.toFixed(2),
        botUnrealizedPnlThb: totalUnrealizedPnlThb.toFixed(2),
        botUnrealizedPnlUsd: totalUnrealizedPnlUsd.toFixed(4),
        botEquityThb: botEquityThb.toFixed(2),
        botEquityUsd: fx.gt(0) ? botEquityThb.div(fx).toFixed(2) : '0.00',
        totalEquityThb: totalEquityThb.toFixed(2),
        totalEquityUsd: fx.gt(0) ? totalEquityThb.div(fx).toFixed(2) : '0.00',
        initialTotalThb: new Decimal(account.initialVaultThb.toString())
          .plus(account.initialBotThb.toString())
          .toFixed(2),
        botHighWaterMarkThb: hwmThb.toFixed(2),
        skimTargetThb: skimTargetThb.toFixed(2),
        skimProgressPct: skimProgressPct.toFixed(1),
        skimTriggerPct: skimTriggerPct.toFixed(1),
        skimMode: account.skimMode,
        riskPerTradePct: riskPerTradePct.toFixed(2),
        oneRThb: oneRThb.toFixed(2),
        oneRUsd: oneRUsd.toFixed(2),
        maxDrawdownPct: new Decimal(account.maxDrawdownPct.toString()).toFixed(1),
        currentDrawdownPct: currentDrawdownPct.toFixed(2),
        costModel: account.costModel,
        venueMode: activeVenue.mode,
        venueLabelTh: activeVenue.labelTh,
        venueIsRealMoney: activeVenue.isRealMoney,
        vaultCopy: getVaultCopy(activeVenue.mode),
        botEnabled: account.botEnabled,
        turtleEnabled: account.turtleEnabled,
        macroGuardEnabled: account.macroGuardEnabled,
        strategyTimeframe: account.strategyTimeframe === '1h' ? '1h' : '4h',
        circuitBreakerTripped: account.circuitBreakerTripped,
        circuitBreakerReason: account.circuitBreakerReason,
        circuitBreakerKind: account.circuitBreakerKind ?? null,
        circuitBreakerKindTh: account.circuitBreakerKind ? CIRCUIT_BREAKER_KIND_TH[account.circuitBreakerKind] : null,
        drawdownBasisNote: 'CB checks realized equity at every close and mark-to-market equity every minute, both against the realized peak',
        notifyChannel: account.notifyChannel,
        notifyWebhookUrl: maskWebhookUrl(account.notifyWebhookUrl),
        lineBridgeUrl: resolveLineBridgeUrl(),
        hasLineUserId: Boolean(account.lineUserId || process.env.LINE_USER_ID),
        hasLineToken: Boolean(account.lineChannelToken || process.env.LINE_CHANNEL_ACCESS_TOKEN),
        hasNotifyApiKey: Boolean(resolveNotifyApiKey(account.notifyApiKey)),
        notifyOnOpen: account.notifyOnOpen,
        notifyOnTrailLock: account.notifyOnTrailLock,
        notifyOnClose: account.notifyOnClose,
        notifyOnCircuitBreaker: account.notifyOnCircuitBreaker,
        notifyDailySummary: account.notifyDailySummary,
        createdAt: account.createdAt.toISOString(),
      },
      openPositions: enrichedOpen,
    };
  }

  /** Closed non-SIM TURTLE_H4 trades in the ACTIVE venue: the forward-test N / 50 counter (read-only). */
  private countForwardTestTrades(): Promise<number> {
    return this.prisma.position.count({
      where: {
        accountId: PERSONAL_ACCOUNT_ID,
        status: 'CLOSED',
        isSimulated: false,
        rule: 'TURTLE_H4',
        venue: this.getActiveVenue(),
      },
    });
  }

  /**
   * Read-only, dashboard-only: last known SL order status per live exchange position, from exchange_orders.
   * A failed lookup yields UNKNOWN (shown as ⚠️) and never fails the account endpoint.
   */
  private async loadSlOnExchangeStatus(
    positions: Array<{ id: string; venue: ExecutionVenue; isSimulated: boolean }>,
  ): Promise<Map<string, SlOnExchangeStatus>> {
    const out = new Map<string, SlOnExchangeStatus>();
    const activeVenue = this.getActiveVenue();
    for (const p of positions) {
      if (!p.isSimulated && p.venue === 'PAPER') out.set(p.id, activeVenue === 'PAPER' ? 'NOT_APPLICABLE' : 'UNWATCHED');
    }
    const exchangeIds = positions.filter((p) => !p.isSimulated && p.venue !== 'PAPER').map((p) => p.id);
    if (exchangeIds.length === 0) return out;
    try {
      const rows = await this.prisma.exchangeOrder.findMany({
        where: {
          positionId: { in: exchangeIds },
          role: { in: SL_ORDER_ROLES },
          status: { in: ['NEW', 'PARTIALLY_FILLED'] },
        },
        select: { positionId: true },
      });
      const covered = new Set(rows.map((r) => r.positionId));
      for (const id of exchangeIds) out.set(id, covered.has(id) ? 'CONFIRMED' : 'MISSING');
    } catch (err) {
      this.logger.warn(`SL status lookup for dashboard failed: ${err instanceof Error ? err.message : String(err)}`);
      for (const id of exchangeIds) out.set(id, 'UNKNOWN');
    }
    return out;
  }

  async updateBotConfig(dto: UpdateBotConfigDto) {
    await this.ensureAccount();
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      const account = await tx.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });
      const data: Prisma.PaperAccountUpdateInput = {};

      if (dto.botEnabled !== undefined) {
        if (dto.botEnabled) {
          if (account.circuitBreakerTripped) {
            throw new ConflictException(
              'Circuit Breaker กำลังล็อกอยู่ — กรุณาใช้คำสั่งปลดล็อก Circuit Breaker (resetCircuitBreaker) หลัง Reconcile ผ่าน',
            );
          }
          const activeVenue = this.getActiveVenue();
          const crossVenue = await tx.position.findMany({
            where: {
              accountId: PERSONAL_ACCOUNT_ID,
              status: { in: ['OPEN', 'CLOSING'] },
              isSimulated: false,
              venue: { not: activeVenue },
            },
            select: { id: true },
          });
          if (crossVenue.length > 0) {
            this.crossVenueLocked = true;
            throw new ConflictException(
              `ไม่สามารถปลดล็อกบอทได้: พบไม้ค้างจาก Venue อื่น (${crossVenue.map((p) => p.id).join(', ')})`,
            );
          }
          this.crossVenueLocked = false;
        }
        data.botEnabled = dto.botEnabled;
      }
      if (dto.turtleEnabled !== undefined) data.turtleEnabled = dto.turtleEnabled;
      if (dto.macroGuardEnabled !== undefined) data.macroGuardEnabled = dto.macroGuardEnabled;
      if (dto.strategyTimeframe !== undefined) data.strategyTimeframe = dto.strategyTimeframe;
      if (dto.skimMode !== undefined) data.skimMode = dto.skimMode;
      if (dto.skimTriggerPct !== undefined) data.skimTriggerPct = new Prisma.Decimal(dto.skimTriggerPct);
      if (dto.riskPerTradePct !== undefined) data.riskPerTradePct = new Prisma.Decimal(dto.riskPerTradePct);
      if (dto.maxDrawdownPct !== undefined) data.maxDrawdownPct = new Prisma.Decimal(dto.maxDrawdownPct);
      if (dto.costModel !== undefined) {
        if (this.execution?.isExchangeMode() && dto.costModel !== 'BINANCE_SPOT') {
          throw new BadRequestException('โหมด Spot OMS รองรับเฉพาะ costModel = BINANCE_SPOT เท่านั้น');
        }
        data.costModel = dto.costModel;
      }
      if (dto.notifyChannel !== undefined) data.notifyChannel = dto.notifyChannel;
      if (dto.notifyWebhookUrl !== undefined) data.notifyWebhookUrl = dto.notifyWebhookUrl || null;
      if (dto.lineUserId !== undefined) data.lineUserId = dto.lineUserId?.trim() || null;
      if (dto.lineChannelToken !== undefined) data.lineChannelToken = dto.lineChannelToken?.trim() || null;
      if (dto.notifyApiKey !== undefined) data.notifyApiKey = dto.notifyApiKey?.trim() || null;
      if (dto.notifyOnOpen !== undefined) data.notifyOnOpen = dto.notifyOnOpen;
      if (dto.notifyOnTrailLock !== undefined) data.notifyOnTrailLock = dto.notifyOnTrailLock;
      if (dto.notifyOnClose !== undefined) data.notifyOnClose = dto.notifyOnClose;
      if (dto.notifyOnCircuitBreaker !== undefined) data.notifyOnCircuitBreaker = dto.notifyOnCircuitBreaker;
      if (dto.notifyDailySummary !== undefined) data.notifyDailySummary = dto.notifyDailySummary;

      await tx.paperAccount.update({ where: { id: PERSONAL_ACCOUNT_ID }, data });
    }, MONEY_TX_OPTIONS);
    return this.getAccountState();
  }

  /**
   * Explicitly resets the Circuit Breaker after verifying cross-venue isolation,
   * zero CLOSING positions, and a clean exchange reconciliation.
   */
  async resetCircuitBreaker(opts?: { enableBot?: boolean }) {
    await this.ensureAccount();
    const activeVenue = this.getActiveVenue();

    const preCrossVenue = await this.prisma.position.findMany({
      where: {
        accountId: PERSONAL_ACCOUNT_ID,
        status: { in: ['OPEN', 'CLOSING'] },
        isSimulated: false,
        venue: { not: activeVenue },
      },
      select: { id: true },
    });
    if (preCrossVenue.length > 0) {
      this.crossVenueLocked = true;
      throw new ConflictException(
        `ไม่สามารถปลดล็อก Circuit Breaker ได้: พบไม้ค้างจาก Venue อื่น (${preCrossVenue.map((p) => p.id).join(', ')})`,
      );
    }

    const preClosing = await this.prisma.position.findMany({
      where: {
        accountId: PERSONAL_ACCOUNT_ID,
        status: 'CLOSING',
        isSimulated: false,
        venue: activeVenue,
      },
      select: { id: true },
    });
    if (preClosing.length > 0) {
      throw new ConflictException(
        `ไม่สามารถปลดล็อก Circuit Breaker ได้: พบไม้ค้างสถานะ CLOSING (${preClosing.map((p) => p.id).join(', ')})`,
      );
    }

    if (this.execution?.isExchangeMode()) {
      const report = await this.reconcileExchangeState();
      if (!report.ok) {
        throw new ConflictException(
          `ไม่สามารถปลดล็อก Circuit Breaker ได้: Exchange Reconciliation ไม่ผ่าน (${report.reasonTh ?? 'Drift/Missing SL'})`,
        );
      }
    }

    const enableBot = opts?.enableBot ?? true;
    const updatedAcc = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      const account = await tx.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });
      const crossVenue = await tx.position.findMany({
        where: {
          accountId: PERSONAL_ACCOUNT_ID,
          status: { in: ['OPEN', 'CLOSING'] },
          isSimulated: false,
          venue: { not: activeVenue },
        },
        select: { id: true },
      });
      if (crossVenue.length > 0) {
        this.crossVenueLocked = true;
        throw new ConflictException(
          `ไม่สามารถปลดล็อก Circuit Breaker ได้: พบไม้ค้างจาก Venue อื่น (${crossVenue.map((p) => p.id).join(', ')})`,
        );
      }
      const closing = await tx.position.findMany({
        where: {
          accountId: PERSONAL_ACCOUNT_ID,
          status: 'CLOSING',
          isSimulated: false,
          venue: activeVenue,
        },
        select: { id: true },
      });
      if (closing.length > 0) {
        throw new ConflictException(
          `ไม่สามารถปลดล็อก Circuit Breaker ได้: พบไม้ค้างสถานะ CLOSING (${closing.map((p) => p.id).join(', ')})`,
        );
      }

      const openMarginRows = await tx.position.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false },
        select: { marginUsedThb: true },
      });
      const lockedMargin = openMarginRows.reduce(
        (sum, r) => sum.plus(r.marginUsedThb.toString()),
        new Decimal(0),
      );
      const liveBotEquity = new Decimal(account.botBalanceThb.toString()).plus(lockedMargin);

      // reviews#63: only a DRAWDOWN trip re-anchors the peak (the owner acknowledges the loss). Resetting an
      // OPERATIONAL / USER_KILL / RECONCILE_MISMATCH trip (or a reset while not tripped) keeps the
      // peak, so the drawdown history cannot be wiped by an unrelated reset. If the kept peak is
      // already past the drawdown limit the trip is re-labelled DRAWDOWN and stays tripped.
      const reanchorPeak = account.circuitBreakerTripped && account.circuitBreakerKind === 'DRAWDOWN';
      const keptPeak = Decimal.max(new Decimal(account.botPeakEquityThb.toString()), liveBotEquity);
      if (!reanchorPeak) {
        const maxDd = new Decimal(account.maxDrawdownPct.toString());
        const ddPct = keptPeak.gt(0) ? keptPeak.minus(liveBotEquity).div(keptPeak).mul(100) : new Decimal(0);
        if (ddPct.gte(maxDd)) {
          const reason = `Drawdown แตะ ${ddPct.toFixed(2)}% (เกินเพดาน ${maxDd.toFixed(1)}%)`;
          await tx.paperAccount.update({
            where: { id: PERSONAL_ACCOUNT_ID },
            data: {
              botEnabled: false,
              circuitBreakerTripped: true,
              circuitBreakerReason: reason,
              circuitBreakerKind: 'DRAWDOWN',
            },
          });
          return { drawdownBlocked: reason };
        }
      }

      return tx.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: {
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          circuitBreakerKind: null,
          botEnabled: enableBot,
          botPeakEquityThb: new Prisma.Decimal((reanchorPeak ? liveBotEquity : keptPeak).toFixed(4)),
        },
      });
    }, MONEY_TX_OPTIONS);

    if ('drawdownBlocked' in updatedAcc) {
      throw new ConflictException(
        `ไม่สามารถปลดล็อก Circuit Breaker ได้: ${updatedAcc.drawdownBlocked} — เปลี่ยนเป็น Circuit Breaker ประเภท Drawdown แล้ว กดปลดล็อกอีกครั้งเพื่อยอมรับขาดทุนและตั้งจุดสูงสุดใหม่`,
      );
    }

    this.crossVenueLocked = false;
    this.lastReconcileFailKey = null;

    await this.dispatchAlert(updatedAcc, {
      event: 'CIRCUIT_BREAKER',
      title: '🔓 ปลดล็อก Circuit Breaker แล้ว',
      description: `${this.execution?.isExchangeMode() ? 'ตรวจยอด Binance (Reconcile) ผ่านแล้ว' : 'โหมด Paper (ไม่ต้องตรวจยอด Binance)'}${enableBot ? ' และเปิดบอทอัตโนมัติแล้ว' : ' (บอทยังพักอยู่)'}`,
      color: 'good',
    }).catch(() => undefined);

    const state = await this.getAccountState();
    return { ok: true, reconcileOk: true, ...state };
  }

  async transferWallet(dto: TransferWalletDto) {
    // reviews#53: in exchange mode this would only move numbers in the DB (no Binance transfer exists) and resize real orders.
    this.assertSimulatedFundsMode('โอนเงินระหว่างตู้เซฟกับพอร์ตบอท');
    await this.ensureAccount();
    const amount = new Decimal(dto.amountThb).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (amount.lte(0)) throw new BadRequestException('จำนวนเงินต้องมากกว่า 0 บาท');

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      const acc = await tx.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });
      const vault = new Decimal(acc.vaultBalanceThb.toString());
      const bot = new Decimal(acc.botBalanceThb.toString());
      const openMarginRows = await tx.position.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false },
        select: { marginUsedThb: true },
      });
      const openMargin = openMarginRows.reduce(
        (sum, r) => sum.plus(r.marginUsedThb.toString()),
        new Decimal(0),
      );

      if (dto.direction === 'VAULT_TO_BOT') {
        if (vault.lt(amount)) throw new BadRequestException('ยอดในตู้เซฟ (Safe Vault) ไม่พอ');
        const nextVault = vault.minus(amount);
        const nextBot = bot.plus(amount);
        const eqAfter = nextBot.plus(openMargin);
        const nextHwm = new Decimal(acc.botHighWaterMarkThb.toString()).plus(amount);
        const nextPeak = Decimal.max(new Decimal(acc.botPeakEquityThb.toString()).plus(amount), eqAfter);
        await tx.paperAccount.update({
          where: { id: PERSONAL_ACCOUNT_ID },
          data: {
            vaultBalanceThb: new Prisma.Decimal(nextVault.toFixed(4)),
            botBalanceThb: new Prisma.Decimal(nextBot.toFixed(4)),
            botHighWaterMarkThb: new Prisma.Decimal(nextHwm.toFixed(4)),
            botPeakEquityThb: new Prisma.Decimal(nextPeak.toFixed(4)),
          },
        });
        await tx.ledgerEntry.createMany({
          data: buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, [
            { wallet: 'VAULT', type: 'VAULT_TO_BOT', amountThb: amount.neg(), balanceAfter: nextVault, memo: `โอนจากตู้เซฟเข้าพอร์ตบอท ฿${amount.toFixed(2)}` },
            { wallet: 'BOT_FREE', type: 'VAULT_TO_BOT', amountThb: amount, balanceAfter: nextBot, memo: `รับเงินเติมทุนจากตู้เซฟ ฿${amount.toFixed(2)}` },
          ]),
        });
      } else {
        if (bot.lt(amount)) throw new BadRequestException('ยอดว่างในพอร์ตบอท (Bot Wallet) ไม่พอ');
        const nextVault = vault.plus(amount);
        const nextBot = bot.minus(amount);
        const eqBefore = bot.plus(openMargin);
        const eqAfter = nextBot.plus(openMargin);
        const scale = eqBefore.gt(0) ? Decimal.max(new Decimal(0), eqAfter).div(eqBefore) : new Decimal(0);
        const nextHwm = new Decimal(acc.botHighWaterMarkThb.toString()).mul(scale);
        const nextPeak = new Decimal(acc.botPeakEquityThb.toString()).mul(scale);
        await tx.paperAccount.update({
          where: { id: PERSONAL_ACCOUNT_ID },
          data: {
            vaultBalanceThb: new Prisma.Decimal(nextVault.toFixed(4)),
            botBalanceThb: new Prisma.Decimal(nextBot.toFixed(4)),
            botHighWaterMarkThb: new Prisma.Decimal(nextHwm.toFixed(4)),
            botPeakEquityThb: new Prisma.Decimal(nextPeak.toFixed(4)),
          },
        });
        await tx.ledgerEntry.createMany({
          data: buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, [
            { wallet: 'BOT_FREE', type: 'BOT_TO_VAULT', amountThb: amount.neg(), balanceAfter: nextBot, memo: `ถอนจากพอร์ตบอทเก็บเข้าตู้เซฟ ฿${amount.toFixed(2)}` },
            { wallet: 'VAULT', type: 'BOT_TO_VAULT', amountThb: amount, balanceAfter: nextVault, memo: `รับเงินเก็บเข้าตู้เซฟจากพอร์ตบอท ฿${amount.toFixed(2)}` },
          ]),
        });
      }
    }, MONEY_TX_OPTIONS);

    return this.getAccountState();
  }

  async depositFunds(dto: DepositVaultDto) {
    // reviews#53: a simulated deposit in exchange mode inflates botFree and the 1R size of real orders.
    this.assertSimulatedFundsMode('เติมเงินจำลอง');
    await this.ensureAccount();
    const amount = new Decimal(dto.amountThb).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (amount.lte(0)) throw new BadRequestException('จำนวนเงินฝากต้องมากกว่า 0 บาท');

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      const acc = await tx.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });
      const vault = new Decimal(acc.vaultBalanceThb.toString());
      const bot = new Decimal(acc.botBalanceThb.toString());

      const toBot = dto.splitHalfToBot ? amount.div(2).toDecimalPlaces(2, Decimal.ROUND_HALF_UP) : new Decimal(0);
      const toVault = amount.minus(toBot);
      const nextVault = vault.plus(toVault);
      const nextBot = bot.plus(toBot);

      await tx.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: {
          vaultBalanceThb: new Prisma.Decimal(nextVault.toFixed(4)),
          botBalanceThb: new Prisma.Decimal(nextBot.toFixed(4)),
          initialVaultThb: new Prisma.Decimal(new Decimal(acc.initialVaultThb.toString()).plus(toVault).toFixed(4)),
          initialBotThb: new Prisma.Decimal(new Decimal(acc.initialBotThb.toString()).plus(toBot).toFixed(4)),
          botHighWaterMarkThb: new Prisma.Decimal(new Decimal(acc.botHighWaterMarkThb.toString()).plus(toBot).toFixed(4)),
          botPeakEquityThb: new Prisma.Decimal(new Decimal(acc.botPeakEquityThb.toString()).plus(toBot).toFixed(4)),
        },
      });

      const legs = [
        { wallet: 'VAULT' as const, type: 'DEPOSIT' as const, amountThb: toVault, balanceAfter: nextVault, memo: `ฝากเงินเพิ่มเข้าตู้เซฟ ฿${toVault.toFixed(2)}` },
        ...(toBot.gt(0)
          ? [{ wallet: 'BOT_FREE' as const, type: 'DEPOSIT' as const, amountThb: toBot, balanceAfter: nextBot, memo: `ฝากเงินเพิ่มเข้าพอร์ตบอท ฿${toBot.toFixed(2)}` }]
          : []),
        { wallet: 'EXTERNAL' as const, type: 'DEPOSIT' as const, amountThb: amount.neg(), memo: `แหล่งเงินฝากภายนอก ฿${amount.toFixed(2)}` },
      ];
      await tx.ledgerEntry.createMany({ data: buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, legs) });
    }, MONEY_TX_OPTIONS);

    return this.getAccountState();
  }

  private assertSimulatedFundsMode(actionTh: string): void {
    if (this.execution?.isExchangeMode()) {
      throw new BadRequestException(
        `ห้าม${actionTh}ในโหมด ${this.execution.getMode()}: ยอดเงินต้องมาจาก Binance เท่านั้น (ฝาก/ถอน USDT บน Binance แล้วกด Reconcile)`,
      );
    }
  }

  private isFreshQuote(latest: BtcTick | null): latest is BtcTick {
    if (!latest || !latest.hasBook) return false;
    if (!latest.updatedAt) return false;
    const ts = Date.parse(latest.updatedAt);
    return Number.isFinite(ts) && Date.now() - ts <= 15_000;
  }

  async openPosition(dto: OpenPositionDto) {
    // reviews#62: hard-blocked in BINANCE_LIVE with no env override; close/kill-switch stay available.
    if (this.execution?.getMode() === 'BINANCE_LIVE') {
      throw new ConflictException(
        'โหมด BINANCE_LIVE ไม่อนุญาตให้เปิดไม้ MANUAL — เปิดได้เฉพาะ PAPER และ BINANCE_TESTNET',
      );
    }
    const latest = this.market.getLatest();
    if (!this.isFreshQuote(latest)) {
      throw new ConflictException('ราคาสด Bid/Ask จาก Binance ขาดหายหรือค้างเกิน 15 วินาที — กรุณารอสักครู่');
    }

    const entryPrice = dto.side === 'LONG' ? latest.bestAsk : latest.bestBid;
    const entry = new Decimal(entryPrice);
    const sl = dto.stopLoss ? new Decimal(dto.stopLoss) : dto.side === 'LONG' ? entry.mul('0.98') : entry.mul('1.02');
    const slDist = dto.side === 'LONG' ? entry.minus(sl) : sl.minus(entry);
    if (slDist.lte(0)) throw new BadRequestException('Stop Loss ต้องอยู่ฝั่งขาดทุนจากราคาเข้า');

    let tpDist: number | null = null;
    if (dto.takeProfit) {
      const tp = new Decimal(dto.takeProfit);
      const d = dto.side === 'LONG' ? tp.minus(entry) : entry.minus(tp);
      if (d.lte(0)) throw new BadRequestException('Take Profit ต้องอยู่ฝั่งกำไรจากราคาเข้า');
      tpDist = d.toNumber();
    }

    return this.openBotPosition({
      rule: 'MANUAL',
      isSimulated: false,
      side: dto.side,
      entryPrice: new Decimal(entryPrice).toFixed(2),
      slDistanceUsd: slDist.toNumber(),
      tpDistanceUsd: tpDist,
      explicitRiskThb: dto.riskThb ?? null,
      setupTag: dto.setupTag || 'Manual Override',
      entryNote: dto.entryNote || 'เปิดไม้มือจากหน้า Dashboard',
    });
  }

  async openBotPosition(params: OpenBotPositionParams) {
    await this.ensureAccount();
    const isSimulated = Boolean(params.isSimulated);
    if (!isSimulated && this.crossVenueLocked) {
      throw new ConflictException('Cross-venue lock active — ปฏิเสธการเปิดไม้ใหม่จนกว่าจะเคลียร์ไม้ค้าง');
    }
    if (!isSimulated && this.execution?.isExchangeMode()) {
      await this.assertVenueFiltersVerified();
    }
    if (!isSimulated && this.isFxTooStaleForEntry()) {
      // reviews#70: sizing and the THB ledger depend on USD/THB; a stale/fallback rate must not size a new trade.
      // Retryable (503, never 409): the bot keeps its once-per-bar claim only on a ConflictException, so a
      // 409 here would drop the bar's signal for good. Exits never pass through this gate.
      throw new ServiceUnavailableException(
        `อัตราแลกเปลี่ยน USD/THB ไม่อัปเดตเกิน ${this.getFxMaxStaleMs() / 3600_000} ชม. (อัปเดตล่าสุด ${this.market.getFxUpdatedAt() ?? 'ไม่เคย'}) — ปฏิเสธการเปิดไม้ใหม่ชั่วคราว ลองใหม่เมื่อ FX อัปเดต`,
      );
    }
    const fx = new Decimal(this.market.getUsdThb());
    let entry = new Decimal(params.entryPrice);
    const slDist = new Decimal(params.slDistanceUsd);
    if (entry.lte(0) || slDist.lte(0)) {
      throw new BadRequestException('Invalid entry price or stop-loss distance');
    }

    const targetVenue: ExecutionVenue =
      !isSimulated && this.execution?.isExchangeMode()
        ? (this.execution.getMode() as ExecutionVenue)
        : 'PAPER';

    const persistAndProtect = async (
      preExecuted: SpotOrderExecutionResult | null,
      entryIntentId: string | null,
      finalEntry: Decimal,
      noteWithExec: string,
    ) => {
      const slPrice = params.side === 'LONG' ? finalEntry.minus(slDist) : finalEntry.plus(slDist);
      const tpPrice =
        params.tpDistanceUsd && params.tpDistanceUsd > 0
          ? params.side === 'LONG'
            ? finalEntry.plus(params.tpDistanceUsd)
            : finalEntry.minus(params.tpDistanceUsd)
          : null;

      let created: { pos: Awaited<ReturnType<PrismaService['position']['create']>>; acc: PaperAccount } | null;
      try {
        created = await this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
          const acc = await tx.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });

          if (!preExecuted && !isSimulated && !this.isEntryAllowed(acc, params.rule)) {
            return null;
          }

          if (!preExecuted && !isSimulated && params.liveGuards) {
            const openLive = await tx.position.findMany({
              where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false },
            });
            if (params.liveGuards.maxOpenSameRule !== undefined) {
              const sameRule = openLive.filter((p) => p.rule === params.rule).length;
              if (sameRule >= params.liveGuards.maxOpenSameRule) return null;
            }
            if (params.liveGuards.forbidOppositeBotSide) {
              const hasOpposite = openLive.some((p) => p.rule !== 'MANUAL' && p.side !== params.side);
              if (hasOpposite) return null;
            }
          }

          const openLiveMarginRows = await tx.position.findMany({
            where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false },
            select: { marginUsedThb: true },
          });
          const marginInUse = openLiveMarginRows.reduce(
            (sum, r) => sum.plus(r.marginUsedThb.toString()),
            new Decimal(0),
          );

          const botFree = new Decimal(acc.botBalanceThb.toString());
          const botEquityBase = botFree.plus(marginInUse);
          const riskPct = new Decimal(acc.riskPerTradePct.toString());
          const riskBudget = computeEntryRiskThb({
            equityThb: botEquityBase,
            riskPerTradePct: riskPct,
            rule: params.rule,
            explicitRiskThb: params.explicitRiskThb,
          });
          // A zero budget (no equity) is refused by the bot-wallet checks / venue filters below.
          // SIM trades move no money: keep their old 1 THB floor so they never size to 0 BTC.
          let riskThb = isSimulated ? Decimal.max(new Decimal('1'), riskBudget.riskThb) : riskBudget.riskThb;
          if (!preExecuted && !isSimulated && riskBudget.cappedFromThb) {
            this.logger.warn(
              `MANUAL riskThb ${riskBudget.cappedFromThb.toFixed(2)} capped to 1R = ${riskThb.toFixed(2)} THB (${riskPct.toFixed(2)}% of equity)`,
            );
          }
          let riskUsd = fx.gt(0) ? riskThb.div(fx) : new Decimal('0.3');
          let quantityBtc = riskUsd.div(slDist);
          let notionalThb = quantityBtc.mul(finalEntry).mul(fx);
          let marginNeeded = new Decimal(0);
          const booking = preExecuted ? computeExchangeEntryBooking(preExecuted, fx) : null;

          if (!isSimulated) {
            if (acc.costModel === 'BINANCE_SPOT' && params.side === 'SHORT') {
              throw new BadRequestException('โหมด BINANCE_SPOT ไม่รองรับการเปิด SHORT');
            }
            if (!preExecuted && botFree.lte(0)) {
              throw new BadRequestException('ยอดว่างในพอร์ตบอท (Bot Wallet) ไม่พอสำหรับเปิดไม้');
            }

            if (preExecuted) {
              quantityBtc = new Decimal(preExecuted.netReceivedQtyBtc);
            } else {
              if (acc.costModel === 'BINANCE_SPOT' && notionalThb.gt(botFree)) {
                quantityBtc = botFree.div(finalEntry.mul(fx));
              }

              const filtered = applyVenueOrderFilters(quantityBtc, finalEntry, acc.costModel);
              if (!filtered.executable) {
                if (params.rule === 'MANUAL') {
                  throw new BadRequestException(filtered.reasonTh || 'ขนาดไม้ต่ำกว่าขั้นต่ำของตลาด');
                }
                this.logger.warn(filtered.reasonTh || 'Order below exchange floor — skipping entry');
                return null;
              }

              quantityBtc = filtered.qty;
            }
            notionalThb = quantityBtc.mul(finalEntry).mul(fx);
            riskUsd = quantityBtc.mul(slDist);
            riskThb = riskUsd.mul(fx).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

            if (booking) {
              // reviews#52: margin is what the BTC position actually cost, not net qty × price clamped to botFree.
              marginNeeded = booking.marginThb;
            } else if (acc.costModel === 'BINANCE_SPOT') {
              marginNeeded = Decimal.min(Decimal.max(0, botFree), notionalThb).toDecimalPlaces(4, Decimal.ROUND_DOWN);
            } else {
              marginNeeded = Decimal.max(riskThb.mul(2), notionalThb.div(5)).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
            }

            if (!preExecuted && botFree.lt(marginNeeded)) {
              throw new BadRequestException('ยอดว่างในพอร์ตบอท (Bot Wallet) ไม่พอสำหรับเปิดไม้');
            }
          }

          const pos = await tx.position.create({
            data: {
              accountId: PERSONAL_ACCOUNT_ID,
              symbol: PRIMARY_SYMBOL,
              venue: targetVenue,
              rule: params.rule,
              isSimulated,
              side: params.side,
              status: 'OPEN',
              entryPrice: new Prisma.Decimal(finalEntry.toFixed(2)),
              quantity: new Prisma.Decimal(quantityBtc.toFixed(8)),
              marginUsedThb: new Prisma.Decimal(marginNeeded.toFixed(4)),
              initialRiskUsd: new Prisma.Decimal(riskUsd.toFixed(6)),
              initialRiskThb: new Prisma.Decimal(riskThb.toFixed(4)),
              fxRateAtEntry: new Prisma.Decimal(fx.toFixed(4)),
              ...(booking ? { entryFeeUsd: new Prisma.Decimal(booking.entryFeeUsd.toFixed(6)) } : {}),
              initialStopLoss: new Prisma.Decimal(slPrice.toFixed(2)),
              stopLoss: new Prisma.Decimal(slPrice.toFixed(2)),
              takeProfit: tpPrice ? new Prisma.Decimal(tpPrice.toFixed(2)) : null,
              session: classifyBangkokSession(new Date()),
              setupTag: params.setupTag,
              entryNote: noteWithExec,
            },
          });

          if (entryIntentId) {
            await tx.exchangeOrder.update({
              where: { id: entryIntentId },
              data: {
                positionId: pos.id,
                bookedQty: new Prisma.Decimal(preExecuted!.netReceivedQtyBtc),
              },
            });
          }

          const initialSlClientId =
            targetVenue === 'PAPER' ? buildDeterministicClientOrderId('sl', pos.id, 'SELL') : null;
          if (pos.stopLoss != null) {
            await tx.positionStopEvent.create({
              data: {
                positionId: pos.id,
                stopLoss: pos.stopLoss,
                stopClientOrderId: initialSlClientId,
                effectiveFrom: pos.openedAt,
              },
            });
          }

          if (!isSimulated && booking && booking.spentThb.gt(0)) {
            // reviews#52: BOT_FREE pays the USDT that actually left the exchange account.
            const nextBotFree = botFree.minus(booking.spentThb);
            if (nextBotFree.lt(0)) {
              this.logger.error(
                `Exchange BUY spent ฿${booking.spentThb.toFixed(4)} > ledger botFree ฿${botFree.toFixed(4)} — booking reality (botFree ${nextBotFree.toFixed(4)})`,
              );
            }
            // Dust leaves tradeable equity without being a loss: move peak/HWM down by the same amount
            // (same treatment as a profit skim) so it never shows up as drawdown.
            const peakAfter = new Decimal(acc.botPeakEquityThb.toString()).minus(booking.dustThb);
            const hwmAfter = new Decimal(acc.botHighWaterMarkThb.toString()).minus(booking.dustThb);
            await tx.paperAccount.update({
              where: { id: PERSONAL_ACCOUNT_ID },
              data: {
                botBalanceThb: new Prisma.Decimal(nextBotFree.toFixed(4)),
                ...(booking.dustThb.gt(0)
                  ? {
                      botPeakEquityThb: new Prisma.Decimal(Decimal.max(0, peakAfter).toFixed(4)),
                      botHighWaterMarkThb: new Prisma.Decimal(Decimal.max(0, hwmAfter).toFixed(4)),
                    }
                  : {}),
              },
            });
            await tx.ledgerEntry.createMany({
              data: buildBalancedJournalRows(
                PERSONAL_ACCOUNT_ID,
                [
                  { wallet: 'BOT_FREE', type: 'MARGIN_LOCK', amountThb: booking.spentThb.neg(), balanceAfter: nextBotFree, memo: `จ่าย USDT จริงซื้อ ${preExecuted!.executedQtyBtc} BTC (${params.rule}) orderId=${preExecuted!.exchangeOrderId}` },
                  { wallet: 'BOT_MARGIN', type: 'MARGIN_LOCK', amountThb: marginNeeded, memo: `Margin ไม้ ${params.side} ${booking.netQtyBtc.toFixed(5)} BTC @ $${finalEntry.toFixed(2)}` },
                  ...(booking.feeThb.gt(0)
                    ? [{ wallet: 'FEES' as const, type: 'EXECUTION_FEE' as const, amountThb: booking.feeThb, memo: `ค่าธรรมเนียมซื้อจริง ${preExecuted!.commission ?? '0'} ${preExecuted!.commissionAsset ?? ''}`.trim() }]
                    : []),
                  ...(booking.dustThb.gt(0)
                    ? [{ wallet: 'BTC_DUST' as const, type: 'MARGIN_LOCK' as const, amountThb: booking.dustThb, memo: `BTC dust ${booking.dustBtc.toFixed(8)} BTC (ต่ำกว่า 1 step ขาย/วาง SL ไม่ได้ — เป็นทรัพย์สิน ไม่ใช่ขาดทุน)` }]
                    : []),
                ],
                pos.id,
              ),
            });
          } else if (!isSimulated && marginNeeded.gt(0)) {
            const nextBotFree = botFree.minus(marginNeeded);
            await tx.paperAccount.update({
              where: { id: PERSONAL_ACCOUNT_ID },
              data: { botBalanceThb: new Prisma.Decimal(nextBotFree.toFixed(4)) },
            });
            await tx.ledgerEntry.createMany({
              data: buildBalancedJournalRows(
                PERSONAL_ACCOUNT_ID,
                [
                  { wallet: 'BOT_FREE', type: 'MARGIN_LOCK', amountThb: marginNeeded.neg(), balanceAfter: nextBotFree, memo: `ล็อก Margin เปิดไม้ ${params.side} BTC (${params.rule})` },
                  { wallet: 'BOT_MARGIN', type: 'MARGIN_LOCK', amountThb: marginNeeded, memo: `Margin ไม้ ${params.side} BTC @ $${finalEntry.toFixed(2)}` },
                ],
                pos.id,
              ),
            });
          }

          if (params.rule === 'TURTLE_H4') {
            const shadowSide: Side = params.side === 'LONG' ? 'SHORT' : 'LONG';
            const shadowSl = shadowSide === 'LONG' ? finalEntry.minus(slDist) : finalEntry.plus(slDist);
            await tx.shadowTrade.create({
              data: {
                accountId: PERSONAL_ACCOUNT_ID,
                sourcePositionId: pos.id,
                symbol: PRIMARY_SYMBOL,
                rule: params.rule,
                isSimulated,
                side: shadowSide,
                status: 'OPEN',
                entryPrice: new Prisma.Decimal(finalEntry.toFixed(2)),
                slDistanceUsd: new Prisma.Decimal(slDist.toFixed(6)),
                stopLoss: new Prisma.Decimal(shadowSl.toFixed(2)),
                takeProfit: null,
              },
            });
          }

          return { pos, acc };
        }, MONEY_TX_OPTIONS);
      } catch (txErr) {
        if (preExecuted) {
          const errMsg = txErr instanceof Error ? txErr.message : String(txErr);
          this.logger.error(
            `CRITICAL ORPHAN FILL: Binance orderId=${preExecuted.exchangeOrderId} (${preExecuted.netReceivedQtyBtc} BTC) filled but DB tx failed: ${errMsg}`,
          );
          const orphanSlStop = Decimal.max('0.01', slPrice).toFixed(2);
          await this.placeEmergencyOrphanSl(
            preExecuted.netReceivedQtyBtc,
            orphanSlStop,
            finalEntry.toFixed(2),
            targetVenue,
            preExecuted.clientOrderId,
          );
          let updatedAcc: PaperAccount | null = null;
          try {
            updatedAcc = await this.prisma.paperAccount.update({
              where: { id: PERSONAL_ACCOUNT_ID },
              data: {
                botEnabled: false,
                circuitBreakerTripped: true,
                circuitBreakerReason: `Orphan Fill: Binance orderId=${preExecuted.exchangeOrderId} สำเร็จแต่บันทึก DB ไม่สำเร็จ`,
                circuitBreakerKind: 'OPERATIONAL',
              },
            });
          } catch {
            // Best-effort DB CB trip; alert MUST still fire outside try
          }
          await this.dispatchAlert(updatedAcc, {
            event: 'CIRCUIT_BREAKER',
            title: '🚨 CRITICAL ORPHAN FILL — ล็อกบอททันที!',
            description: `ซื้อ ${preExecuted.netReceivedQtyBtc} BTC บน Binance (orderId=${preExecuted.exchangeOrderId}) สำเร็จ แต่ DB transaction ล้มเหลว: ${errMsg}`,
            color: 'bad',
            fields: [
              { name: 'clientOrderId', value: preExecuted.clientOrderId },
              { name: 'ราคา Fill', value: `$${preExecuted.avgFillPriceUsd}` },
            ],
          }).catch((alertErr) =>
            this.logger.warn(`Orphan fill alert failed: ${alertErr instanceof Error ? alertErr.message : String(alertErr)}`),
          );
          // 409 = final for this bar: any other error makes the bot release its claim and buy again (reviews#89)
          throw new ConflictException(
            `ซื้อ ${preExecuted.netReceivedQtyBtc} BTC สำเร็จแต่บันทึก DB ไม่สำเร็จ (${preExecuted.clientOrderId}): ${errMsg}`,
            { cause: txErr },
          );
        }
        throw txErr;
      }

      if (!created) return null;

      if (!isSimulated && preExecuted && this.execution?.isExchangeMode() && created.pos.side === 'LONG' && created.pos.stopLoss) {
        const stopPriceStr = new Decimal(created.pos.stopLoss.toString()).toFixed(2);
        try {
          const slPlaced = await this.placeTrackedStopLossOrder({
            positionId: created.pos.id,
            venue: targetVenue,
            role: 'INITIAL_SL',
            prefix: 'sl',
            symbol: created.pos.symbol,
            quantityBtc: new Decimal(created.pos.quantity.toString()).toFixed(5),
            stopPriceUsd: stopPriceStr,
          });
          await this.prisma.positionStopEvent.updateMany({
            where: { positionId: created.pos.id, stopClientOrderId: null },
            data: { stopClientOrderId: slPlaced.clientOrderId },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.error(`Failed to place server-side SL for ${created.pos.id}: ${msg}`);
          await this.tripUnprotectedStopBreaker(
            created.acc,
            '⚠️ วาง Server-side Stop-Loss บน Binance ไม่สำเร็จ!',
            `Position ${created.pos.id} เปิดอยู่โดยยังไม่มีคำสั่ง SL ค้างบนกระดาน: ${msg}`,
            `วาง SL อัตโนมัติไม่สำเร็จสำหรับไม้ ${created.pos.id}`,
          );
        }
      }

      return created;
    };

    let created: { pos: Awaited<ReturnType<PrismaService['position']['create']>>; acc: PaperAccount } | null = null;

    // Critical section (#27 / Lesson #31): cover BUY + DB position.create + INITIAL_SL in one runSerialized lock
    if (!isSimulated && this.execution?.isExchangeMode()) {
      created = await this.runSerialized(async () => {
        const preAcc = await this.prisma.paperAccount.findUniqueOrThrow({
          where: { id: PERSONAL_ACCOUNT_ID },
        });
        if (!this.isEntryAllowed(preAcc, params.rule)) {
          return null;
        }
        if (preAcc.costModel !== 'BINANCE_SPOT') {
          throw new BadRequestException('ExecutionAdapter รองรับเฉพาะโหมด BINANCE_SPOT ในระยะนี้');
        }
        if (params.side === 'SHORT') {
          throw new BadRequestException('โหมด BINANCE_SPOT ไม่รองรับการเปิด SHORT');
        }

        const unresolvedEntry = await this.prisma.exchangeOrder.findMany({
          where: {
            venue: targetVenue,
            role: 'ENTRY_BUY',
            status: { in: ['PENDING', 'UNKNOWN'] },
          },
        });
        if (unresolvedEntry.length > 0) {
          const ids = unresolvedEntry.map((o) => o.clientOrderId).join(', ');
          await this.tripUnprotectedStopBreaker(
            preAcc,
            '🚨 พบคำสั่งซื้อที่ยังไม่ทราบผลค้างอยู่ (PENDING/UNKNOWN)',
            `ปฏิเสธการซื้อซ้ำจนกว่าจะ Reconcile คำสั่ง: ${ids}`,
            `Unresolved ENTRY_BUY intents: ${ids}`,
          );
          throw new ConflictException(`พบคำสั่งซื้อค้างสถานะ ${ids} — ปฏิเสธการเปิดไม้ซ้ำ`);
        }
        // A BUY that filled but never got a position (reviews#89). Reconcile trips on the same rows, up to 5 min later.
        const unbookedEntry = (
          await this.prisma.exchangeOrder.findMany({
            where: { venue: targetVenue, role: 'ENTRY_BUY', positionId: null, executedQty: { gt: 0 } },
          })
        ).filter((o) => !o.positionId && new Decimal(o.executedQty?.toString() ?? '0').gt(0));
        if (unbookedEntry.length > 0) {
          const ids = unbookedEntry.map((o) => o.clientOrderId).join(', ');
          await this.tripUnprotectedStopBreaker(
            preAcc,
            '🚨 พบคำสั่งซื้อที่ fill แล้วแต่ไม่มีไม้ในระบบ',
            `ปฏิเสธการซื้อซ้ำจนกว่าจะตรวจคำสั่ง: ${ids}`,
            `Filled ENTRY_BUY without a position: ${ids}`,
          );
          throw new ConflictException(`คำสั่งซื้อ ${ids} fill แล้วแต่ไม่มีไม้ในระบบ — ปฏิเสธการเปิดไม้ซ้ำ`);
        }

        if (params.liveGuards) {
          const preOpenLive = await this.prisma.position.findMany({
            where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false },
          });
          if (
            params.liveGuards.maxOpenSameRule !== undefined &&
            preOpenLive.filter((p) => p.rule === params.rule).length >= params.liveGuards.maxOpenSameRule
          ) {
            return null;
          }
          if (
            params.liveGuards.forbidOppositeBotSide &&
            preOpenLive.some((p) => p.rule !== 'MANUAL' && p.side !== params.side)
          ) {
            return null;
          }
        }

        const preOpenMarginRows = await this.prisma.position.findMany({
          where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false },
          select: { marginUsedThb: true },
        });
        const preMarginInUse = preOpenMarginRows.reduce(
          (sum, r) => sum.plus(r.marginUsedThb.toString()),
          new Decimal(0),
        );
        const preBotFree = new Decimal(preAcc.botBalanceThb.toString());
        if (preBotFree.lte(0)) {
          throw new BadRequestException('ยอดว่างในพอร์ตบอท (Bot Wallet) ไม่พอสำหรับเปิดไม้');
        }
        const preEquity = preBotFree.plus(preMarginInUse);
        const preRiskPct = new Decimal(preAcc.riskPerTradePct.toString());
        const preBudget = computeEntryRiskThb({
          equityThb: preEquity,
          riskPerTradePct: preRiskPct,
          rule: params.rule,
          explicitRiskThb: params.explicitRiskThb,
        });
        const preRiskThb = preBudget.riskThb;
        if (preBudget.cappedFromThb) {
          this.logger.warn(
            `MANUAL riskThb ${preBudget.cappedFromThb.toFixed(2)} capped to 1R = ${preRiskThb.toFixed(2)} THB (${preRiskPct.toFixed(2)}% of equity)`,
          );
        }
        if (preRiskThb.lte(0)) {
          if (params.rule === 'MANUAL') {
            throw new BadRequestException('ความเสี่ยงต่อไม้ (riskThb) ต้องมากกว่า 0 บาท');
          }
          this.logger.warn('Risk budget is 0 THB — skipping entry');
          return null;
        }
        const preRiskUsd = fx.gt(0) ? preRiskThb.div(fx) : new Decimal('0.3');
        const maxSlipBps = this.getConfiguredMaxSlippageBps();
        const buyLimitPrice = new Decimal(computeLimitIocPrice('BUY', params.entryPrice, maxSlipBps));
        // Worst-case USDT for the IOC BUY: every unit at the limit price plus a taker fee in USDT. The fee
        // stays in the cap on purpose (spend <= ledger free whatever asset the fee is taken in); the
        // exchange-side check below trips only on the fee-less spend (evaluatePreBuyUsdt).
        const worstCaseUnitThb = buyLimitPrice.mul(fx).mul(new Decimal(1).plus(SPOT_TAKER_FEE_RATE));
        let preQty = preRiskUsd.div(slDist);
        if (preQty.mul(worstCaseUnitThb).gt(preBotFree)) {
          // reviews#52: cap so the real spend (booked as margin) can never exceed the ledger's free cash.
          preQty = preBotFree.div(worstCaseUnitThb);
        }
        const preFiltered = applyVenueOrderFilters(preQty, entry, preAcc.costModel);
        if (!preFiltered.executable) {
          if (params.rule === 'MANUAL') {
            throw new BadRequestException(preFiltered.reasonTh || 'ขนาดไม้ต่ำกว่าขั้นต่ำของตลาด');
          }
          this.logger.warn(preFiltered.reasonTh || 'Order below exchange floor — skipping entry');
          return null;
        }

        const preSlPrice = entry.minus(slDist);
        if (preSlPrice.lte(0)) {
          throw new BadRequestException('Stop Loss distance exceeds entry price');
        }
        // Net qty after the 0.1% BTC fee and step floor is what the INITIAL_SL must cover
        const netQtyAfterFee = preFiltered.qty.mul('0.999').toDecimalPlaces(5, Decimal.ROUND_DOWN);
        const slNotionalCheck = checkSpotStopLossMinNotional(netQtyAfterFee, preSlPrice);
        if (!slNotionalCheck.ok) {
          if (params.rule === 'MANUAL') {
            throw new BadRequestException(slNotionalCheck.reasonTh);
          }
          this.logger.warn(slNotionalCheck.reasonTh ?? 'SL notional below Binance Spot minimum');
          return null;
        }

        // reviews#53: the exchange must hold the USDT the ledger thinks the bot has. A shortfall means the
        // ledger and Binance disagree: refuse, alert and lock (never trade around it). See evaluatePreBuyUsdt
        // for why only the fee-less spend trips the breaker.
        let exchangeFreeUsdt: Decimal;
        try {
          const { balances } = await this.execution!.getExchangeBalances();
          exchangeFreeUsdt = new Decimal(balances.find((b) => b.asset.toUpperCase() === 'USDT')?.free ?? '0');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn(`Pre-BUY USDT balance check failed: ${msg}`);
          throw new ServiceUnavailableException(`อ่านยอด USDT จาก Binance ไม่สำเร็จก่อนส่งคำสั่งซื้อ — ยกเลิกรอบนี้ (${msg})`);
        }
        const usdtCheck = evaluatePreBuyUsdt(preFiltered.qty, buyLimitPrice, exchangeFreeUsdt);
        if (usdtCheck.verdict === 'SHORTFALL') {
          const detail = `ต้องใช้ ~$${usdtCheck.maxSpendUsdt.toFixed(2)} แต่ USDT ว่างบน Binance มี $${exchangeFreeUsdt.toFixed(2)} (สมุดบัญชีบอทมี ฿${preBotFree.toFixed(2)})`;
          await this.tripUnprotectedStopBreaker(
            preAcc,
            '🚨 USDT บน Binance ไม่พอสำหรับคำสั่งซื้อ — ล็อกบอท',
            `ปฏิเสธ BUY ${preFiltered.qty.toFixed(5)} BTC: ${detail}`,
            `Pre-BUY USDT shortfall: need ${usdtCheck.maxSpendUsdt.toFixed(2)} USDT, free ${exchangeFreeUsdt.toFixed(2)} USDT`,
            undefined,
            'RECONCILE_MISMATCH',
          );
          throw new ConflictException(`USDT บน Binance ไม่พอ: ${detail}`);
        }
        if (usdtCheck.verdict === 'FEE_BAND') {
          this.logger.warn(
            `Pre-BUY USDT inside the fee band: max spend ${usdtCheck.maxSpendUsdt.toFixed(2)}, with fee ${usdtCheck.withFeeUsdt.toFixed(2)}, free ${exchangeFreeUsdt.toFixed(2)} USDT — refusing this size, no trip`,
          );
          throw new ServiceUnavailableException(
            `USDT ว่างบน Binance ($${exchangeFreeUsdt.toFixed(2)}) พอสำหรับราคา Limit ($${usdtCheck.maxSpendUsdt.toFixed(2)}) แต่ไม่พอเผื่อค่าธรรมเนียม ($${usdtCheck.withFeeUsdt.toFixed(2)}) — ไม่ส่งคำสั่งรอบนี้ ไม่ล็อกบอท`,
          );
        }

        const latestQuote = this.market.getLatest();
        const quoteAgeMs =
          latestQuote?.updatedAt && Number.isFinite(Date.parse(latestQuote.updatedAt))
            ? Math.max(0, Date.now() - Date.parse(latestQuote.updatedAt))
            : null;
        const intent = await this.createOrderIntent({
          positionId: null,
          venue: targetVenue,
          role: 'ENTRY_BUY',
          side: 'BUY',
          prefix: 'eb',
          origQty: preFiltered.qty.toFixed(5),
          requestedLimit: buyLimitPrice.toFixed(2),
          refPriceAtSend: params.entryPrice,
          quoteAgeMs,
        });

        let execRes: SpotOrderExecutionResult | null = null;
        try {
          execRes = await this.execution!.executeSpotOrder({
            symbol: PRIMARY_SYMBOL,
            side: 'BUY',
            quantityBtc: preFiltered.qty.toFixed(5),
            signalPriceUsd: params.signalPriceUsd ?? params.entryPrice,
            referenceBookPriceUsd: params.entryPrice,
            clientOrderId: intent.clientOrderId,
            maxSlippageBps: maxSlipBps,
            timeInForce: 'FOK',
          });
          // The reply is the truth: a failed row save must not hide a fill from the booking below (reviews#90)
          await this.syncOrderIntentFromExecResult(intent.id, execRes).catch((saveErr) => {
            this.logger.error(`Saving ENTRY_BUY ${intent.clientOrderId} failed: ${saveErr instanceof Error ? saveErr.message : String(saveErr)}`);
            this.scheduleReconcileRetry();
          });
        } catch (err) {
          if (err instanceof ExchangeOrderRejectedError) {
            await this.prisma.exchangeOrder.update({
              where: { id: intent.id },
              data: { status: 'REJECTED', rejectReason: err.message.slice(0, 240) },
            });
            throw err;
          }
          await this.prisma.exchangeOrder
            .update({
              where: { id: intent.id },
              data: { status: 'UNKNOWN', rejectReason: err instanceof Error ? err.message.slice(0, 240) : 'UNKNOWN' },
            })
            .catch((saveErr) => {
              // The row stays PENDING, which blocks entries as well; the poll below still has to run
              this.logger.error(`Marking ENTRY_BUY ${intent.clientOrderId} UNKNOWN failed: ${saveErr instanceof Error ? saveErr.message : String(saveErr)}`);
            });
          const polled = await this.pollUnknownOrder(
            PRIMARY_SYMBOL,
            intent.clientOrderId,
            intent.id,
            params.signalPriceUsd ?? params.entryPrice,
            'BUY',
            targetVenue,
          );
          if (polled.outcome === 'found') {
            execRes = polled.execRes;
          } else if (polled.outcome === 'not_found') {
            execRes = {
              mode: targetVenue,
              exchangeOrderId: null,
              clientOrderId: intent.clientOrderId,
              status: 'EXPIRED',
              executedQtyBtc: '0.00000',
              netReceivedQtyBtc: '0.00000',
              avgFillPriceUsd: '0.00',
              commissionUsd: '0.000000',
              signalPriceUsd: params.signalPriceUsd ?? params.entryPrice,
              slippageBps: '0.00',
              latencyMs: 0,
              rawFillsCount: 0,
              executedAt: new Date().toISOString(),
              rejectReason: 'not_found_after_unknown_poll',
            };
          } else {
            this.scheduleReconcileRetry();
            await this.tripUnprotectedStopBreaker(
              preAcc,
              '🚨 คำสั่งซื้อ BUY ไม่ทราบผล (UNKNOWN) — ล็อกบอททันที!',
              `Order ${intent.clientOrderId} timeout/5xx และ query ไม่สำเร็จ: ${polled.lastError instanceof Error ? polled.lastError.message : String(polled.lastError ?? 'UNKNOWN')}`,
              `ENTRY_BUY UNKNOWN (${intent.clientOrderId})`,
            );
            throw new ConflictException(
              `คำสั่งซื้อ ${intent.clientOrderId} ยังไม่ทราบผลจาก Binance — ล็อกบอทเพื่อรอ Reconcile`,
            );
          }
        }

        if (
          !execRes ||
          execRes.status === 'EXPIRED' ||
          execRes.status === 'REJECTED' ||
          new Decimal(execRes.executedQtyBtc).lte(0) ||
          new Decimal(execRes.netReceivedQtyBtc).lte(0)
        ) {
          this.logger.warn(
            `Spot entry skipped (${execRes?.status ?? 'UNKNOWN'}): ${execRes?.rejectReason ?? `clientOrderId=${intent.clientOrderId}`}`,
          );
          if (params.rule === 'MANUAL') {
            throw new ConflictException(execRes?.rejectReason ?? `คำสั่งซื้อไม่สำเร็จ (${execRes?.status ?? 'UNKNOWN'})`);
          }
          return null;
        }

        const filledEntry = new Decimal(execRes.avgFillPriceUsd);
        const execNote = `${params.entryNote} [EXEC:${execRes.mode} orderId=${execRes.exchangeOrderId} slip=${execRes.slippageBps}bps ${execRes.latencyMs}ms]`;
        return persistAndProtect(execRes, intent.id, filledEntry, execNote);
      });
    } else {
      created = await persistAndProtect(null, null, entry, params.entryNote);
    }

    if (!created) return null;
    entry = new Decimal(created.pos.entryPrice.toString());
    const finalSl = created.pos.stopLoss ? new Decimal(created.pos.stopLoss.toString()) : entry.minus(slDist);
    const finalTp = created.pos.takeProfit ? new Decimal(created.pos.takeProfit.toString()) : null;

    if (created.acc.notifyOnOpen) {
      const simPrefix = isSimulated ? '[SIM ฝึกซ้อม] ' : '';
      const qtyBtc = new Decimal(created.pos.quantity.toString());
      const notionalThb = qtyBtc.mul(entry).mul(fx);
      void this.dispatchAlert(created.acc, {
        event: 'POSITION_OPENED',
        venue: created.pos.venue,
        title: openCardTitleTh(params.side, params.rule, simPrefix),
        description: params.entryNote,
        color: params.side === 'LONG' ? 'good' : 'bad',
        fields: [
          { name: 'ราคาเข้า', value: `$${fmtMoney(entry.toFixed(2), 2)}` },
          { name: 'ขนาดไม้', value: `${qtyBtc.toFixed(5)} BTC · ใช้เงิน ≈ ฿${fmtMoney(notionalThb.toFixed(2))}` },
          {
            name: params.rule === 'TURTLE_H4' ? 'จุดตัดขาดทุนเริ่มต้น (2×ATR)' : 'จุดตัดขาดทุนเริ่มต้น',
            value: `$${fmtMoney(finalSl.toFixed(2), 2)}`,
          },
          { name: 'ทางออก', value: finalTp ? `TP $${fmtMoney(finalTp.toFixed(2), 2)}` : 'เลื่อนตาม Donchian 10' },
          { name: 'ถ้าโดน SL เสียราว (1R)', value: `฿${fmtMoney(Number(created.pos.initialRiskThb), 2)}` },
        ],
      });
    }

    return created.pos;
  }

  /**
   * Ratchets Donchian 10 trailing stop for all open TURTLE_H4 positions (and ShadowTrades)
   * after a new H4 candle closes. An exchange stop that the bid has already crossed is exited
   * with closePosition(TRAILING_EXIT) instead of being placed (replay parity for a late ratchet).
   */
  async ratchetTrailingStops(donchianHigh10: number, donchianLow10: number): Promise<number> {
    // Exchange positions whose new trailing stop is already at/above the bid: exited after the lock (closePosition serializes itself)
    const crossed: Array<{ positionId: string; venue: ExecutionVenue; newStop: string; bid: string; protectionNote?: string }> = [];
    let ratchetAccount: PaperAccount | null = null;
    const updatedTotal = await this.runSerialized(async () => {
      const account = await this.ensureAccount();
      ratchetAccount = account;
      const openTurtle = await this.prisma.position.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN', rule: 'TURTLE_H4' },
      });
      const isExchange = Boolean(this.execution?.isExchangeMode());
      const activeMode = (this.execution?.getMode() ?? 'PAPER') as ExecutionVenue;

      let updatedCount = 0;
      for (const pos of openTurtle) {
        if (!pos.isSimulated) {
          if (this.crossVenueLocked || pos.venue !== activeMode) {
            this.logger.error(
              `Cross-venue ratchet blocked: position ${pos.id} venue=${pos.venue} activeMode=${activeMode}`,
            );
            if (!this.alertedCrossVenueIds.has(pos.id)) {
              this.alertedCrossVenueIds.add(pos.id);
              await this.tripUnprotectedStopBreaker(
                account,
                '🚨 ปฏิเสธการเลื่อน SL ข้าม Venue',
                `Position ${pos.id} มี venue=${pos.venue} ไม่ตรงกับโหมด ${activeMode}`,
                `Cross-venue ratchet blocked for ${pos.id}`,
                pos.venue,
              );
            }
            continue;
          }
        }

        const next = computeRatchetedTrailingStop(
          pos.side,
          pos.stopLoss?.toString() ?? null,
          pos.entryPrice.toString(),
          donchianHigh10,
          donchianLow10,
        );
        if (!next.moved) continue;

        const justLockedProfit = !pos.trailLocked && next.lockedInProfit;
        const newStopStr = next.newStopLoss.toFixed(2);
        const ratchetAt = new Date();
        let newSlClientId = buildDeterministicClientOrderId(
          'tsl',
          `${pos.id.slice(-10)}_${new Decimal(newStopStr).toFixed(0)}`,
          'SELL',
        );

        if (!pos.isSimulated && pos.side === 'LONG' && isExchange) {
          const crossQuote = this.market.getLatest();
          if (this.isFreshQuote(crossQuote) && new Decimal(newStopStr).gte(crossQuote.bestBid)) {
            crossed.push({ positionId: pos.id, venue: pos.venue, newStop: newStopStr, bid: crossQuote.bestBid });
            continue;
          }
          const slCancelProgress = { cancelSent: false, canceledClientIds: [] as string[] };
          try {
            const slSync = await this.syncAndCancelPositionStopOrders(pos, slCancelProgress);
            if (slSync.remainingQty.lte(0) && slSync.totalUnbookedQty.gt(0)) {
              const avgPrice =
                slSync.totalUnbookedQuote.gt(0)
                  ? slSync.totalUnbookedQuote.div(slSync.totalUnbookedQty).toFixed(2)
                  : (pos.stopLoss?.toString() ?? pos.entryPrice.toString());
              await this.settlePositionInDb(
                pos.id,
                'STOP_LOSS',
                avgPrice,
                new Decimal(this.market.getUsdThb()),
                null,
                'OPEN',
                slSync.markBookedOrders,
                slSync.latestFillAt,
              );
              continue;
            }
            if (slSync.stillOpenClientIds.length > 0) {
              await this.tripUnprotectedStopBreaker(
                account,
                '⚠️ ยกเลิก SL เดิมไม่สำเร็จก่อนเลื่อน Trailing SL',
                `Order ${slSync.stillOpenClientIds.join(', ')} ยังเปิดอยู่หลัง cancel`,
                `SL cancel failed during ratchet for ${pos.id}`,
              );
              continue;
            }

            const placed = await this.placeTrackedStopLossOrder({
              positionId: pos.id,
              venue: activeMode,
              role: 'TRAILING_SL',
              prefix: 'tsl',
              symbol: pos.symbol,
              quantityBtc: slSync.remainingQty.toFixed(5),
              stopPriceUsd: newStopStr,
            });
            newSlClientId = placed.clientOrderId;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.logger.error(`Failed to replace trailing SL on Binance for ${pos.id}: ${msg}`);
            const protection = await this.reprotectAfterFailedRatchet(pos, activeMode);
            if (err instanceof ExchangeOrderRejectedError && /trigger immediately/i.test(err.message)) {
              const q = this.market.getLatest();
              crossed.push({ positionId: pos.id, venue: pos.venue, newStop: newStopStr, bid: q?.bestBid ?? '?', protectionNote: protection.note });
              continue;
            }
            if (protection.stateUnknown && slCancelProgress.cancelSent) {
              // The old SL may be gone and nothing restores one on an OPEN position: CLOSING hands it to the recovery
              // cycle, which reopens it behind the old SL or a RESTORE_SL once Binance answers (reviews#88)
              try {
                const parked = await this.prisma.position.updateMany({
                  where: { id: pos.id, status: 'OPEN' },
                  data: { status: 'CLOSING' },
                });
                if (parked.count === 1) {
                  this.alertedStuckClosingIds.add(pos.id);
                  this.scheduleReconcileRetry();
                  protection.note = 'สถานะ SL บน Binance ไม่ทราบ — ไม้รอในสถานะ CLOSING ระบบจะตรวจซ้ำและวาง SL คืนอัตโนมัติ ระหว่างนี้ stop ในแอปไม่ทำงาน';
                }
              } catch (parkErr) {
                // The trip and the alert below must still run
                this.logger.error(`Parking ${pos.id} for SL recovery failed: ${parkErr instanceof Error ? parkErr.message : String(parkErr)}`);
              }
            }
            await this.tripUnprotectedStopBreaker(
              account,
              protection.protectedOnExchange
                ? '⚠️ อัปเดต Server-side Trailing SL ไม่สำเร็จ — ยังมี SL บน Binance'
                : '🚨 อัปเดต Server-side Trailing SL ไม่สำเร็จ — ไม่มี SL บน Binance!',
              `Position ${pos.id}: ${protection.note} · Trailing SL ใหม่ $${newStopStr} ล้มเหลว: ${msg}`,
              `อัปเดต Trailing SL ไม่สำเร็จสำหรับไม้ ${pos.id}`,
              pos.venue,
              'OPERATIONAL',
            );
            continue;
          }
        }

        const didUpdate = await this.prisma.$transaction(async (tx) => {
          const updated = await tx.position.updateMany({
            where: { id: pos.id, status: 'OPEN' },
            data: {
              stopLoss: new Prisma.Decimal(newStopStr),
              trailLocked: pos.trailLocked || next.lockedInProfit,
            },
          });
          if (updated.count !== 1) return false;
          await tx.positionStopEvent.create({
            data: {
              positionId: pos.id,
              stopLoss: new Prisma.Decimal(newStopStr),
              stopClientOrderId: newSlClientId,
              effectiveFrom: ratchetAt,
            },
          });
          return true;
        }, MONEY_TX_OPTIONS);

        if (!didUpdate) continue;
        updatedCount++;

        if (justLockedProfit && account.notifyOnTrailLock) {
          const simPrefix = pos.isSimulated ? '[SIM] ' : '';
          void this.dispatchAlert(account, {
            event: 'TRAIL_LOCKED',
            venue: pos.venue,
            title: `${simPrefix}จุดตัดขาดทุนพ้นราคาทุนแล้ว (ไม้${sideTh(pos.side)} BTC)`,
            description: TRAIL_LOCKED_DESCRIPTION_TH,
            color: 'gold',
            fields: [
              { name: 'ราคาเข้า', value: `$${Number(pos.entryPrice).toFixed(2)}` },
              { name: 'Trailing SL ใหม่', value: `$${next.newStopLoss.toFixed(2)}` },
            ],
          });
        }
      }

      // Also ratchet open ShadowTrades with the same Donchian 10 channel
      const openShadows = await this.prisma.shadowTrade.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN' },
      });
      for (const sh of openShadows) {
        const next = computeRatchetedTrailingStop(
          sh.side,
          sh.stopLoss.toString(),
          sh.entryPrice.toString(),
          donchianHigh10,
          donchianLow10,
        );
        if (next.moved) {
          await this.prisma.shadowTrade.update({
            where: { id: sh.id },
            data: {
              stopLoss: new Prisma.Decimal(next.newStopLoss.toFixed(2)),
              trailLocked: sh.trailLocked || next.lockedInProfit,
            },
          });
        }
      }

      return updatedCount;
    });

    for (const c of crossed) {
      await this.exitCrossedTrailingStop(c, ratchetAccount);
    }
    return updatedTotal;
  }

  /**
   * Sells to close a position whose ratcheted trailing stop is already at/above the bid.
   * Falls back to alert + circuit breaker when the exit does not complete (closePosition keeps or restores the SL).
   */
  private async exitCrossedTrailingStop(
    c: { positionId: string; venue: ExecutionVenue; newStop: string; bid: string; protectionNote?: string },
    account: PaperAccount | null,
  ): Promise<void> {
    let failure: string | null = null;
    try {
      const closed = await this.closePosition(c.positionId, 'TRAILING_EXIT');
      if (!closed) {
        const row = await this.prisma.position.findUnique({ where: { id: c.positionId }, select: { status: true } });
        if (row?.status === 'CLOSED') return;
        failure = `closePosition ไม่ได้ปิดไม้ (status=${row?.status ?? 'ไม่พบ'})`;
      } else if (closed.status !== 'CLOSED') {
        failure = `closePosition คืนสถานะ ${closed.status}`;
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }

    if (failure === null) {
      void this.dispatchAlert(account, {
        event: 'POSITION_CLOSED',
        title: '⚠️ Trailing SL ถูกราคาข้ามแล้ว — ขายปิดไม้ทันที',
        description: `Trailing SL ใหม่ $${c.newStop} ≥ Bid $${c.bid} จึงขายปิดไม้ ${c.positionId} แทนการวาง SL`,
        color: 'gold',
      }).catch((alertErr) =>
        this.logger.warn(`Crossed trailing exit alert failed: ${alertErr instanceof Error ? alertErr.message : String(alertErr)}`),
      );
      return;
    }
    this.logger.error(`Crossed trailing stop exit failed for ${c.positionId}: ${failure}`);
    await this.tripUnprotectedStopBreaker(
      account,
      '🚨 Trailing SL ถูกราคาข้ามแล้ว แต่ขายปิดไม้ไม่สำเร็จ',
      `Position ${c.positionId}: Trailing SL ใหม่ $${c.newStop} ≥ Bid $${c.bid} · ขายไม่สำเร็จ: ${failure}${c.protectionNote ? ` · ${c.protectionNote}` : ''}`,
      `Crossed trailing stop exit failed for ${c.positionId}`,
      c.venue,
      'OPERATIONAL',
    );
  }

  /**
   * After a failed trailing-SL replace: look (read-only) at every SL this system placed for the position and
   * place a RESTORE_SL for the actually held qty only when none is live and none is in an unknown state.
   */
  private async reprotectAfterFailedRatchet(
    pos: Awaited<ReturnType<PrismaService['position']['findMany']>>[number],
    activeMode: ExecutionVenue,
  ): Promise<{ protectedOnExchange: boolean; stateUnknown?: boolean; note: string }> {
    let inspection: Awaited<ReturnType<TradingService['inspectPositionStopOrders']>>;
    try {
      inspection = await this.inspectPositionStopOrders(pos);
    } catch (inspectErr) {
      const m = inspectErr instanceof Error ? inspectErr.message : String(inspectErr);
      return { protectedOnExchange: false, note: `ตรวจ SL บน Binance ไม่สำเร็จ (${m}) — ไม่วาง SL ซ้ำ มีแค่ stop ในแอป` };
    }
    if (inspection.unknown) {
      return { protectedOnExchange: false, stateUnknown: true, note: 'สถานะ SL บน Binance ไม่ทราบ (query ล้ม) — ไม่วาง SL ซ้ำ มีแค่ stop ในแอป' };
    }
    if (inspection.live.length > 0) {
      const first = inspection.live[0];
      return { protectedOnExchange: true, note: `มี SL บน Binance: ${first.clientOrderId} @ $${first.stopPrice}` };
    }
    if (inspection.remainingQty.lte(0)) {
      return { protectedOnExchange: false, note: 'SL เดิม fill ครบแล้ว — รอ reconcile บันทึกปิดไม้' };
    }
    if (!pos.stopLoss) {
      return { protectedOnExchange: false, note: 'ไม่มี SL บน Binance — มีแค่ stop ในแอป' };
    }
    const latestQuote = this.market.getLatest();
    const lastRef = latestQuote?.price ? new Decimal(latestQuote.price) : new Decimal(pos.entryPrice.toString());
    const oldStop = new Decimal(pos.stopLoss.toString());
    const safeRestoreStop = oldStop.lt(lastRef) ? oldStop.toFixed(2) : Decimal.max('0.01', lastRef.mul('0.995')).toFixed(2);
    const qty = inspection.remainingQty.toFixed(5);
    if (!checkSpotStopLossMinNotional(qty, safeRestoreStop).ok) {
      return { protectedOnExchange: false, note: `ไม่มี SL บน Binance — ยอดคงเหลือ ${qty} BTC ต่ำกว่า min notional มีแค่ stop ในแอป` };
    }
    try {
      const placed = await this.placeTrackedStopLossOrder({
        positionId: pos.id,
        venue: activeMode,
        role: 'RESTORE_SL',
        prefix: 'rsl',
        symbol: pos.symbol,
        quantityBtc: qty,
        stopPriceUsd: safeRestoreStop,
      });
      return { protectedOnExchange: true, note: `วาง RESTORE_SL บน Binance แล้ว: ${placed.clientOrderId} @ $${safeRestoreStop} (${qty} BTC)` };
    } catch (restoreErr) {
      const m = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
      this.logger.error(`RESTORE_SL after failed ratchet for ${pos.id} failed: ${m}`);
      return { protectedOnExchange: false, note: `ไม่มี SL บน Binance — วาง RESTORE_SL ไม่สำเร็จ (${m}) มีแค่ stop ในแอป` };
    }
  }

  /** Read-only: queries every SL order this system placed for the position (no cancel, no place). */
  private async inspectPositionStopOrders(pos: {
    id: string;
    symbol: string;
    quantity: Prisma.Decimal | Decimal;
    stopLoss?: Prisma.Decimal | Decimal | null;
  }): Promise<{ unknown: boolean; live: Array<{ clientOrderId: string; stopPrice: string }>; remainingQty: Decimal }> {
    const cids = await this.getPositionStopOrderClientIds(pos);
    const rows = await this.prisma.exchangeOrder.findMany({ where: { positionId: pos.id } });
    const bookedByCid = new Map<string, Decimal>();
    for (const r of rows) bookedByCid.set(r.clientOrderId, new Decimal(r.bookedQty?.toString() ?? '0'));
    let unknown = false;
    let unbooked = new Decimal(0);
    const live: Array<{ clientOrderId: string; stopPrice: string }> = [];
    for (const cid of cids) {
      try {
        const res = await this.execution!.queryOrderByClientId(pos.symbol, cid);
        if (res.kind !== 'found') continue;
        const eq = new Decimal(res.order.executedQty || '0');
        unbooked = unbooked.plus(Decimal.max(0, eq.minus(bookedByCid.get(cid) ?? new Decimal(0))));
        if (res.order.status === 'NEW' || res.order.status === 'PARTIALLY_FILLED') {
          live.push({ clientOrderId: cid, stopPrice: res.order.stopPrice ?? '?' });
        }
      } catch (qErr) {
        unknown = true;
        this.logger.warn(`SL inspect query ${cid} failed: ${qErr instanceof Error ? qErr.message : String(qErr)}`);
      }
    }
    const remainingQty = Decimal.max(0, new Decimal(pos.quantity.toString()).minus(unbooked)).toDecimalPlaces(5, Decimal.ROUND_DOWN);
    return { unknown, live, remainingQty };
  }

  async closePosition(
    positionId: string,
    reason: CloseReason,
    explicitExitPrice?: string,
    opts?: { overrideQuote?: BtcTick; closedAt?: Date },
  ) {
    const getEffectiveLatest = () => opts?.overrideQuote ?? this.market.getLatest();
    const latest = getEffectiveLatest();
    if (!explicitExitPrice && !this.isFreshQuote(latest)) {
      throw new ConflictException(
        'ราคาสดจาก Binance ขาดหายหรือค้างเกิน 15 วินาที — ปฏิเสธการปิดไม้เพื่อป้องกันราคาปลอม',
      );
    }
    const fx = new Decimal(latest?.usdThb ?? this.market.getUsdThb());

    let settledExitPrice = explicitExitPrice;
    let effectiveReason: CloseReason = reason;
    let expectedSettleStatus: PositionStatus = 'OPEN';
    const activeVenue = this.getActiveVenue();
    const prePosGlobal = await this.prisma.position.findUnique({ where: { id: positionId } });
    if (prePosGlobal && !prePosGlobal.isSimulated && (this.crossVenueLocked || prePosGlobal.venue !== activeVenue)) {
      throw new ConflictException(
        `ปฏิเสธการปิดไม้ข้าม Venue: position ${positionId} มี venue=${prePosGlobal.venue} แต่โหมดปัจจุบันคือ ${activeVenue}`,
      );
    }

    if (this.execution?.isExchangeMode()) {
      const activeMode = this.execution.getMode() as ExecutionVenue;
      const prePos = prePosGlobal;
      if (prePos && !prePos.isSimulated && prePos.venue !== activeMode) {
        throw new ConflictException(
          `ปฏิเสธการปิดไม้ข้าม Venue: position ${positionId} มี venue=${prePos.venue} แต่โหมดปัจจุบันคือ ${activeMode}`,
        );
      }
      if (prePos?.status === 'CLOSING') {
        if (reason === 'MANUAL') {
          throw new ConflictException(
            `Position ${positionId} กำลังอยู่ในสถานะ CLOSING — ต้องการการตรวจสอบ/Reconcile`,
          );
        }
        return null;
      }

      if (prePos && prePos.status === 'OPEN' && !prePos.isSimulated && prePos.side === 'LONG') {
        return this.runSerialized(async () => {
          const pos = await this.prisma.position.findUnique({ where: { id: positionId } });
          if (!pos) throw new NotFoundException('ไม่พบ Position ที่ต้องการปิด');
          if (!pos.isSimulated && pos.venue !== activeMode) {
            throw new ConflictException(
              `ปฏิเสธการปิดไม้ข้าม Venue: position ${positionId} มี venue=${pos.venue} แต่โหมดปัจจุบันคือ ${activeMode}`,
            );
          }
          if (pos.status === 'CLOSING') {
            if (reason === 'MANUAL') {
              throw new ConflictException(
                `Position ${positionId} กำลังอยู่ในสถานะ CLOSING — ต้องการการตรวจสอบ/Reconcile`,
              );
            }
            return null;
          }
          if (pos.status !== 'OPEN') return null;

          const claimed = await this.prisma.position.updateMany({
            where: { id: positionId, status: 'OPEN' },
            data: { status: 'CLOSING' },
          });
          if (claimed.count !== 1) return null;

          let stage = 'load_sl_ids';
          let slCanceled = false;
          let breakerAlreadyTripped = false;
          const slCancelProgress = { cancelSent: false, canceledClientIds: [] as string[] };

          try {
            const refExit = explicitExitPrice ?? latest!.bestBid;
            const origQty = new Decimal(pos.quantity.toString());

            stage = 'query_and_cancel_sl';
            const slSync = await this.syncAndCancelPositionStopOrders(pos, slCancelProgress);
            slCanceled = slSync.canceledAny;
            const slExecutedQty = slSync.totalUnbookedQty;
            const slCumQuote = slSync.totalUnbookedQuote;
            const markBookedOrders = [...slSync.markBookedOrders];

            if (slSync.stillOpenClientIds.length > 0) {
              throw new ConflictException(
                `SL order ${slSync.stillOpenClientIds.join(', ')} ยังเปิดอยู่หลัง cancel`,
              );
            }

            const remainingQty = slSync.remainingQty;
            if (remainingQty.lte(0)) {
              stage = 'settle_sl_fill';
              const slAvgPrice =
                slCumQuote.gt(0) && slExecutedQty.gt(0) ? slCumQuote.div(slExecutedQty).toFixed(2) : refExit;
              return await this.settlePositionInDb(
                pos.id,
                'STOP_LOSS',
                slAvgPrice,
                fx,
                latest,
                'CLOSING',
                markBookedOrders,
                slSync.latestFillAt,
              );
            }

            stage = 'execute_sell';
            let sellExecQty = new Decimal(0);
            let sellQuote = new Decimal(0);
            let lastSellStatus: SpotOrderExecutionResult['status'] = 'EXPIRED';
            let lastRejectReason: string | undefined;

            const sell1 = await this.executeTrackedSpotSell({
              positionId: pos.id,
              venue: activeMode,
              symbol: pos.symbol,
              quantityBtc: remainingQty.toFixed(5),
              signalPriceUsd: refExit,
              referenceBookPriceUsd: refExit,
              maxSlippageBps: 35,
            });
            lastSellStatus = sell1.execRes.status;
            lastRejectReason = sell1.execRes.rejectReason;
            const sell1Exec = new Decimal(sell1.execRes.executedQtyBtc || '0');
            if (sell1Exec.gt(0)) {
              sellExecQty = sellExecQty.plus(sell1Exec);
              sellQuote = sellQuote.plus(
                sell1.execRes.cumQuoteUsd && new Decimal(sell1.execRes.cumQuoteUsd).gt(0)
                  ? new Decimal(sell1.execRes.cumQuoteUsd)
                  : sell1Exec.mul(sell1.execRes.avgFillPriceUsd || '0'),
              );
              markBookedOrders.push({
                clientOrderId: sell1.clientOrderId,
                executedQty: sell1Exec.toFixed(8),
                role: 'EXIT_SELL',
                status: this.mapExchangeOrderStatus(sell1.execRes.status),
              });
            }

            // Owner Option 1 Exit Ladder (#22/#28/#34): ONLY on definite EXPIRED (0 filled, not REJECTED, not UNKNOWN/not_found)
            // STOP_LOSS/TRAILING_EXIT use SL-anchored floor; MANUAL uses max(SL-anchored, fresh bid * (1 - 75bps))
            if (sell1.definiteExpired && sell1Exec.lte(0)) {
              const anchor =
                pos.stopLoss && new Decimal(pos.stopLoss.toString()).gt(0)
                  ? new Decimal(pos.stopLoss.toString())
                  : new Decimal(refExit);
              const slFloor = computeLimitIocPrice('SELL', anchor.toFixed(2), DEFAULT_EXIT_LADDER_RETRY_BPS);
              const freshRetryQuote = getEffectiveLatest();
              const retryRef = this.isFreshQuote(freshRetryQuote)
                ? freshRetryQuote.bestBid
                : refExit;
              const manualFloor =
                reason === 'MANUAL'
                  ? computeLimitIocPrice('SELL', refExit, DEFAULT_EXIT_LADDER_RETRY_BPS)
                  : null;
              const retryFloor = manualFloor
                ? Decimal.max(slFloor, manualFloor).toFixed(2)
                : slFloor;
              const signalAnchor = manualFloor
                ? Decimal.max(anchor, refExit).toFixed(2)
                : anchor.toFixed(2);

              if (new Decimal(retryRef).gte(retryFloor)) {
                stage = 'execute_sell_ladder_2';
                const sell2 = await this.executeTrackedSpotSell({
                  positionId: pos.id,
                  venue: activeMode,
                  symbol: pos.symbol,
                  quantityBtc: remainingQty.toFixed(5),
                  signalPriceUsd: signalAnchor,
                  referenceBookPriceUsd: retryRef,
                  maxSlippageBps: DEFAULT_EXIT_LADDER_RETRY_BPS,
                  limitPriceOverrideUsd: retryFloor,
                });
                lastSellStatus = sell2.execRes.status;
                lastRejectReason = sell2.execRes.rejectReason ?? lastRejectReason;
                const sell2Exec = new Decimal(sell2.execRes.executedQtyBtc || '0');
                if (sell2Exec.gt(0)) {
                  sellExecQty = sellExecQty.plus(sell2Exec);
                  sellQuote = sellQuote.plus(
                    sell2.execRes.cumQuoteUsd && new Decimal(sell2.execRes.cumQuoteUsd).gt(0)
                      ? new Decimal(sell2.execRes.cumQuoteUsd)
                      : sell2Exec.mul(sell2.execRes.avgFillPriceUsd || '0'),
                  );
                  markBookedOrders.push({
                    clientOrderId: sell2.clientOrderId,
                    executedQty: sell2Exec.toFixed(8),
                    role: 'EXIT_SELL',
                    status: this.mapExchangeOrderStatus(sell2.execRes.status),
                  });
                }
              }
            }

            const totalSoldNow = slExecutedQty.plus(sellExecQty);
            const btcStillHeld = Decimal.max(0, origQty.minus(totalSoldNow)).toDecimalPlaces(5, Decimal.ROUND_DOWN);

            if (btcStillHeld.lte(0) && totalSoldNow.gt(0)) {
              stage = 'settle_sell';
              settledExitPrice = slCumQuote.plus(sellQuote).div(totalSoldNow).toFixed(2);
              effectiveReason = sellExecQty.gt(0) ? reason : 'STOP_LOSS';
              return await this.settlePositionInDb(
                positionId,
                effectiveReason,
                settledExitPrice,
                fx,
                latest,
                'CLOSING',
                markBookedOrders,
              );
            }

            stage = 'restore_sl';
            const totalQuoteNow = slCumQuote.plus(sellQuote);
            const avgPartialExit = totalSoldNow.gt(0) ? totalQuoteNow.div(totalSoldNow).toFixed(2) : refExit;
            const freshForRestore = getEffectiveLatest();
            const lastPriceRef = this.isFreshQuote(freshForRestore)
              ? freshForRestore.price
              : refExit;
            const curSl = pos.stopLoss ? new Decimal(pos.stopLoss.toString()) : null;
            const restoreStopPrice =
              curSl && curSl.lt(lastPriceRef)
                ? curSl.toFixed(2)
                : Decimal.max('0.01', new Decimal(lastPriceRef).mul('0.995')).toFixed(2);

            if (btcStillHeld.gt(0) && !checkSpotStopLossMinNotional(btcStillHeld, restoreStopPrice).ok) {
              // No SL fits the remainder: sell it when the sale clears min notional at a trusted bid, write off the rest
              const freshDust = getEffectiveLatest();
              const dust = await this.assessDustRemainder(
                pos.symbol,
                btcStillHeld,
                this.isFreshQuote(freshDust) ? freshDust.bestBid : refExit,
              );
              if (dust.kind !== 'untrusted') {
                let soldQty = totalSoldNow;
                let soldQuote = totalQuoteNow;
                if (dust.kind === 'sell') {
                  stage = 'dust_sell';
                  const sold = await this.sellDustRemainder(pos, activeMode, btcStillHeld, dust.bid, markBookedOrders);
                  soldQty = soldQty.plus(sold.qty);
                  soldQuote = soldQuote.plus(sold.quote);
                  if (Decimal.max(0, origQty.minus(soldQty)).toDecimalPlaces(5, Decimal.ROUND_DOWN).lte(0)) {
                    stage = 'settle_sell';
                    return await this.settlePositionInDb(
                      positionId,
                      reason,
                      soldQuote.div(soldQty).toFixed(2),
                      fx,
                      latest,
                      'CLOSING',
                      markBookedOrders,
                    );
                  }
                }
                // Close in DB without another order: what is left could not be protected or sold
                stage = 'dust_write_off';
                const writtenOff = await this.writeOffDustRemainder({
                  positionId: pos.id,
                  soldQty,
                  avgExit: soldQty.gt(0) ? soldQuote.div(soldQty).toFixed(2) : pos.entryPrice.toString(),
                  reason,
                  fx,
                  markBookedOrders,
                });
                breakerAlreadyTripped = true;
                return writtenOff;
              }
              // Untrusted price: neither sell nor write off; booked below as CLOSING without an SL (CB + alert, retried)
              this.logger.warn(`Dust decision for ${pos.id} refused: ${dust.reason}`);
            }

            let slRestored = false;
            let restoreFailureNoted = false;
            let restoreSlId = buildUniqueIntentClientOrderId('rsl', 'SELL');
            if (
              btcStillHeld.gt(0) &&
              checkSpotStopLossMinNotional(btcStillHeld, restoreStopPrice).ok
            ) {
              try {
                const placedRestore = await this.placeTrackedStopLossOrder({
                  positionId: pos.id,
                  venue: activeMode,
                  role: 'RESTORE_SL',
                  prefix: 'rsl',
                  symbol: pos.symbol,
                  quantityBtc: btcStillHeld.toFixed(5),
                  stopPriceUsd: restoreStopPrice,
                });
                restoreSlId = placedRestore.clientOrderId;
                slRestored = true;
                this.restoreRetry.delete(pos.id);
              } catch (restoreErr) {
                this.logger.error(
                  `Failed to restore protective SL (${restoreSlId}) for ${pos.id}: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
                );
                // Schedules the next attempt (or parks the position); the booking below leaves it CLOSING
                restoreFailureNoted = true;
                await this.noteRestoreFailure(pos.id, pos.venue, restoreErr);
              }
            }

            stage = 'book_incomplete_close';
            await this.handleIncompleteExchangeClose({
              pos,
              origQty,
              totalSoldNow,
              btcStillHeld,
              avgPartialExit,
              fx,
              slRestored,
              restoreStopPrice,
              restoreSlId,
              markBookedOrders,
            });
            breakerAlreadyTripped = true;
            if (!slRestored) {
              // Left CLOSING without an SL: resolveClosingPosition re-runs on the restore schedule until protected
              this.alertedStuckClosingIds.add(pos.id);
              if (!restoreFailureNoted) this.scheduleReconcileRetry();
            }

            throw new IncompleteCloseError(
              lastRejectReason ??
                `ปิดไม้ไม่สมบูรณ์ (${lastSellStatus}): ขายได้ ${totalSoldNow.toFixed(5)} BTC เหลือ ${btcStillHeld.toFixed(5)} BTC (${slRestored ? `วาง SL คืน ${restoreSlId} แล้ว` : 'วาง SL คืนไม่สำเร็จ — ล็อกบอท'})`,
              slRestored,
            );
          } catch (err) {
            const cause = err instanceof Error && err.cause instanceof Error ? ` (cause: ${err.cause.message})` : '';
            this.logger.error(
              `closePosition(${positionId}, ${reason}) failed at ${stage}: ${err instanceof Error ? err.message : String(err)}${cause}`,
              err instanceof Error ? err.stack : undefined,
            );
            if (!breakerAlreadyTripped) {
              let currentStatus: PositionStatus | 'UNKNOWN' = 'CLOSING';
              try {
                const latestRow = await this.prisma.position.findUnique({
                  where: { id: positionId },
                  select: { status: true },
                });
                if (latestRow) currentStatus = latestRow.status;
              } catch {
                currentStatus = 'CLOSING';
              }

              if (currentStatus === 'CLOSING') {
                slCanceled = slCanceled || slCancelProgress.canceledClientIds.length > 0;
                let reverted = false;
                if (!slCanceled && stage === 'load_sl_ids') {
                  try {
                    const rev = await this.prisma.position.updateMany({
                      where: { id: positionId, status: 'CLOSING' },
                      data: { status: 'OPEN' },
                    });
                    reverted = rev.count === 1;
                  } catch {
                    reverted = false;
                  }
                }
                if (!reverted) {
                  const errMsg = err instanceof Error ? err.message : String(err);
                  // SL untouched only when the failure came before any cancel was sent
                  const slMayBeGone = slCancelProgress.cancelSent || stage !== 'query_and_cancel_sl';
                  const recovery = slMayBeGone
                    ? await this.tryInlineClosingRecovery(positionId, activeMode)
                    : { resolved: false, reopened: false, note: 'รอบนี้ยังไม่ได้ส่งคำสั่งยกเลิก SL — ระบบจะตรวจ SL บน Binance ใหม่อัตโนมัติ' };
                  const acc = await this.ensureAccount().catch(() => null);
                  await this.tripUnprotectedStopBreaker(
                    acc,
                    '🚨 closePosition ล้มเหลว — ไม้ค้างสถานะ CLOSING',
                    `Position ${positionId} ล้มที่ขั้น ${stage} (slCanceled=${slCanceled}): ${errMsg} · ${recovery.note}`,
                    `Close failed at ${stage} for ${positionId}`,
                  );
                  if (!recovery.resolved) {
                    this.alertedStuckClosingIds.add(positionId);
                    this.scheduleReconcileRetry();
                  } else if (recovery.reopened) {
                    // Reopened behind an exchange SL: hold in-app tick stops until a reconcile pass confirms the book
                    this.markGapPending();
                    this.scheduleReconcileRetry();
                  }
                }
              }
            }
            throw err;
          }
        });
      }
    }

    return this.settlePositionInDb(
      positionId,
      effectiveReason,
      settledExitPrice ?? (latest ? latest.bestBid : undefined),
      fx,
      latest,
      expectedSettleStatus,
      [],
      opts?.closedAt,
    );
  }

  /**
   * Immediate resolveClosingPosition pass from closePosition's failure path (caller holds the serialized lock;
   * resolveClosingPosition takes none). Never throws: an unresolved result leaves the retry timer to the caller.
   */
  private async tryInlineClosingRecovery(
    positionId: string,
    activeMode: ExecutionVenue,
  ): Promise<{ resolved: boolean; reopened: boolean; note: string }> {
    try {
      const fresh = await this.prisma.position.findUnique({ where: { id: positionId } });
      if (!fresh || fresh.status !== 'CLOSING') {
        return { resolved: true, reopened: false, note: `สถานะล่าสุด ${fresh?.status ?? 'ไม่พบ'}` };
      }
      // closePosition alerts right after this with the cause and the note below: one failure, one alert (reviews#87)
      const res = await this.resolveClosingPosition(fresh, activeMode, true);
      if (res.resolved) {
        return {
          resolved: true,
          reopened: !res.closed,
          note: res.closed ? 'ปิดไม้จากยอดที่ fill จริงแล้ว' : `มี SL บน Binance แล้ว (กลับเป็น OPEN)${res.detail ? ` · ${res.detail}` : ''}`,
        };
      }
      return { resolved: false, reopened: false, note: `ยังไม่มี SL บน Binance (${res.reason ?? 'unknown'}) — ระบบจะลองใหม่อัตโนมัติ` };
    } catch (recoverErr) {
      const msg = recoverErr instanceof Error ? recoverErr.message : String(recoverErr);
      this.logger.warn(`Inline CLOSING recovery for ${positionId} failed: ${msg}`);
      return { resolved: false, reopened: false, note: `ตรวจสถานะบน Binance ไม่สำเร็จ (${msg}) — ระบบจะลองใหม่อัตโนมัติ` };
    }
  }

  /**
   * Decides what to do with a remainder whose STOP_LOSS_LIMIT would be below min notional (reviews#69, round 2).
   * Binance checks NOTIONAL at the limit price, so a sale counts as possible when qty x the LIMIT IOC price at the bid
   * clears minNotional. The bid comes from the REST book (an independent source) and must agree with the WS bid
   * within DUST_PRICE_MAX_DEVIATION_BPS: a bad tick must never turn a real position into a write-off.
   */
  private async assessDustRemainder(
    symbol: string,
    qty: Decimal,
    wsBid: string,
  ): Promise<{ kind: 'sell'; bid: string } | { kind: 'dust' } | { kind: 'untrusted'; reason: string }> {
    let restBid: Decimal;
    try {
      const book = await this.execution!.getRestBookTicker(symbol);
      restBid = new Decimal(book.bidPrice);
    } catch (err) {
      return { kind: 'untrusted', reason: `REST bookTicker ไม่สำเร็จ: ${err instanceof Error ? err.message : String(err)}` };
    }
    const ws = new Decimal(wsBid || '0');
    if (restBid.lte(0) || ws.lte(0) || restBid.minus(ws).abs().div(restBid).mul(10_000).gt(DUST_PRICE_MAX_DEVIATION_BPS)) {
      return { kind: 'untrusted', reason: `bid WS ${ws.toFixed(2)} ต่างจาก REST ${restBid.toFixed(2)} เกิน ${DUST_PRICE_MAX_DEVIATION_BPS / 100}%` };
    }
    const f = VENUE_ORDER_FILTERS.BINANCE_SPOT;
    const sellQty = qty.toDecimalPlaces(5, Decimal.ROUND_DOWN);
    const limit = computeLimitIocPrice('SELL', restBid.toFixed(2), DEFAULT_MAX_SLIPPAGE_BPS);
    if (sellQty.gte(f.minQty) && sellQty.mul(limit).gte(f.minNotionalUsd)) return { kind: 'sell', bid: restBid.toFixed(2) };
    return { kind: 'dust' };
  }

  /** Sell-to-close of the system's own dust remainder at the bid (approved recovery, reviews#69) with a LINE alert. */
  private async sellDustRemainder(
    pos: { id: string; symbol: string },
    venue: ExecutionVenue,
    qty: Decimal,
    bid: string,
    markBookedOrders: Array<{ clientOrderId: string; executedQty: string; role?: ExchangeOrderRole; status?: ExchangeOrderStatus }>,
  ): Promise<{ qty: Decimal; quote: Decimal }> {
    const sell = await this.executeTrackedSpotSell({
      positionId: pos.id,
      venue,
      symbol: pos.symbol,
      quantityBtc: qty.toFixed(5),
      signalPriceUsd: bid,
      referenceBookPriceUsd: bid,
      maxSlippageBps: DEFAULT_MAX_SLIPPAGE_BPS,
    });
    const ex = new Decimal(sell.execRes.executedQtyBtc || '0');
    const quote = ex.gt(0)
      ? sell.execRes.cumQuoteUsd && new Decimal(sell.execRes.cumQuoteUsd).gt(0)
        ? new Decimal(sell.execRes.cumQuoteUsd)
        : ex.mul(sell.execRes.avgFillPriceUsd || '0')
      : new Decimal(0);
    if (ex.gt(0)) {
      markBookedOrders.push({
        clientOrderId: sell.clientOrderId,
        executedQty: ex.toFixed(8),
        role: 'EXIT_SELL',
        status: this.mapExchangeOrderStatus(sell.execRes.status),
      });
    }
    const acc = await this.ensureAccount().catch(() => null);
    void this.dispatchAlert(acc, {
      event: 'POSITION_CLOSED',
      title: ex.gt(0) ? '⚠️ ขายเศษ BTC ปิดไม้ (วาง SL ไม่ได้ ต่ำกว่า min notional)' : '⚠️ ขายเศษ BTC ไม่ได้ — จะ write-off',
      description: `Position ${pos.id}: ขาย ${qty.toFixed(5)} BTC ที่ Bid ${bid} → fill ${ex.toFixed(5)} BTC (${sell.execRes.status})`,
      color: 'gold',
    }).catch((alertErr) =>
      this.logger.warn(`Dust sell alert failed: ${alertErr instanceof Error ? alertErr.message : String(alertErr)}`),
    );
    return { qty: ex, quote };
  }

  /**
   * Closes a CLOSING position whose remainder is below the SL min notional (cannot be protected or sold) without
   * sending any order: the position keeps only the sold qty, the remainder stays on Binance as known dust (the
   * ENTRY_BUY bookedQty drops by it), then the sold part settles normally. Trips the CB and alerts.
   * Re-entrant: a retry after a failed settle sees no remainder and only settles.
   */
  private async writeOffDustRemainder(params: {
    positionId: string;
    soldQty: Decimal;
    avgExit: string;
    reason: CloseReason;
    fx: Decimal;
    markBookedOrders: Array<{ clientOrderId: string; executedQty: string; role?: ExchangeOrderRole; status?: ExchangeOrderStatus }>;
  }) {
    const soldQty = Decimal.max(0, params.soldQty).toDecimalPlaces(8, Decimal.ROUND_DOWN);
    // reviews#52: the written-off BTC stays on Binance. Its share of the margin moves BOT_MARGIN -> BTC_DUST at cost
    // (an asset, not a loss), and peak/HWM move down by the same amount, as for the sub-lot dust a BUY books.
    const writeOff = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM positions WHERE id = ${params.positionId} FOR UPDATE`;
      const lockedPos = await tx.position.findUnique({ where: { id: params.positionId } });
      if (!lockedPos || lockedPos.status !== 'CLOSING') return null;
      const heldQty = new Decimal(lockedPos.quantity.toString());
      const dust = Decimal.max(0, heldQty.minus(soldQty));
      if (dust.lte(0)) return { dust, dustThb: new Decimal(0), venue: lockedPos.venue };
      const margin = new Decimal(lockedPos.marginUsedThb.toString());
      const dustThb = Decimal.min(margin, margin.mul(dust).div(heldQty)).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      await tx.position.update({
        where: { id: lockedPos.id },
        data: {
          quantity: new Prisma.Decimal(soldQty.toFixed(8)),
          marginUsedThb: new Prisma.Decimal(margin.minus(dustThb).toFixed(4)),
          entryNote: `${lockedPos.entryNote ?? ''} [DUST_WRITE_OFF ${dust.toFixed(8)} BTC]`.trim(),
        },
      });
      if (!lockedPos.isSimulated && dustThb.gt(0)) {
        const acc = await tx.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });
        const peakAfter = new Decimal(acc.botPeakEquityThb.toString()).minus(dustThb);
        const hwmAfter = new Decimal(acc.botHighWaterMarkThb.toString()).minus(dustThb);
        await tx.paperAccount.update({
          where: { id: PERSONAL_ACCOUNT_ID },
          data: {
            botPeakEquityThb: new Prisma.Decimal(Decimal.max(0, peakAfter).toFixed(4)),
            botHighWaterMarkThb: new Prisma.Decimal(Decimal.max(0, hwmAfter).toFixed(4)),
          },
        });
        await tx.ledgerEntry.createMany({
          data: buildBalancedJournalRows(
            PERSONAL_ACCOUNT_ID,
            [
              { wallet: 'BOT_MARGIN', type: 'MARGIN_RELEASE', amountThb: dustThb.neg(), memo: `Margin ส่วนเศษ ${dust.toFixed(8)} BTC ย้ายไป BTC_DUST` },
              { wallet: 'BTC_DUST', type: 'MARGIN_LOCK', amountThb: dustThb, memo: `BTC dust ${dust.toFixed(8)} BTC (write-off ตอนปิดไม้ ต่ำกว่า min notional ขาย/วาง SL ไม่ได้ — เป็นทรัพย์สิน ไม่ใช่ขาดทุน)` },
            ],
            lockedPos.id,
          ),
        });
      }
      const entryRows = await tx.exchangeOrder.findMany({
        where: { positionId: lockedPos.id, role: 'ENTRY_BUY' },
        orderBy: { createdAt: 'asc' },
      });
      if (entryRows.length > 0) {
        const booked = new Decimal(entryRows[0].bookedQty?.toString() ?? '0');
        await tx.exchangeOrder.update({
          where: { id: entryRows[0].id },
          data: { bookedQty: new Prisma.Decimal(Decimal.max(0, booked.minus(dust)).toFixed(8)) },
        });
      }
      return { dust, dustThb, venue: lockedPos.venue };
    }, MONEY_TX_OPTIONS);
    if (writeOff === null) return null;
    const dustQty = writeOff.dust;

    const closed = await this.settlePositionInDb(
      params.positionId,
      params.reason,
      params.avgExit,
      params.fx,
      null,
      'CLOSING',
      params.markBookedOrders,
    );
    this.logger.warn(
      `Dust write-off for ${params.positionId}: sold ${soldQty.toFixed(8)} BTC, wrote off ${dustQty.toFixed(8)} BTC below min notional (no order sent)`,
    );
    const acc = await this.ensureAccount().catch(() => null);
    await this.tripUnprotectedStopBreaker(
      acc,
      '⚠️ ปิดไม้แบบ write-off เศษ BTC (ต่ำกว่า min notional)',
      `Position ${params.positionId}: ขายได้ ${soldQty.toFixed(5)} BTC เหลือเศษ ${dustQty.toFixed(8)} BTC ซึ่งวาง SL/ขายบน Binance ไม่ได้ — ปิดไม้ใน DB โดยไม่ส่งคำสั่ง เศษยังอยู่ในบัญชี Binance (บันทึกใน BTC_DUST ฿${writeOff.dustThb.toFixed(2)} ไม่ใช่ขาดทุน)`,
      `Dust write-off for ${params.positionId} (${dustQty.toFixed(8)} BTC)`,
      writeOff.venue,
      'OPERATIONAL',
    );
    return closed;
  }

  private async handleIncompleteExchangeClose(params: {
    pos: Awaited<ReturnType<PrismaService['position']['findUnique']>> & object;
    origQty: Decimal;
    totalSoldNow: Decimal;
    btcStillHeld: Decimal;
    avgPartialExit: string;
    fx: Decimal;
    slRestored: boolean;
    restoreStopPrice: string;
    restoreSlId: string;
    markBookedOrders?: Array<{ clientOrderId: string; executedQty: string; role?: ExchangeOrderRole; status?: ExchangeOrderStatus }>;
    /** The caller sends its own CIRCUIT_BREAKER alert carrying this outcome (reviews#87). */
    skipAlert?: boolean;
  }) {
    const {
      pos,
      origQty,
      totalSoldNow,
      btcStillHeld,
      avgPartialExit,
      fx,
      slRestored,
      restoreStopPrice,
      restoreSlId,
      markBookedOrders = [],
    } = params;

    const txRes = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM positions WHERE id = ${pos.id} FOR UPDATE`;
      const lockedPos = await tx.position.findUnique({ where: { id: pos.id } });
      if (!lockedPos || lockedPos.status !== 'CLOSING') return null;

      const acc = await tx.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });
      const nextStatus: PositionStatus = slRestored ? 'OPEN' : 'CLOSING';
      const cbReason = slRestored
        ? `ปิดไม้ ${pos.id} ไม่สมบูรณ์ (ขายได้ ${totalSoldNow.toFixed(5)}/${origQty.toFixed(5)} BTC) — วาง SL คืนแล้ว`
        : `ปิดไม้ ${pos.id} ไม่สมบูรณ์และวาง SL คืนไม่สำเร็จ — ค้างสถานะ CLOSING`;

      if (totalSoldNow.gt(0)) {
        const origMargin = new Decimal(lockedPos.marginUsedThb.toString());
        const soldFraction = origQty.gt(0) ? Decimal.min(1, totalSoldNow.div(origQty)) : new Decimal(0);
        const releasedMargin = origMargin.mul(soldFraction).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
        const remainingMargin = Decimal.max(0, origMargin.minus(releasedMargin)).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
        const remainingFraction = Decimal.max(0, new Decimal(1).minus(soldFraction));
        const remRiskUsd = new Decimal(lockedPos.initialRiskUsd.toString())
          .mul(remainingFraction)
          .toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
        const remRiskThb = new Decimal(lockedPos.initialRiskThb.toString())
          .mul(remainingFraction)
          .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

        const grossPnlUsd = computePositionPnl(
          lockedPos.side,
          lockedPos.entryPrice.toString(),
          avgPartialExit,
          totalSoldNow.toString(),
        );
        // reviews#52: when the real entry commission was journaled at open, this close books only the exit
        // side; the remaining entry fee shrinks with the remaining quantity (see update below).
        const bookedEntryFeeUsd = lockedPos.entryFeeUsd != null ? new Decimal(lockedPos.entryFeeUsd.toString()) : null;
        const activeCostUsd = bookedEntryFeeUsd
          ? new Decimal(avgPartialExit).mul(totalSoldNow).mul(SPOT_TAKER_FEE_RATE)
          : computeBtcTradeCostsUsd(
              lockedPos.entryPrice.toString(),
              avgPartialExit,
              totalSoldNow.toString(),
              acc.costModel,
            );
        const netPnlUsd = grossPnlUsd.minus(activeCostUsd);
        // reviews#70: same entry-FX basis as settlePositionInDb.
        const fxBook = bookingFxForPosition(lockedPos, fx);
        const costThb = activeCostUsd.mul(fxBook).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
        const grossPnlThb = grossPnlUsd.mul(fxBook).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
        const netPnlThb = netPnlUsd.mul(fxBook).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

        const botFree = new Decimal(acc.botBalanceThb.toString());
        const botAfterRelease = botFree.plus(releasedMargin);
        const botFinalFree = botAfterRelease.plus(netPnlThb);

        const partialLegs = buildPositionCloseLegs({
          marginThb: releasedMargin,
          grossPnlThb,
          costThb,
          netPnlThb,
          botAfterRelease,
          botFinalFree,
          releaseMemo: `คืน Margin ปิดบางส่วน ${totalSoldNow.toFixed(5)} BTC (${lockedPos.id})`,
          closeMemo: `บันทึกปิดบางส่วน ${totalSoldNow.toFixed(5)} BTC @ $${avgPartialExit}`,
        });
        await tx.ledgerEntry.createMany({
          data: buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, partialLegs, lockedPos.id),
        });

        await tx.position.update({
          where: { id: lockedPos.id },
          data: {
            quantity: new Prisma.Decimal(btcStillHeld.toFixed(8)),
            marginUsedThb: new Prisma.Decimal(remainingMargin.toFixed(4)),
            initialRiskUsd: new Prisma.Decimal(remRiskUsd.toFixed(6)),
            initialRiskThb: new Prisma.Decimal(remRiskThb.toFixed(4)),
            ...(bookedEntryFeeUsd
              ? { entryFeeUsd: new Prisma.Decimal(bookedEntryFeeUsd.mul(remainingFraction).toFixed(6)) }
              : {}),
            stopLoss: slRestored ? new Prisma.Decimal(restoreStopPrice) : lockedPos.stopLoss,
            status: nextStatus,
          },
        });

        const updatedAcc = await tx.paperAccount.update({
          where: { id: PERSONAL_ACCOUNT_ID },
          data: {
            botBalanceThb: new Prisma.Decimal(botFinalFree.toFixed(4)),
            botEnabled: false,
            circuitBreakerTripped: true,
            circuitBreakerReason: cbReason,
            circuitBreakerKind: 'OPERATIONAL',
          },
        });
        for (const item of markBookedOrders) {
          const role = item.role ?? this.inferOrderRoleFromClientId(item.clientOrderId);
          const status = item.status ?? 'UNKNOWN';
          await tx.exchangeOrder.upsert({
            where: { clientOrderId: item.clientOrderId },
            update: {
              bookedQty: new Prisma.Decimal(item.executedQty),
              executedQty: new Prisma.Decimal(item.executedQty),
              ...(item.status ? { status: item.status } : {}),
            },
            create: {
              positionId: lockedPos.id,
              venue: lockedPos.venue,
              symbol: lockedPos.symbol,
              role,
              side: 'SELL',
              clientOrderId: item.clientOrderId,
              status,
              origQty: new Prisma.Decimal(item.executedQty),
              executedQty: new Prisma.Decimal(item.executedQty),
              bookedQty: new Prisma.Decimal(item.executedQty),
            },
          });
        }
        if (slRestored && restoreSlId) {
          await tx.positionStopEvent.create({
            data: {
              positionId: lockedPos.id,
              stopLoss: new Prisma.Decimal(restoreStopPrice),
              stopClientOrderId: restoreSlId,
              effectiveFrom: new Date(),
            },
          });
        }
        return updatedAcc;
      }

      await tx.position.update({
        where: { id: lockedPos.id },
        data: {
          status: nextStatus,
          ...(slRestored ? { stopLoss: new Prisma.Decimal(restoreStopPrice) } : {}),
        },
      });
      const updatedAcc = await tx.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: {
          botEnabled: false,
          circuitBreakerTripped: true,
          circuitBreakerReason: cbReason,
          circuitBreakerKind: 'OPERATIONAL',
        },
      });
      if (slRestored) {
        await tx.positionStopEvent.create({
          data: {
            positionId: lockedPos.id,
            stopLoss: new Prisma.Decimal(restoreStopPrice),
            stopClientOrderId: restoreSlId,
            effectiveFrom: new Date(),
          },
        });
      }
      return updatedAcc;
    }, MONEY_TX_OPTIONS);

    if (txRes && !params.skipAlert) {
      this.dispatchAlert(txRes, {
        event: 'CIRCUIT_BREAKER',
        title: slRestored ? '⚠️ ปิดไม้ไม่สำเร็จ — วาง SL คืนและล็อกบอทแล้ว' : '🚨 ปิดไม้ไม่สำเร็จ และวาง SL คืนไม่ได้!',
        description: `ขายได้ ${totalSoldNow.toFixed(5)} BTC เหลือ ${btcStillHeld.toFixed(5)} BTC (${slRestored ? `SL ${restoreSlId} @ $${restoreStopPrice}` : 'กรุณาตรวจสอบบน Binance ทันที'})`,
        color: 'bad',
      }).catch((alertErr) =>
        this.logger.warn(
          `Incomplete close alert failed: ${alertErr instanceof Error ? alertErr.message : String(alertErr)}`,
        ),
      );
    }
  }

  /**
   * Settles a position in the DB from an already-executed exchange SL fill.
   * Never calls executeSpotOrder or cancel* on the exchange.
   */
  private inferOrderRoleFromClientId(clientOrderId: string): ExchangeOrderRole {
    if (clientOrderId.startsWith('tsl_')) return 'TRAILING_SL';
    if (clientOrderId.startsWith('rsl_')) return 'RESTORE_SL';
    if (clientOrderId.startsWith('cls_')) return 'EXIT_SELL';
    if (clientOrderId.startsWith('osl_')) return 'ORPHAN_SL';
    return 'INITIAL_SL';
  }

  private async settleFromExchangeFill(
    pos: { id: string; symbol: string; stopLoss?: Prisma.Decimal | null },
    filledOrder: BinanceSpotOrderRaw,
    expectedStatus: PositionStatus = 'OPEN',
    markBookedOrders: Array<{ clientOrderId: string; executedQty: string; role?: ExchangeOrderRole; status?: ExchangeOrderStatus }> = [],
  ) {
    const fx = new Decimal(this.market.getUsdThb());
    const refPrice = pos.stopLoss ? pos.stopLoss.toString() : '0';
    const parsed = parseBinanceSpotOrderResponse(
      filledOrder,
      refPrice,
      'SELL',
      0,
      this.execution?.getMode() ?? 'BINANCE_TESTNET',
    );
    const booked =
      markBookedOrders.length > 0
        ? markBookedOrders
        : filledOrder.clientOrderId
          ? [{
              clientOrderId: filledOrder.clientOrderId,
              executedQty: parsed.executedQtyBtc,
              role: this.inferOrderRoleFromClientId(filledOrder.clientOrderId),
              status: this.mapExchangeOrderStatus(filledOrder.status),
            }]
          : [];
    return this.settlePositionInDb(
      pos.id,
      'STOP_LOSS',
      parsed.avgFillPriceUsd,
      fx,
      null,
      expectedStatus,
      booked,
      resolveBinanceOrderFillDate(filledOrder),
    );
  }

  private async settlePositionInDb(
    positionId: string,
    reason: CloseReason,
    explicitExitPrice: string | undefined,
    fx: Decimal,
    latest: BtcTick | null,
    expectedStatus: PositionStatus = 'OPEN',
    markBookedOrders: Array<{ clientOrderId: string; executedQty: string; role?: ExchangeOrderRole; status?: ExchangeOrderStatus }> = [],
    closedAt?: Date,
  ) {

    const result = await this.prisma.$transaction(async (tx) => {
      // Lock PaperAccount first, then Position — consistent lock order across all money txs
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM positions WHERE id = ${positionId} FOR UPDATE`;
      const pos = await tx.position.findUnique({ where: { id: positionId } });
      if (!pos) throw new NotFoundException('ไม่พบ Position ที่ต้องการปิด');
      if (pos.status !== expectedStatus) return null;

      const acc = await tx.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });

      const exitStr =
        explicitExitPrice ??
        (pos.side === 'LONG' ? latest!.bestBid : latest!.bestAsk);
      const exitPrice = new Decimal(exitStr);

      const grossPnlUsd = computePositionPnl(pos.side, pos.entryPrice.toString(), exitStr, pos.quantity.toString());
      const costPerpUsd = computeBtcTradeCostsUsd(pos.entryPrice.toString(), exitStr, pos.quantity.toString(), 'BINANCE_PERP');
      const costSpotUsd = computeBtcTradeCostsUsd(pos.entryPrice.toString(), exitStr, pos.quantity.toString(), 'BINANCE_SPOT');
      // reviews#52: exchange positions booked their real entry commission at open (FEES leg). The close then
      // books only the exit side (modelled taker fee — the real SELL commission is not threaded through
      // the close paths yet; the USDT reconcile shows any residual). Legacy rows (entryFeeUsd NULL)
      // keep the modelled round-trip cost.
      const bookedEntryFeeUsd = pos.entryFeeUsd != null ? new Decimal(pos.entryFeeUsd.toString()) : null;
      const exitFeeUsd = exitPrice.mul(pos.quantity.toString()).mul(SPOT_TAKER_FEE_RATE);
      const activeCostUsd = bookedEntryFeeUsd
        ? bookedEntryFeeUsd.plus(exitFeeUsd)
        : acc.costModel === 'BINANCE_SPOT'
          ? costSpotUsd
          : costPerpUsd;
      const closeLegCostUsd = bookedEntryFeeUsd ? exitFeeUsd : activeCostUsd;

      const netPnlUsd = grossPnlUsd.minus(activeCostUsd);
      const initRiskUsd = new Decimal(pos.initialRiskUsd.toString());
      const rMultiple = initRiskUsd.gt(0) ? netPnlUsd.div(initRiskUsd) : new Decimal(0);
      const altPerpR = initRiskUsd.gt(0) ? grossPnlUsd.minus(costPerpUsd).div(initRiskUsd) : new Decimal(0);
      const altSpotR = initRiskUsd.gt(0) ? grossPnlUsd.minus(costSpotUsd).div(initRiskUsd) : new Decimal(0);

      // reviews#70: the whole trade is booked at its entry FX (see bookingFxForPosition).
      const fxBook = bookingFxForPosition(pos, fx);
      const costThb = activeCostUsd.mul(fxBook).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      const netPnlThb = netPnlUsd.mul(fxBook).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      const grossPnlThb = grossPnlUsd.mul(fxBook).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      // Amounts of THIS close journal (the entry fee, if any, was already journaled at open).
      const closeCostThb = closeLegCostUsd.mul(fxBook).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      const closeNetPnlThb = grossPnlUsd.minus(closeLegCostUsd).mul(fxBook).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

      const finalReason: CloseReason =
        reason === 'STOP_LOSS' && pos.trailLocked ? 'TRAILING_EXIT' : reason;

      const closedPos = await tx.position.update({
        where: { id: pos.id },
        data: {
          status: 'CLOSED',
          exitPrice: new Prisma.Decimal(exitPrice.toFixed(2)),
          costUsd: new Prisma.Decimal(activeCostUsd.toFixed(6)),
          costThb: new Prisma.Decimal(costThb.toFixed(4)),
          realizedPnlUsd: new Prisma.Decimal(netPnlUsd.toFixed(6)),
          realizedPnlThb: new Prisma.Decimal(netPnlThb.toFixed(4)),
          rMultiple: new Prisma.Decimal(rMultiple.toFixed(4)),
          altPerpRMultiple: new Prisma.Decimal(altPerpR.toFixed(4)),
          altSpotRMultiple: new Prisma.Decimal(altSpotR.toFixed(4)),
          costModelAtClose: acc.costModel,
          closeReason: finalReason,
          closedAt: closedAt && Number.isFinite(closedAt.getTime()) ? closedAt : new Date(),
        },
      });

      for (const item of markBookedOrders) {
        const role = item.role ?? this.inferOrderRoleFromClientId(item.clientOrderId);
        const status = item.status ?? 'UNKNOWN';
        await tx.exchangeOrder.upsert({
          where: { clientOrderId: item.clientOrderId },
          update: {
            bookedQty: new Prisma.Decimal(item.executedQty),
            executedQty: new Prisma.Decimal(item.executedQty),
            ...(item.status ? { status: item.status } : {}),
          },
          create: {
            positionId: pos.id,
            venue: pos.venue,
            symbol: pos.symbol,
            role,
            side: 'SELL',
            clientOrderId: item.clientOrderId,
            status,
            origQty: new Prisma.Decimal(item.executedQty),
            executedQty: new Prisma.Decimal(item.executedQty),
            bookedQty: new Prisma.Decimal(item.executedQty),
          },
        });
      }

      let skimmedThb = new Decimal(0);
      let trippedNow = false;

      if (!pos.isSimulated) {
        const margin = new Decimal(pos.marginUsedThb.toString());
        const botFree = new Decimal(acc.botBalanceThb.toString());
        const botAfterRelease = botFree.plus(margin);
        let botFinalFree = botAfterRelease.plus(closeNetPnlThb);
        let vaultFinal = new Decimal(acc.vaultBalanceThb.toString());

        const closeLegs = buildPositionCloseLegs({
          marginThb: margin,
          grossPnlThb,
          costThb: closeCostThb,
          netPnlThb: closeNetPnlThb,
          botAfterRelease,
          botFinalFree,
          releaseMemo: `คืน Margin ปิดไม้ ${pos.side} BTC (${finalReason})`,
          closeMemo: `ปิดไม้ ${pos.side} BTC (${rMultiple.gte(0) ? '+' : ''}${rMultiple.toFixed(2)}R)`,
        });
        await tx.ledgerEntry.createMany({
          data: buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, closeLegs, pos.id),
        });

        // Compute remaining open live margin to evaluate equity, Peak, Drawdown, and Profit Skim
        const remOpen = await tx.position.findMany({
          where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false },
          select: { marginUsedThb: true },
        });
        const remMargin = remOpen.reduce((s, r) => s.plus(r.marginUsedThb.toString()), new Decimal(0));
        let botEquity = botFinalFree.plus(remMargin);
        let nextHwm = new Decimal(acc.botHighWaterMarkThb.toString());
        let nextPeak = Decimal.max(new Decimal(acc.botPeakEquityThb.toString()), botEquity);

        const skim = evaluateProfitSkim(
          botEquity,
          nextHwm,
          new Decimal(acc.skimTriggerPct.toString()),
          acc.skimMode,
        );
        if (acc.skimMode === 'COMPOUND') {
          nextHwm = skim.newHighWaterMarkThb;
        }
        if (skim.triggered && botFinalFree.gte(skim.skimToVaultThb)) {
          skimmedThb = skim.skimToVaultThb;
          botFinalFree = botFinalFree.minus(skimmedThb);
          vaultFinal = vaultFinal.plus(skimmedThb);
          botEquity = botFinalFree.plus(remMargin);
          nextHwm = skim.newHighWaterMarkThb;
          // Profit skim intentionally transfers profit out to Safe Vault — adjust peak by the same amount so skimming never creates fake drawdown
          nextPeak = Decimal.max(botEquity, nextPeak.minus(skimmedThb));

          await tx.ledgerEntry.createMany({
            data: buildBalancedJournalRows(
              PERSONAL_ACCOUNT_ID,
              [
                { wallet: 'BOT_FREE', type: 'PROFIT_SKIM', amountThb: skimmedThb.neg(), balanceAfter: botFinalFree, memo: `ตัดกำไรอัตโนมัติ +${acc.skimTriggerPct}% โอนเข้าตู้เซฟ ฿${skimmedThb.toFixed(2)}` },
                { wallet: 'VAULT', type: 'PROFIT_SKIM', amountThb: skimmedThb, balanceAfter: vaultFinal, memo: `รับกำไรตัดเก็บจากพอร์ตบอท BTC ฿${skimmedThb.toFixed(2)}` },
              ],
              pos.id,
            ),
          });
        }

        // Drawdown basis (reviews#63): realized bot equity (free + locked margin) at every close, against the
        // realized peak. evaluateMarkToMarketDrawdown() checks the same peak with unrealized P&L every
        // minute. A breach while already tripped for another cause keeps that cause's kind and reason
        // and only appends the drawdown figure (drawdownTripUpdate); the reset still re-checks the
        // drawdown against the kept peak, so the trip cannot be cleared as if it were operational.
        const ddPct = nextPeak.gt(0) ? nextPeak.minus(botEquity).div(nextPeak).mul(100) : new Decimal(0);
        const maxDd = new Decimal(acc.maxDrawdownPct.toString());
        const ddUpdate =
          botFinalFree.lte(0) || ddPct.gte(maxDd)
            ? drawdownTripUpdate(acc, `${DRAWDOWN_REASON_PREFIX} ${ddPct.toFixed(2)}% (เกินเพดาน ${maxDd.toFixed(1)}%)`)
            : null;
        trippedNow = ddUpdate !== null;

        await tx.paperAccount.update({
          where: { id: PERSONAL_ACCOUNT_ID },
          data: {
            vaultBalanceThb: new Prisma.Decimal(vaultFinal.toFixed(4)),
            botBalanceThb: new Prisma.Decimal(botFinalFree.toFixed(4)),
            botHighWaterMarkThb: new Prisma.Decimal(nextHwm.toFixed(4)),
            botPeakEquityThb: new Prisma.Decimal(nextPeak.toFixed(4)),
            ...(ddUpdate ? { botEnabled: false, circuitBreakerTripped: true, ...ddUpdate } : {}),
          },
        });
      }

      return { closedPos, acc, skimmedThb, trippedNow, rMultiple, netPnlThb };
    }, MONEY_TX_OPTIONS);

    if (!result) return null;

    this.events.emit(POSITION_CLOSED_EVENT, result.closedPos);

    if (result.acc.notifyOnClose) {
      const simPrefix = result.closedPos.isSimulated ? '[SIM] ' : '';
      const sign = result.rMultiple.gte(0) ? '+' : '';
      void this.dispatchAlert(result.acc, {
        event: 'POSITION_CLOSED',
        venue: result.closedPos.venue,
        title: `${simPrefix}ปิดไม้${sideTh(result.closedPos.side)} BTC (${sign}${result.rMultiple.toFixed(2)}R)`,
        description: `เหตุผล: ${closeReasonTh(result.closedPos.closeReason)}${result.skimmedThb.gt(0) ? ` · ${skimAlertNoteTh(result.skimmedThb.toFixed(2), result.closedPos.venue)}` : ''}`,
        color: result.rMultiple.gte(0) ? 'good' : 'bad',
        fields: [
          { name: 'เข้า / ออก', value: `$${fmtMoney(Number(result.closedPos.entryPrice), 2)} → $${fmtMoney(Number(result.closedPos.exitPrice), 2)}` },
          { name: 'กำไร/ขาดทุนสุทธิ', value: `${result.netPnlThb.gte(0) ? '+' : ''}฿${fmtMoney(result.netPnlThb.toFixed(2), 2)}` },
        ],
      });
    }

    if (result.trippedNow && result.acc.notifyOnCircuitBreaker) {
      void this.dispatchAlert(result.acc, {
        event: 'CIRCUIT_BREAKER',
        title: 'Circuit Breaker ทำงาน — หยุดบอท BTC อัตโนมัติ',
        description: result.acc.circuitBreakerTripped
          ? `พอร์ตบอท Drawdown เกินเพดาน ${Number(result.acc.maxDrawdownPct).toFixed(1)}% ระหว่างที่ Circuit Breaker ล็อกอยู่แล้ว — สาเหตุเดิมยังอยู่: ${result.acc.circuitBreakerReason ?? 'ไม่ระบุ'}`
          : `พอร์ตบอท Drawdown เกินเพดาน ${Number(result.acc.maxDrawdownPct).toFixed(1)}% ระบบหยุดเปิดไม้ใหม่เพื่อปกป้องเงินทุนแล้ว`,
        color: 'bad',
      });
    }

    return result.closedPos;
  }

  async simulatePositionOutcome(positionId: string, outcome: 'TAKE_PROFIT' | 'STOP_LOSS' | 'TRAILING_EXIT') {
    const pos = await this.prisma.position.findUnique({ where: { id: positionId } });
    if (!pos || pos.status !== 'OPEN') throw new NotFoundException('ไม่พบไม้ที่เปิดอยู่');
    if (!pos.isSimulated) throw new BadRequestException('จำลองผลปิดได้เฉพาะไม้ SIM เท่านั้น');

    const entry = new Decimal(pos.entryPrice.toString());
    const initSl = pos.initialStopLoss ? new Decimal(pos.initialStopLoss.toString()) : entry.mul('0.98');
    const riskDist = entry.minus(initSl).abs();

    let exitPrice: Decimal;
    let reason: CloseReason = outcome;
    if (outcome === 'STOP_LOSS') {
      exitPrice = initSl;
    } else if (outcome === 'TRAILING_EXIT') {
      // Simulate a classic +2.5R trend-following trailing exit
      exitPrice = pos.side === 'LONG' ? entry.plus(riskDist.mul('2.5')) : entry.minus(riskDist.mul('2.5'));
    } else {
      exitPrice = pos.takeProfit
        ? new Decimal(pos.takeProfit.toString())
        : pos.side === 'LONG'
          ? entry.plus(riskDist.mul('2'))
          : entry.minus(riskDist.mul('2'));
    }

    const closed = await this.closePosition(positionId, reason, exitPrice.toFixed(2));
    // Close paired SIM shadow trade cleanly so SIM analytics stay coherent
    const simShadow = await this.prisma.shadowTrade.findUnique({
      where: { sourcePositionId: positionId },
    });
    if (simShadow && simShadow.status === 'OPEN' && simShadow.isSimulated) {
      const shAccount = await this.ensureAccount();
      const shEntry = new Decimal(simShadow.entryPrice.toString());
      const diff = simShadow.side === 'LONG' ? exitPrice.minus(shEntry) : shEntry.minus(exitPrice);
      const cost = shEntry.plus(exitPrice).div(2).mul(shadowCostRate(shAccount.costModel));
      const r = diff.minus(cost).div(new Decimal(simShadow.slDistanceUsd.toString()));
      await this.prisma.shadowTrade.updateMany({
        where: { id: simShadow.id, status: 'OPEN' },
        data: {
          status: 'CLOSED',
          exitPrice: new Prisma.Decimal(exitPrice.toFixed(2)),
          rMultiple: new Prisma.Decimal(r.toFixed(4)),
          closeReason: reason,
          closedAt: new Date(),
        },
      });
    }
    return closed;
  }

  async clearSimulatedTrades() {
    await this.prisma.shadowTrade.deleteMany({
      where: { accountId: PERSONAL_ACCOUNT_ID, isSimulated: true },
    });
    const res = await this.prisma.position.deleteMany({
      where: { accountId: PERSONAL_ACCOUNT_ID, isSimulated: true },
    });
    return { deletedCount: res.count };
  }

  async updateReviewNote(positionId: string, reviewNote: string) {
    return this.prisma.position.update({
      where: { id: positionId },
      data: { reviewNote: reviewNote.trim() },
    });
  }

  async resetAccount(dto: ResetAccountDto) {
    if (this.execution?.isExchangeMode()) {
      throw new BadRequestException(
        'รีเซ็ตบัญชีได้เฉพาะโหมด Paper เท่านั้น (ตอนนี้เชื่อมต่อ BINANCE_TESTNET/BINANCE_LIVE อยู่)',
      );
    }
    if (this.crossVenueLocked) {
      throw new ConflictException(
        'ห้ามรีเซ็ตบัญชีขณะที่พบไม้เปิด/ค้างจาก Venue อื่น',
      );
    }
    const crossVenue = await this.prisma.position.findMany({
      where: {
        accountId: PERSONAL_ACCOUNT_ID,
        status: { in: ['OPEN', 'CLOSING'] },
        isSimulated: false,
        venue: { not: 'PAPER' },
      },
      select: { id: true },
    });
    if (crossVenue.length > 0) {
      this.crossVenueLocked = true;
      throw new ConflictException(
        `ห้ามรีเซ็ตบัญชี: พบไม้ค้างจาก Venue อื่น (${crossVenue.map((p) => p.id).join(', ')})`,
      );
    }
    const vault = new Decimal(dto.vaultThb).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const bot = new Decimal(dto.botThb).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      // reviews#71: ledger_entries refuse DELETE unless this transaction opts in (transaction-local setting).
      await tx.$queryRaw`SELECT set_config('app.allow_ledger_reset', 'on', true)`;
      await tx.shadowTrade.deleteMany({ where: { accountId: PERSONAL_ACCOUNT_ID } });
      await tx.exchangeOrder.deleteMany({ where: { venue: 'PAPER' } });
      await tx.position.deleteMany({ where: { accountId: PERSONAL_ACCOUNT_ID, venue: 'PAPER' } });
      await tx.ledgerEntry.deleteMany({ where: { accountId: PERSONAL_ACCOUNT_ID } });

      await tx.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: {
          vaultBalanceThb: new Prisma.Decimal(vault.toFixed(4)),
          botBalanceThb: new Prisma.Decimal(bot.toFixed(4)),
          initialVaultThb: new Prisma.Decimal(vault.toFixed(4)),
          initialBotThb: new Prisma.Decimal(bot.toFixed(4)),
          botHighWaterMarkThb: new Prisma.Decimal(bot.toFixed(4)),
          botPeakEquityThb: new Prisma.Decimal(bot.toFixed(4)),
          ...(dto.skimMode ? { skimMode: dto.skimMode } : {}),
          circuitBreakerTripped: false,
          circuitBreakerReason: null,
          circuitBreakerKind: null,
          botEnabled: true,
        },
      });

      const legs = [
        ...(vault.gt(0) ? [{ wallet: 'VAULT' as const, type: 'RESET' as const, amountThb: vault, balanceAfter: vault, memo: `รีเซ็ตตู้เซฟ ฿${vault.toFixed(2)}` }] : []),
        ...(bot.gt(0) ? [{ wallet: 'BOT_FREE' as const, type: 'RESET' as const, amountThb: bot, balanceAfter: bot, memo: `รีเซ็ตพอร์ตบอท BTC ฿${bot.toFixed(2)}` }] : []),
        { wallet: 'EXTERNAL' as const, type: 'RESET' as const, amountThb: vault.plus(bot).neg(), memo: `รีเซ็ตบัญชี Paper เริ่มใหม่` },
      ];
      if (legs.length >= 2) {
        await tx.ledgerEntry.createMany({ data: buildBalancedJournalRows(PERSONAL_ACCOUNT_ID, legs) });
      }
    }, MONEY_TX_OPTIONS);

    return this.getAccountState();
  }

  async getJournalAndAnalytics(mode: 'all' | 'live' | 'sim' = 'live') {
    const account = await this.ensureAccount();
    const isSimulatedFilter = mode === 'live' ? false : mode === 'sim' ? true : undefined;

    const [closedPositions, shadowTrades, ledgerEntries, ledgerSumRow, walletSums, openMarginAgg, liveRs] = await Promise.all([
      this.prisma.position.findMany({
        where: {
          accountId: PERSONAL_ACCOUNT_ID,
          status: 'CLOSED',
          ...(isSimulatedFilter !== undefined ? { isSimulated: isSimulatedFilter } : {}),
        },
        orderBy: { closedAt: 'desc' },
        take: 200,
      }),
      this.prisma.shadowTrade.findMany({
        where: {
          accountId: PERSONAL_ACCOUNT_ID,
          status: 'CLOSED',
          ...(isSimulatedFilter !== undefined ? { isSimulated: isSimulatedFilter } : {}),
        },
        orderBy: { closedAt: 'desc' },
        take: 200,
      }),
      this.prisma.ledgerEntry.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID },
        orderBy: { createdAt: 'desc' },
        take: 80,
      }),
      this.prisma.ledgerEntry.aggregate({
        where: { accountId: PERSONAL_ACCOUNT_ID },
        _sum: { amountThb: true },
        _count: { id: true },
      }),
      this.prisma.ledgerEntry.groupBy({
        by: ['wallet'],
        where: { accountId: PERSONAL_ACCOUNT_ID },
        _sum: { amountThb: true },
      }),
      this.prisma.position.aggregate({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false },
        _sum: { marginUsedThb: true },
      }),
      // reviews#63: every closed live trade since the forward test started (not capped at 200).
      this.prisma.position.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: 'CLOSED', isSimulated: false },
        orderBy: { closedAt: 'asc' },
        select: { rMultiple: true },
      }),
    ]);

    const chronological = [...closedPositions].reverse();
    const rMultiples = chronological.map((p) => Number(p.rMultiple ?? 0));
    // Commission per trade in R (costUsd / initial risk), so avgCostR is no longer always 0. reviews#40 stats nit
    const costRs = chronological
      .filter((p) => Number(p.initialRiskUsd) > 0 && p.costUsd !== null)
      .map((p) => Number(p.costUsd) / Number(p.initialRiskUsd));
    const shadowRs = [...shadowTrades].reverse().map((s) => Number(s.rMultiple ?? 0));
    const botQuant = computeQuantStats(rMultiples, costRs);
    const botExpectancyCi = computeExpectancyCi(rMultiples);
    const shadowQuant = computeQuantStats(shadowRs);

    const daysRunning = Math.max(
      0,
      Math.floor((Date.now() - account.createdAt.getTime()) / (24 * 3600 * 1000)),
    );

    const ledgerNetSum = new Decimal(ledgerSumRow._sum.amountThb?.toString() ?? '0').toFixed(4);
    const invariants = evaluateLedgerInvariants({
      walletSums: walletSums.map((w) => ({ wallet: w.wallet, sumThb: w._sum.amountThb?.toString() ?? '0' })),
      ledgerNetSumThb: ledgerNetSum,
      botBalanceThb: account.botBalanceThb.toString(),
      vaultBalanceThb: account.vaultBalanceThb.toString(),
      openMarginThb: openMarginAgg._sum.marginUsedThb?.toString() ?? '0',
    });
    const sinceStart = computeSinceStartDrawdownR(liveRs.map((p) => Number(p.rMultiple ?? 0)));
    const activeVenue = getVenueLabel(this.getActiveVenue());

    return {
      mode,
      forwardTestProgress: {
        startedAt: account.createdAt.toISOString(),
        daysRunning,
        targetDays: 14,
        // The N / 50 counter belongs to one venue: Paper trades do not count toward a Testnet test.
        liveClosedTrades: await this.countForwardTestTrades(),
        venue: activeVenue.mode,
        venueLabelTh: activeVenue.labelTh,
        // Never reset by the circuit breaker; only resetAccount (PAPER) deletes positions.
        sinceStart,
      },
      botQuant,
      botExpectancyCi,
      shadowQuant,
      ledgerAudit: {
        totalRows: ledgerSumRow._count.id,
        sumThb: ledgerNetSum,
        // reviews#71: balanced = every invariant holds, not only the journal sum.
        balanced: invariants.every((i) => i.ok),
        sumBalanced: ledgerNetSum === '0.0000',
        invariants,
        ...(invariants.some((i) => !i.ok)
          ? { reasonTh: invariants.filter((i) => !i.ok).map((i) => i.labelTh).join(' · ') }
          : {}),
      },
      closedPositions: closedPositions.map((p) => ({
        ...p,
        closeReasonTh: closeReasonTh(p.closeReason),
        venueLabelTh: p.isSimulated ? 'SIM (ไม่ใช้เงิน)' : getVenueLabel(p.venue).labelTh,
      })),
      ledgerEntries,
    };
  }

  /**
   * Reconciles missed stop-losses after boot or WebSocket open/reconnection.
   * - Serialized via `runSerialized` with `reconcileExchangeState` and `ratchetTrailingStops`.
   * - Exchange mode: NEVER fetches 1m klines and NEVER calls `closePosition`/SELL; queries all
   *   stored SL clientOrderIds from `position_stop_events` and settles via `settleFromExchangeFill`.
   * - PAPER mode: paginates 1m klines over `[gapStart, scanEnd]` and compares each bar against the
   *   stop in force at `barOpenMs` (`bar.time * 1000`).
   */
  async reconcileMissedStops(): Promise<number> {
    return this.runSerialized(() => this.reconcileMissedStopsInternal());
  }

  private async reconcileMissedStopsInternal(): Promise<number> {
    let closedCount = 0;
    let failed = false;
    let needsRetry = false;
    // A CLOSING position that still needs work: retried on the timer, but never holds the tick stops of OPEN positions
    let closingRetry = false;
    let closingFailed = false;
    let failureReason = '';
    const startGen = this.gapGen;
    const scanEnd = new Date();

    try {
      const gapStart = await this.readWatermark();
      const activePositions = await this.prisma.position.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false },
        include: {
          stopEvents: {
            orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }],
          },
        },
      });
      const stuckClosing = activePositions.filter((p) => p.status === 'CLOSING');
      const openPositions = activePositions.filter((p) => p.status === 'OPEN');

      const isExchange = Boolean(this.execution?.isExchangeMode());
      const activeMode = (this.execution?.getMode() ?? 'PAPER') as ExecutionVenue;

      if (isExchange) {
        // Step A: Sweep PENDING / UNKNOWN exchange_orders on activeMode
        const pendingOrUnknown = await this.prisma.exchangeOrder.findMany({
          where: { venue: activeMode, status: { in: ['PENDING', 'UNKNOWN'] } },
          orderBy: { createdAt: 'asc' },
        });
        for (const eo of pendingOrUnknown) {
          try {
            const lookup = await this.execution!.queryOrderByClientId(eo.symbol, eo.clientOrderId);
            if (lookup.kind === 'not_found') {
              if (this.isYoungUnknownOrder(eo)) {
                // Not concluded yet: an exit keeps the restore blocked, a buy keeps entries blocked, until the settle window passes
                closingRetry = true;
                continue;
              }
              await this.prisma.exchangeOrder.update({
                where: { id: eo.id },
                data: { status: 'EXPIRED', rejectReason: 'not_found_on_boot_sweep' },
              });
              continue;
            }
            const sweptSide = eo.side as 'BUY' | 'SELL';
            const { raw: sweptOrder, feeEstimated } = await this.resolveQueriedBuyFills(eo.symbol, lookup.order, sweptSide);
            let parsed = await this.syncOrderIntentFromRaw(eo.id, sweptOrder, sweptSide, activeMode);
            if (feeEstimated) parsed = applyEstimatedBuyFee(parsed);
            if (eo.role === 'ENTRY_BUY' && !eo.positionId && new Decimal(parsed.netReceivedQtyBtc).gt(0)) {
              const latestQuote = this.market.getLatest();
              const parsedAvg = new Decimal(parsed.avgFillPriceUsd || '0');
              const refPrice = parsedAvg.gt(0)
                ? parsed.avgFillPriceUsd
                : eo.refPriceAtSend && new Decimal(eo.refPriceAtSend.toString()).gt(0)
                  ? eo.refPriceAtSend.toString()
                  : this.isFreshQuote(latestQuote)
                    ? latestQuote.price
                    : null;
              const orphanStop = refPrice
                ? Decimal.max('0.01', new Decimal(refPrice).mul('0.98')).toFixed(2)
                : null;
              if (refPrice && orphanStop) {
                await this.placeEmergencyOrphanSl(
                  parsed.netReceivedQtyBtc,
                  orphanStop,
                  refPrice,
                  activeMode,
                  eo.clientOrderId,
                );
              } else {
                needsRetry = true;
              }
              let accForAlert: PaperAccount | null = null;
              try {
                accForAlert = await this.prisma.paperAccount.update({
                  where: { id: PERSONAL_ACCOUNT_ID },
                  data: {
                    botEnabled: false,
                    circuitBreakerTripped: true,
                    circuitBreakerReason: `Boot sweep found orphan ENTRY_BUY ${eo.clientOrderId} (${parsed.netReceivedQtyBtc} BTC)`,
                    circuitBreakerKind: 'OPERATIONAL',
                  },
                });
              } catch {
                // Best-effort DB CB trip; alert MUST fire outside try
              }
              await this.dispatchAlert(accForAlert, {
                event: 'CIRCUIT_BREAKER',
                title: orphanStop
                  ? '🚨 พบ Orphan BUY ค้างจากรอบก่อน — วาง SL ป้องกันและล็อกบอทแล้ว'
                  : '🚨 พบ Orphan BUY ค้างจากรอบก่อน (ไม่มีราคาสด — ล็อกบอทโดยไม่วาง SL)',
                description: orphanStop
                  ? `Order ${eo.clientOrderId} ฟิลล์ ${parsed.netReceivedQtyBtc} BTC โดยไม่มี Position ใน DB — วาง ORPHAN_SL @ $${orphanStop}`
                  : `Order ${eo.clientOrderId} ฟิลล์ ${parsed.netReceivedQtyBtc} BTC แต่ไม่มีราคา Fill/Quote สดสำหรับคำนวณ SL`,
                color: 'bad',
              }).catch(() => undefined);
            }
          } catch (err) {
            failed = true;
            const msg = err instanceof Error ? err.message : String(err);
            failureReason = msg;
            this.logger.warn(`Boot sweep exchangeOrder(${eo.clientOrderId}) failed: ${msg}`);
          }
        }

        // Step B: Resolve stuck CLOSING positions
        for (const pos of stuckClosing) {
          if (!pos.isSimulated && pos.venue !== activeMode) {
            if (!this.alertedStuckClosingIds.has(pos.id)) {
              this.alertedStuckClosingIds.add(pos.id);
              const acc = await this.ensureAccount().catch(() => null);
              await this.tripUnprotectedStopBreaker(
                acc,
                '🚨 พบไม้ CLOSING ข้าม Venue ตอนกู้คืนระบบ',
                `Position ${pos.id} (venue=${pos.venue}) ไม่ตรงกับโหมด ${activeMode}`,
                `Cross-venue CLOSING position ${pos.id}`,
                pos.venue,
              );
            }
            continue;
          }
          try {
            const res = await this.resolveClosingPosition(pos, activeMode);
            if (res.resolved) {
              this.alertedStuckClosingIds.delete(pos.id);
              if (res.closed) closedCount++;
            } else {
              if (res.needsRetry) closingRetry = true;
              if (res.tripBreaker && !this.alertedStuckClosingIds.has(pos.id)) {
                this.alertedStuckClosingIds.add(pos.id);
                const acc = await this.ensureAccount().catch(() => null);
                await this.tripUnprotectedStopBreaker(
                  acc,
                  '🚨 พบไม้ค้างสถานะ CLOSING ตอนกู้คืนระบบ',
                  `Position ${pos.id} ยังปิดไม่สำเร็จ (${res.reason ?? 'unknown'})`,
                  `Stuck CLOSING position(s): ${pos.id}`,
                );
              }
            }
          } catch (err) {
            closingRetry = true;
            closingFailed = true;
            const msg = err instanceof Error ? err.message : String(err);
            failureReason = msg;
            this.logger.warn(`resolveClosingPosition(${pos.id}) failed: ${msg}`);
          }
        }

        // Step C: Reconcile OPEN positions
        for (const pos of openPositions) {
          if (pos.side !== 'LONG') continue;
          if (!pos.isSimulated && pos.venue !== activeMode) {
            const acc = await this.ensureAccount().catch(() => null);
            await this.tripUnprotectedStopBreaker(
              acc,
              '🚨 พบไม้ OPEN ข้าม Venue ตอนกู้คืนระบบ',
              `Position ${pos.id} (venue=${pos.venue}) ไม่ตรงกับโหมด ${activeMode}`,
              `Cross-venue OPEN position ${pos.id}`,
              pos.venue,
            );
            continue;
          }
          try {
            const res = await this.reconcileExchangePositionStop(pos);
            if (res.closed) closedCount++;
            if (res.needsRetry) needsRetry = true;
          } catch (err) {
            failed = true;
            const msg = err instanceof Error ? err.message : String(err);
            failureReason = msg;
            this.logger.warn(`reconcileMissedStops(${pos.id}) failed: ${msg}`);
          }
        }
      } else {
        if (stuckClosing.length > 0) {
          const stuckIds = stuckClosing.map((p) => p.id).join(', ');
          const acc = await this.ensureAccount().catch(() => null);
          await this.tripUnprotectedStopBreaker(
            acc,
            '🚨 พบไม้ค้างสถานะ CLOSING ตอนกู้คืนระบบ',
            `Positions stuck in CLOSING: ${stuckIds} — กรุณาตรวจสอบและ Reconcile`,
            `Stuck CLOSING position(s): ${stuckIds}`,
          );
        }
        // PAPER mode: compute single shared minScanStartMs and fetch 1m klines once
        const paperPlans: Array<{
          pos: (typeof openPositions)[number];
          stopEvents: Array<{ stopLoss: Prisma.Decimal | Decimal; effectiveFrom: Date }>;
          scanStartMs: number;
        }> = [];
        let minScanStartMs = Infinity;

        for (const pos of openPositions) {
          if (pos.venue !== 'PAPER') {
            if (!this.alertedCrossVenueIds.has(pos.id)) {
              this.alertedCrossVenueIds.add(pos.id);
              const acc = await this.ensureAccount().catch(() => null);
              await this.tripUnprotectedStopBreaker(
                acc,
                '🚨 พบไม้ OPEN ข้าม Venue ในโหมด PAPER',
                `Position ${pos.id} (venue=${pos.venue}) จะไม่ถูกจำลองปิดด้วย 1m klines ในโหมด PAPER`,
                `Cross-venue OPEN position ${pos.id} in PAPER`,
                pos.venue,
              );
            }
            continue;
          }
          const stopEvents = await this.loadPositionStopEventsAsc(pos);
          if (stopEvents.length === 0) continue;
          const posScanStartMs = gapStart
            ? Math.max(pos.openedAt.getTime(), gapStart.getTime())
            : pos.openedAt.getTime();
          if (posScanStartMs < minScanStartMs) minScanStartMs = posScanStartMs;
          paperPlans.push({ pos, stopEvents, scanStartMs: posScanStartMs });
        }

        if (paperPlans.length > 0) {
          const bars = await this.market.get1mKlinesSince(minScanStartMs, scanEnd.getTime());
          for (const { pos, stopEvents, scanStartMs } of paperPlans) {
            try {
              const openedSec = Math.floor(pos.openedAt.getTime() / 1000);
              for (const bar of bars) {
                const barOpenMs = bar.time * 1000;
                if (bar.time <= openedSec || barOpenMs < scanStartMs) continue;
                // Spanning bar rule: evaluate against the stop in force at barOpenMs
                const activeStop = this.resolveStopAtBarOpen(stopEvents, barOpenMs);
                if (!activeStop) continue;

                const sl = Number(activeStop.stopLoss.toString());
                if (pos.side === 'LONG' && bar.low <= sl) {
                  const fill = bar.open <= sl ? bar.open : sl;
                  await this.closePosition(pos.id, 'STOP_LOSS', fill.toFixed(2), { closedAt: new Date(barOpenMs) });
                  closedCount++;
                  break;
                }
                if (pos.side === 'SHORT' && bar.high >= sl) {
                  const fill = bar.open >= sl ? bar.open : sl;
                  await this.closePosition(pos.id, 'STOP_LOSS', fill.toFixed(2), { closedAt: new Date(barOpenMs) });
                  closedCount++;
                  break;
                }
              }
            } catch (err) {
              failed = true;
              const msg = err instanceof Error ? err.message : String(err);
              failureReason = msg;
              this.logger.warn(`reconcileMissedStops(${pos.id}) failed: ${msg}`);
            }
          }
        }
      }
    } catch (err) {
      failed = true;
      const msg = err instanceof Error ? err.message : String(err);
      failureReason = msg;
      this.logger.warn(`reconcileMissedStops failed: ${msg}`);
    }

    // gapPending holds the tick stops of every OPEN exchange position: only the sweep, the OPEN-position checks or a
    // global failure keep it. A CLOSING position's retry is scoped to that position (reviews#50, round 2).
    if (!failed && !needsRetry) {
      try {
        await this.writeWatermark(scanEnd);
        if (this.gapGen === startGen) {
          this.gapPending = false;
        }
        if (!closingFailed) this.reconcileFailureAlerted = false;
        if (!closingRetry) {
          this.reconcileRetryAttempt = 0;
          if (this.reconcileRetryTimer) {
            clearTimeout(this.reconcileRetryTimer);
            this.reconcileRetryTimer = null;
          }
        }
      } catch (err) {
        failed = true;
        failureReason = err instanceof Error ? err.message : String(err);
        this.logger.warn(`reconcileMissedStops writeWatermark failed: ${failureReason}`);
      }
    }

    if (failed || needsRetry) this.gapPending = true;
    if (failed || needsRetry || closingRetry) {
      this.scheduleReconcileRetry();
      if ((failed || closingFailed) && !this.reconcileFailureAlerted) {
        this.reconcileFailureAlerted = true;
        try {
          const acc = await this.ensureAccount();
          await this.dispatchAlert(acc, {
            event: 'CIRCUIT_BREAKER',
            title: '⚠️ กู้คืน Stop-Loss ช่วง Downtime ไม่สำเร็จ',
            description: `reconcileMissedStops ล้มเหลว (${failureReason || 'unknown'}) — ระบบจะลองใหม่อัตโนมัติ`,
            color: 'bad',
          });
        } catch {
          // Best-effort deduped failure alert
        }
      }
    }

    return closedCount;
  }

  private async reconcileExchangePositionStop(pos: {
    id: string;
    symbol: string;
    quantity: Prisma.Decimal;
    stopLoss?: Prisma.Decimal | null;
    stopEvents?: Array<{
      stopLoss: Prisma.Decimal | Decimal;
      stopClientOrderId?: string | null;
      effectiveFrom: Date;
    }>;
  }): Promise<{ closed: boolean; needsRetry: boolean }> {
    const slIds = await this.getPositionStopOrderClientIds(pos);
    if (slIds.length === 0 || !this.execution) {
      if (!(await this.isPositionStillOpen(pos.id))) return { closed: false, needsRetry: false };
      const acc = await this.ensureAccount();
      await this.tripUnprotectedStopBreaker(
        acc,
        '🚨 ไม่พบประวัติ Stop-Loss บน Exchange',
        `Position ${pos.id} ไม่มี stopClientOrderId สำหรับตรวจสอบ`,
        `ไม่พบ SL clientOrderId ของไม้ ${pos.id}`,
      );
      return { closed: false, needsRetry: false };
    }

    let activeNewOrder: BinanceSpotOrderRaw | null = null;
    for (const cid of slIds) {
      const res = await this.execution.queryOrderByClientId(pos.symbol, cid);
      if (res.kind !== 'found') continue;
      const ord = res.order;
      const execQty = new Decimal(ord.executedQty || '0');
      const origQty = new Decimal(ord.origQty || '0');

      if (ord.status === 'FILLED' && execQty.gt(0)) {
        const filledCid = ord.clientOrderId || cid;
        await this.settleFromExchangeFill(pos, ord, 'OPEN', [
          {
            clientOrderId: filledCid,
            executedQty: execQty.toFixed(8),
            role: this.inferOrderRoleFromClientId(filledCid),
            status: 'FILLED',
          },
        ]);
        return { closed: true, needsRetry: false };
      }

      if (
        ord.status === 'PARTIALLY_FILLED' ||
        ((ord.status === 'CANCELED' || ord.status === 'EXPIRED') &&
          execQty.gt(0) &&
          origQty.gt(0) &&
          execQty.lt(origQty))
      ) {
        if (!(await this.isPositionStillOpen(pos.id))) return { closed: false, needsRetry: false };
        const acc = await this.ensureAccount();
        await this.tripUnprotectedStopBreaker(
          acc,
          '🚨 Stop-Loss ถูกจับคู่บางส่วน (PARTIALLY_FILLED)',
          `Order ${ord.clientOrderId} ฟิลล์ ${execQty.toFixed(5)}/${origQty.toFixed(5)} BTC — หยุดบอทเพื่อตรวจสอบ`,
          `SL order ${ord.clientOrderId} PARTIALLY_FILLED`,
        );
        return { closed: false, needsRetry: false };
      }

      if (ord.status === 'NEW' && !activeNewOrder) {
        activeNewOrder = ord;
      }
    }

    if (activeNewOrder) {
      const latest = this.market.getLatest();
      if (!this.isFreshQuote(latest)) {
        return { closed: false, needsRetry: true };
      }
      const limitPrice =
        activeNewOrder.price && new Decimal(activeNewOrder.price).gt(0)
          ? new Decimal(activeNewOrder.price)
          : new Decimal(
              computeStopLossLimitPrice(
                activeNewOrder.stopPrice || pos.stopLoss?.toString() || '0',
              ),
            );
      if (limitPrice.gt(0) && new Decimal(latest.bestBid).lt(limitPrice)) {
        if (!(await this.isPositionStillOpen(pos.id))) return { closed: false, needsRetry: false };
        const acc = await this.ensureAccount();
        await this.tripUnprotectedStopBreaker(
          acc,
          '🚨 ราคาทะลุ Limit ของ STOP_LOSS_LIMIT แล้ว!',
          `Bid $${latest.bestBid} ต่ำกว่า Limit $${limitPrice.toFixed(2)} ของ ${activeNewOrder.clientOrderId} — ออเดอร์อาจไม่ฟิลล์`,
          `Gapped STOP_LOSS_LIMIT (${activeNewOrder.clientOrderId})`,
        );
      }
      return { closed: false, needsRetry: false };
    }

    if (!(await this.isPositionStillOpen(pos.id))) return { closed: false, needsRetry: false };
    const acc = await this.ensureAccount();
    await this.tripUnprotectedStopBreaker(
      acc,
      '🚨 ไม่พบคำสั่ง Stop-Loss ที่เปิดอยู่บน Binance!',
      `Position ${pos.id} ไม่มี SL ค้างบนกระดาน (not_found/canceled)`,
      `ไม่พบ SL บนกระดานสำหรับไม้ ${pos.id}`,
    );
    return { closed: false, needsRetry: false };
  }

  /**
   * Compares local open live LONG BTC positions against Binance Spot balances (free + locked)
   * and open protective stop orders. Trips circuit breaker fail-closed if drift or missing SL is found.
   */
  async reconcileExchangeState(): Promise<ReconciliationReport> {
    return this.runSerialized(() => this.reconcileExchangeStateInternal());
  }

  private async reconcileExchangeStateInternal(allowSettleFilledSl = true): Promise<ReconciliationReport> {
    const checkedAt = new Date().toISOString();
    if (!this.execution?.isExchangeMode()) {
      const skippedReport: ReconciliationReport = {
        mode: 'PAPER',
        checkedAt,
        ok: true,
        skipped: true,
        localOpenQtyBtc: '0.00000',
        exchangeFreeBtc: '0.00000',
        exchangeLockedBtc: '0.00000',
        exchangeTotalBtc: '0.00000',
        driftBtc: '0.00000',
        openOrdersCount: 0,
        slCoveredQtyBtc: '0.00000',
        missingStopOrder: false,
      };
      this.execution?.setLastReconciliation(skippedReport);
      return skippedReport;
    }

    const activeMode = this.execution.getMode() as ExecutionVenue;
    const [{ mode, balances }, openOrders, activeLongs, entryBuys, activeSlOrders] = await Promise.all([
      this.execution.getExchangeBalances(),
      this.execution.getOpenOrders(PRIMARY_SYMBOL),
      this.prisma.position.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false, side: 'LONG' },
        select: {
          id: true,
          symbol: true,
          status: true,
          quantity: true,
          stopLoss: true,
          venue: true,
          stopEvents: { select: { stopClientOrderId: true } },
        },
      }),
      this.prisma.exchangeOrder.findMany({
        // EXPIRED/CANCELED included: a partial fill ends in one of them
        where: { venue: activeMode, role: 'ENTRY_BUY', status: { in: ['FILLED', 'PARTIALLY_FILLED', 'EXPIRED', 'CANCELED'] } },
      }),
      this.prisma.exchangeOrder.findMany({
        where: {
          venue: activeMode,
          role: { in: ['INITIAL_SL', 'TRAILING_SL', 'RESTORE_SL'] },
          // EXPIRED included: an SL intent marked not_found after its POST timed out can still appear on the book later
          status: { in: ['NEW', 'PARTIALLY_FILLED', 'PENDING', 'UNKNOWN', 'EXPIRED'] },
        },
      }),
    ]);

    const sameVenueLongs = activeLongs.filter((r) => r.venue === activeMode);
    const sameVenuePosIds = new Set(sameVenueLongs.map((r) => r.id));
    const crossVenueLongs = activeLongs.filter((r) => r.venue !== activeMode);
    const localOpenQtyBtc = sameVenueLongs.reduce(
      (sum, r) => sum.plus(r.quantity.toString()),
      new Decimal(0),
    );
    let knownDustBtc = new Decimal(0);
    let unlinkedEntryBtc = new Decimal(0);
    const unlinkedEntryIds: string[] = [];
    for (const eb of entryBuys) {
      const exec = new Decimal(eb.executedQty?.toString() ?? '0');
      const btcFee = (eb.commissionAsset || '').toUpperCase() === 'BTC'
        ? new Decimal(eb.commission?.toString() ?? '0')
        : new Decimal(0);
      if (eb.positionId) {
        const booked = new Decimal(eb.bookedQty?.toString() ?? '0');
        const dust = Decimal.max(0, exec.minus(btcFee).minus(booked));
        knownDustBtc = knownDustBtc.plus(dust);
      } else {
        const netUnlinked = Decimal.max(0, exec.minus(btcFee));
        if (netUnlinked.gt(0)) {
          unlinkedEntryBtc = unlinkedEntryBtc.plus(netUnlinked);
          unlinkedEntryIds.push(eb.clientOrderId);
        }
      }
    }
    const baselineBtc = this.getConfiguredBaselineBtc();
    const knownPositionSlClientIds = new Set<string>();
    const openOrderCidSet = new Set(openOrders.map((o) => o.clientOrderId));
    for (const o of activeSlOrders) {
      if (o.positionId && sameVenuePosIds.has(o.positionId)) {
        knownPositionSlClientIds.add(o.clientOrderId);
        if (o.status === 'EXPIRED' && openOrderCidSet.has(o.clientOrderId)) {
          this.logger.warn(`SL intent ${o.clientOrderId} was marked EXPIRED but is resting on Binance — syncing status to NEW`);
          await this.prisma.exchangeOrder.update({ where: { id: o.id }, data: { status: 'NEW' } });
        }
      }
    }
    for (const r of sameVenueLongs) {
      const evs = (r as { stopEvents?: Array<{ stopClientOrderId?: string | null }> }).stopEvents ?? [];
      for (const ev of evs) {
        if (ev.stopClientOrderId) knownPositionSlClientIds.add(ev.stopClientOrderId);
      }
    }

    const btcBal = balances.find((b) => b.asset.toUpperCase() === 'BTC');
    const usdtBal = balances.find((b) => b.asset.toUpperCase() === 'USDT');
    const exchangeFreeBtc = new Decimal(btcBal?.free ?? '0');
    const exchangeLockedBtc = new Decimal(btcBal?.locked ?? '0');

    const evalRes = evaluateReconciliationDrift({
      localOpenQtyBtc,
      exchangeFreeBtc,
      exchangeLockedBtc,
      openOrdersCount: openOrders.length,
      openOrders,
      exchangeFreeUsdt: usdtBal?.free ?? '0',
      baselineBtc,
      knownDustBtc: knownDustBtc.plus(unlinkedEntryBtc),
      knownPositionSlClientIds,
    });

    // If exchange SL filled before WS tick arrived, settle from exchange fill instead of tripping a false-positive CB
    if (
      allowSettleFilledSl &&
      !evalRes.ok &&
      (evalRes.missingStopOrder || new Decimal(evalRes.driftBtc).lt(0))
    ) {
      const openOrderCids = new Set(openOrders.map((o) => o.clientOrderId));
      let settledAny = false;
      for (const pos of sameVenueLongs) {
        if (pos.status !== 'OPEN') continue;
        const posSlIds = new Set<string>();
        for (const o of activeSlOrders) {
          if (o.positionId === pos.id) posSlIds.add(o.clientOrderId);
        }
        const evs = (pos as { stopEvents?: Array<{ stopClientOrderId?: string | null }> }).stopEvents ?? [];
        for (const ev of evs) {
          if (ev.stopClientOrderId) posSlIds.add(ev.stopClientOrderId);
        }
        if (Array.from(posSlIds).some((cid) => openOrderCids.has(cid))) continue;

        for (const cid of posSlIds) {
          try {
            const qRes = await this.execution.queryOrderByClientId(pos.symbol || PRIMARY_SYMBOL, cid);
            if (qRes.kind !== 'found') continue;
            const ord = qRes.order;
            const execQty = new Decimal(ord.executedQty || '0');
            if (ord.status === 'FILLED' && execQty.gt(0)) {
              const filledCid = ord.clientOrderId || cid;
              await this.settleFromExchangeFill(pos, ord, 'OPEN', [
                {
                  clientOrderId: filledCid,
                  executedQty: execQty.toFixed(8),
                  role: this.inferOrderRoleFromClientId(filledCid),
                  status: 'FILLED',
                },
              ]);
              settledAny = true;
              break;
            }
          } catch (err) {
            this.logger.warn(
              `reconcileExchangeState SL fill check (${pos.id}/${cid}) failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
      if (settledAny) {
        return this.reconcileExchangeStateInternal(false);
      }
    }

    const crossVenueSuffix =
      crossVenueLongs.length > 0
        ? `พบไม้ข้าม Venue (${crossVenueLongs.length} ไม้) ในโหมด ${activeMode}`
        : null;
    const unlinkedSuffix =
      unlinkedEntryIds.length > 0
        ? `พบ ENTRY_BUY ที่ยังไม่ผูก Position (${unlinkedEntryIds.join(', ')})`
        : null;
    const combinedOk = evalRes.ok && crossVenueLongs.length === 0 && unlinkedEntryIds.length === 0;
    const combinedReason = [evalRes.reasonTh, crossVenueSuffix, unlinkedSuffix].filter(Boolean).join(' · ') || undefined;

    const usdt = await this.checkUsdtCash(activeMode, usdtBal);
    const report: ReconciliationReport = {
      mode,
      checkedAt,
      ...evalRes,
      ok: combinedOk,
      ...(combinedReason ? { reasonTh: combinedReason } : {}),
      usdt,
    };
    this.execution.setLastReconciliation(report);

    if (report.ok) {
      this.lastReconcileFailKey = null;
      return report;
    }

    const reason = report.reasonTh || 'Exchange reconciliation mismatch';
    this.logger.error(`Reconciliation failed — tripping circuit breaker: ${reason}`);

    let acc: PaperAccount | null = null;
    try {
      acc = await this.prisma.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: {
          botEnabled: false,
          circuitBreakerTripped: true,
          circuitBreakerReason: reason,
          circuitBreakerKind: 'RECONCILE_MISMATCH',
        },
      });
    } catch {
      // Best-effort DB CB trip; alert MUST fire outside try
    }

    if (this.lastReconcileFailKey !== reason) {
      this.lastReconcileFailKey = reason;
      await this.dispatchAlert(acc, {
        event: 'CIRCUIT_BREAKER',
        title: '🚨 Exchange Reconciliation ไม่ตรงกัน — ล็อกบอททันที',
        description: reason,
        color: 'bad',
        fields: [
          { name: 'Local BTC', value: report.localOpenQtyBtc },
          { name: 'Binance (Free+Locked)', value: report.exchangeTotalBtc },
          { name: 'Open Stop Orders', value: String(report.openOrdersCount) },
        ],
      }).catch((alertErr) =>
        this.logger.warn(`Reconciliation alert failed: ${alertErr instanceof Error ? alertErr.message : String(alertErr)}`),
      );
    }

    return report;
  }

  /**
   * USDT side of the reconcile (reviews#53): exchange USDT (free + locked) must cover the bot's free cash
   * in the ledger. Alert-only by design: it never trips the circuit breaker, never changes `ok` and
   * never trades, because the ledger is THB at historical FX (an FX move alone opens a gap; the
   * tolerance band absorbs ordinary moves). A surplus (e.g. skimmed profit still on Binance, testnet
   * faucet funds) is not a finding. Alerts once per deficit episode; on by default only in
   * BINANCE_LIVE (`USDT_RECONCILE_ALERT=true|false` overrides) because testnet balances are unrelated
   * to the ledger.
   */
  private async checkUsdtCash(
    activeMode: ExecutionVenue,
    usdtBal: { free?: string; locked?: string } | undefined,
  ): Promise<UsdtCashDrift> {
    let acc: PaperAccount | null = null;
    try {
      acc = await this.prisma.paperAccount.findUnique({ where: { id: PERSONAL_ACCOUNT_ID } });
    } catch (err) {
      this.logger.warn(`USDT reconcile: account read failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const fx = new Decimal(this.market.getLatest()?.usdThb ?? this.market.getUsdThb());
    if (!acc || !fx.gt(0)) {
      return {
        checked: false,
        exchangeTotalUsdt: new Decimal(usdtBal?.free ?? '0').plus(usdtBal?.locked ?? '0').toFixed(2),
        ledgerBotFreeUsdt: '0.00',
        driftUsdt: '0.00',
        toleranceUsdt: '0.00',
        deficit: false,
      };
    }
    const drift = evaluateUsdtCashDrift({
      exchangeFreeUsdt: new Decimal(usdtBal?.free ?? '0'),
      exchangeLockedUsdt: new Decimal(usdtBal?.locked ?? '0'),
      ledgerBotFreeThb: new Decimal(acc.botBalanceThb.toString()),
      usdThb: fx,
    });
    if (!drift.deficit) {
      this.usdtDeficitAlerted = false;
      return drift;
    }
    this.logger.warn(`USDT reconcile drift: ${drift.reasonTh}`);
    const envFlag = (process.env.USDT_RECONCILE_ALERT || '').trim().toLowerCase();
    const alertOn = envFlag ? envFlag === 'true' : activeMode === 'BINANCE_LIVE';
    if (alertOn && !this.usdtDeficitAlerted) {
      this.usdtDeficitAlerted = true;
      await this.dispatchAlert(acc, {
        event: 'CIRCUIT_BREAKER',
        title: '⚠️ USDT บน Binance น้อยกว่าสมุดบัญชี (แจ้งเตือนเท่านั้น)',
        description: `${drift.reasonTh} — ระบบไม่ได้ล็อกบอทหรือเทรดอัตโนมัติ กรุณาตรวจสอบ`,
        color: 'bad',
        fields: [
          { name: 'Binance USDT', value: drift.exchangeTotalUsdt },
          { name: 'Ledger BOT_FREE (USDT)', value: drift.ledgerBotFreeUsdt },
          { name: 'Tolerance', value: drift.toleranceUsdt },
        ],
      }).catch((alertErr) =>
        this.logger.warn(`USDT drift alert failed: ${alertErr instanceof Error ? alertErr.message : String(alertErr)}`),
      );
    }
    return drift;
  }

  /**
   * Emergency Kill Switch (P0-4 / #32):
   * - Always disables bot + trips CB.
   * - Cancels ONLY non-protective (entry) orders so position SLs (`sl_`/`tsl_`/`rsl_`) and `osl_` stay intact.
   * - When flatten=true: closes each position individually in try/catch (fetching REST bookTicker when WS is stale),
   *   and dispatches summary alert in `finally`.
   */
  async emergencyKillSwitch(opts?: { reason?: string; flatten?: boolean }) {
    const reason = opts?.reason?.trim() || 'Emergency Kill Switch ถูกสั่งงานโดยผู้ใช้';
    const acc = await this.prisma.paperAccount.update({
      where: { id: PERSONAL_ACCOUNT_ID },
      data: {
        botEnabled: false,
        circuitBreakerTripped: true,
        circuitBreakerReason: reason,
        circuitBreakerKind: 'USER_KILL',
      },
    });

    let canceledOrders = 0;
    const cancelErrors: string[] = [];
    // A failed open-orders fetch means we do not know what is still on the book: not "1 cancel failure".
    let openOrdersError: string | null = null;
    let closedPositions = 0;
    const slRestoredPositions: string[] = [];
    const failedPositions: string[] = [];
    const skippedPositions: string[] = [];
    const results: Array<{
      positionId: string;
      outcome: 'CLOSED' | 'ALREADY_CLOSED' | 'SL_RESTORED' | 'SKIPPED' | 'FAILED';
      error?: string;
    }> = [];

    try {
      if (this.execution?.isExchangeMode()) {
        await this.runSerialized(async () => {
          try {
            const openOrders = await this.execution!.getOpenOrders(PRIMARY_SYMBOL);
            for (const ord of openOrders) {
              if (isProtectiveOrder(ord)) continue;
              try {
                const res = await this.execution!.cancelOrderByClientId(ord.symbol || PRIMARY_SYMBOL, ord.clientOrderId);
                if (res.canceled) canceledOrders += 1;
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                cancelErrors.push(`${ord.clientOrderId}: ${msg}`);
                this.logger.warn(`Kill switch cancel entry (${ord.clientOrderId}) failed: ${msg}`);
              }
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            openOrdersError = msg;
            this.logger.warn(`Kill switch getOpenOrders failed: ${msg}`);
          }
        });
      }

      if (opts?.flatten) {
        const activeVenue = this.getActiveVenue();
        // One read for both states: a position moving OPEN -> CLOSING between two reads would be in neither list
        const active = await this.prisma.position.findMany({
          where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false, venue: activeVenue },
        });
        for (const pos of active.filter((p) => p.status === 'CLOSING')) {
          skippedPositions.push(pos.id);
          results.push({ positionId: pos.id, outcome: 'SKIPPED', error: 'status=CLOSING' });
        }
        for (const pos of active.filter((p) => p.status !== 'CLOSING')) {
          try {
            const wsQuote = this.market.getLatest();
            let closed: { status?: string } | null = null;
            if (this.isFreshQuote(wsQuote)) {
              closed = await this.closePosition(pos.id, 'CIRCUIT_BREAKER');
            } else if (this.execution?.isExchangeMode()) {
              const restBook = await this.execution.getRestBookTicker(pos.symbol);
              const usdThb = this.market.getUsdThb();
              const restTick: BtcTick = {
                symbol: pos.symbol,
                price: restBook.bidPrice,
                bestBid: restBook.bidPrice,
                bestAsk: restBook.askPrice,
                spreadUsd: new Decimal(restBook.askPrice).minus(restBook.bidPrice).toFixed(2),
                spreadBps: '0.00',
                hasBook: true,
                open24h: '0',
                high24h: '0',
                low24h: '0',
                volume24hQuote: '0',
                changePct24h: '0',
                usdThb,
                btcThbPrice: new Decimal(restBook.bidPrice).mul(usdThb).toFixed(0),
                session: 'ASIA',
                updatedAt: new Date().toISOString(),
              };
              closed = await this.closePosition(pos.id, 'CIRCUIT_BREAKER', restBook.bidPrice, {
                overrideQuote: restTick,
              });
            } else {
              closed = await this.closePosition(pos.id, 'CIRCUIT_BREAKER');
            }

            if (closed?.status === 'CLOSED') {
              closedPositions += 1;
              results.push({ positionId: pos.id, outcome: 'CLOSED' });
            } else {
              // closePosition did not act: the position left OPEN meanwhile (closed elsewhere, or CLOSING)
              const row = await this.prisma.position.findUnique({ where: { id: pos.id }, select: { status: true } });
              if (row?.status === 'CLOSED') {
                results.push({ positionId: pos.id, outcome: 'ALREADY_CLOSED' });
              } else {
                skippedPositions.push(pos.id);
                results.push({ positionId: pos.id, outcome: 'SKIPPED', error: `status=${row?.status ?? 'missing'}` });
              }
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (err instanceof IncompleteCloseError && err.slRestored) {
              slRestoredPositions.push(pos.id);
              results.push({ positionId: pos.id, outcome: 'SL_RESTORED', error: msg });
              this.logger.warn(`Kill switch flatten(${pos.id}) incomplete, SL restored: ${msg}`);
            } else {
              failedPositions.push(pos.id);
              results.push({ positionId: pos.id, outcome: 'FAILED', error: msg });
              this.logger.error(`Kill switch flatten(${pos.id}) failed: ${msg}`);
            }
          }
        }
      }
    } finally {
      // isProtectiveOrder skips only SL orders: every other open BTCUSDT order (incl. non-SL SELLs) is cancelled.
      const fields = [{ name: 'ยกเลิกคำสั่งค้าง (ยกเว้น Stop-Loss)', value: `${canceledOrders} รายการ` }];
      if (openOrdersError) {
        fields.push({ name: 'ดึงรายการคำสั่งค้างไม่ได้', value: `ไม่รู้ว่ายกเลิกครบไหม: ${openOrdersError}`.slice(0, 200) });
      }
      if (opts?.flatten) {
        fields.push({ name: 'ขายปิดไม้แล้ว', value: `${closedPositions} ไม้` });
      } else {
        fields.push({
          name: 'Stop-Loss ของไม้ที่ถือ',
          value: this.execution?.isExchangeMode()
            ? 'ไม่ถูกยกเลิก (Kill Switch ข้ามคำสั่ง SL) · ไม่ได้ขาย BTC'
            : 'ระบบจำลองยังเฝ้า SL ให้ · ไม่ได้ปิดไม้',
        });
      }
      if (slRestoredPositions.length > 0) {
        fields.push({ name: 'ยังไม่ปิด (ตรวจต่อ)', value: slRestoredPositions.join(', ') });
      }
      if (failedPositions.length > 0) {
        fields.push({ name: 'ปิดไม่สำเร็จ', value: failedPositions.join(', ') });
      }
      if (skippedPositions.length > 0) {
        fields.push({ name: 'ข้าม (ไม้ไม่ได้อยู่สถานะ OPEN แล้ว)', value: skippedPositions.join(', ') });
      }
      if (cancelErrors.length > 0) {
        fields.push({ name: 'ยกเลิกไม่สำเร็จ', value: cancelErrors.join(' | ').slice(0, 200) });
      }
      // Same condition as the returned ok: any per-position outcome other than CLOSED/ALREADY_CLOSED is incomplete.
      const incomplete =
        cancelErrors.length > 0 ||
        failedPositions.length > 0 ||
        slRestoredPositions.length > 0 ||
        skippedPositions.length > 0 ||
        openOrdersError !== null;
      await this.dispatchAlert(acc, {
        event: 'CIRCUIT_BREAKER',
        title: incomplete
          ? '⚠️ Kill Switch ทำงานไม่ครบ — เปิด Binance ตรวจทันที'
          : '🛑 Kill Switch: หยุดบอทแล้ว',
        description: reason,
        color: 'bad',
        fields,
      }).catch((err) =>
        this.logger.warn(`Kill switch alert failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }

    return {
      ok:
        failedPositions.length === 0 &&
        slRestoredPositions.length === 0 &&
        skippedPositions.length === 0 &&
        cancelErrors.length === 0 &&
        openOrdersError === null,
      mode: this.execution?.getMode() ?? 'PAPER',
      canceledOrders,
      cancelErrorCount: cancelErrors.length,
      openOrdersError,
      closedPositions,
      slRestoredPositions,
      failedPositions,
      skippedPositions,
      results,
      reason,
    };
  }

  /**
   * Monitors real-time BTC Bid/Ask ticks for Stop-Loss / Trailing Exit triggers on open positions & shadow trades.
   */
  @OnEvent(BTC_TICK_EVENT)
  async handleLiveTick(tick: BtcTick): Promise<void> {
    if (!tick.hasBook || this.evaluating) return;
    const tickTs = tick.updatedAt ? Date.parse(tick.updatedAt) : NaN;
    if (!Number.isFinite(tickTs) || Date.now() - tickTs > 15_000) return;

    this.evaluating = true;
    let allEvaluatedOk = true;
    try {
      const activeVenue = this.getActiveVenue();
      const skipExchangeLive = this.gapPending && Boolean(this.execution?.isExchangeMode());
      const openPositions = await this.prisma.position.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN' },
      });
      for (const pos of openPositions) {
        try {
          if (!pos.isSimulated && (this.crossVenueLocked || pos.venue !== activeVenue)) {
            if (!this.alertedCrossVenueIds.has(pos.id)) {
              this.alertedCrossVenueIds.add(pos.id);
              const acc = await this.ensureAccount().catch(() => null);
              await this.tripUnprotectedStopBreaker(
                acc,
                '🚨 ข้ามการประเมินไม้ข้าม Venue (Isolation Lock)',
                `Position ${pos.id} (venue=${pos.venue}) ไม่ตรงกับโหมด ${activeVenue}`,
                `Cross-venue tick blocked for ${pos.id}`,
                pos.venue,
              );
            }
            continue;
          }
          const execPrice = pos.side === 'LONG' ? tick.bestBid : tick.bestAsk;
          const trigger = checkStopTrigger(
            pos.side,
            execPrice,
            pos.stopLoss?.toString() ?? null,
            pos.takeProfit?.toString() ?? null,
          );
          if (skipExchangeLive && !pos.isSimulated && trigger !== 'TAKE_PROFIT') continue;
          if (trigger) {
            await this.closePosition(pos.id, trigger, execPrice);
          }
        } catch (err) {
          allEvaluatedOk = false;
          this.logger.warn(`Position tick eval (${pos.id}) failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const openShadows = await this.prisma.shadowTrade.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: 'OPEN' },
      });
      for (const sh of openShadows) {
        try {
          const execPrice = sh.side === 'LONG' ? tick.bestBid : tick.bestAsk;
          const trigger = checkStopTrigger(
            sh.side,
            execPrice,
            sh.stopLoss.toString(),
            sh.takeProfit?.toString() ?? null,
          );
          if (trigger) {
            // Loaded only when a shadow actually closes (rare), not on every tick. reviews#40 shadow-cost nit
            const shAccount = await this.ensureAccount();
            const entry = new Decimal(sh.entryPrice.toString());
            const exit = new Decimal(execPrice);
            const diff = sh.side === 'LONG' ? exit.minus(entry) : entry.minus(exit);
            const cost = entry.plus(exit).div(2).mul(shadowCostRate(shAccount.costModel));
            const r = diff.minus(cost).div(new Decimal(sh.slDistanceUsd.toString()));
            await this.prisma.shadowTrade.updateMany({
              where: { id: sh.id, status: 'OPEN' },
              data: {
                status: 'CLOSED',
                exitPrice: new Prisma.Decimal(exit.toFixed(2)),
                rMultiple: new Prisma.Decimal(r.toFixed(4)),
                closeReason: sh.trailLocked && trigger === 'STOP_LOSS' ? 'TRAILING_EXIT' : trigger,
                closedAt: new Date(),
              },
            });
          }
        } catch (err) {
          this.logger.warn(`Shadow tick eval (${sh.id}) failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (allEvaluatedOk) {
        this.lastEvaluatedTickAt = new Date(tickTs);
        if (!this.gapPending && Date.now() - this.lastWatermarkFlushMs >= 30_000) {
          this.lastWatermarkFlushMs = Date.now();
          await this.writeWatermark(this.lastEvaluatedTickAt).catch(() => undefined);
        }
      }
    } catch (err) {
      this.logger.warn(`Tick evaluation error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.evaluating = false;
    }
  }

  async testWebhook(dto: TestWebhookDto) {
    const account = await this.ensureAccount();
    const merged: PaperAccount = {
      ...account,
      notifyChannel: dto.notifyChannel ?? account.notifyChannel,
      notifyWebhookUrl: dto.notifyWebhookUrl ?? account.notifyWebhookUrl,
      lineUserId: dto.lineUserId ?? account.lineUserId,
      lineChannelToken: dto.lineChannelToken ?? account.lineChannelToken,
      notifyApiKey: dto.notifyApiKey ?? account.notifyApiKey,
    };
    const res = await this.dispatchAlert(merged, {
      event: 'TEST',
      title: 'ทดสอบการแจ้งเตือน BTC Quant Terminal',
      description: 'เชื่อมต่อระบบแจ้งเตือนบอท BTC Turtle H4 + D1 Macro สำเร็จเรียบร้อย!',
      color: 'gold',
      fields: [
        { name: 'คู่เทรด', value: 'BTCUSDT (4H + D1 EMA50)' },
        { name: `${getVaultCopy(this.getActiveVenue()).labelTh} / พอร์ตบอท`, value: `฿${Number(account.vaultBalanceThb).toFixed(2)} / ฿${Number(account.botBalanceThb).toFixed(2)}` },
      ],
    });
    if (!res.ok) throw new BadRequestException(res.error || 'ส่งแจ้งเตือนไม่สำเร็จ');
    return { ok: true, channel: merged.notifyChannel };
  }

  /**
   * LINE daily summary. `botCtx` comes from BotService (bot state + D1 regime); without it the card
   * falls back to the account flags only, so a tripped CB / paused bot is still visible.
   */
  async sendDailySummary(force = false, botCtx?: DailySummaryBotContext) {
    const account = await this.ensureAccount();
    if (!force && !account.notifyDailySummary) return { ok: false, skipped: true };
    const state = await this.getAccountState();
    const a = state.account;
    const liveOpen = state.openPositions.filter((p) => !p.isSimulated);
    const liveOpenPnlThb = liveOpen.reduce((s, p) => s.plus(p.unrealizedPnlThb), new Decimal(0));
    const closedLiveTrades = await this.countForwardTestTrades();

    const fallbackState: BotUiState = account.circuitBreakerTripped
      ? 'CIRCUIT_BREAKER'
      : !account.botEnabled || !account.turtleEnabled
        ? 'PAUSED'
        : 'WATCHING';
    // With botCtx the CB reason is already in plainStatusTh (line 2): do not repeat it in the headline.
    const headline = botStateHeadlineTh(botCtx?.state ?? fallbackState, botCtx ? null : account.circuitBreakerReason);
    const description = botCtx ? `${headline}\n${botCtx.plainStatusTh}` : headline;

    const isExchange = Boolean(this.execution?.isExchangeMode());
    const rec = isExchange && typeof this.execution?.getStatus === 'function'
      ? this.execution.getStatus().lastReconciliation
      : null;
    const recText = !isExchange
      ? 'ไม่ต้องตรวจ (โหมด Paper)'
      : !rec
        ? '⚠️ ยังไม่ได้ตรวจรอบนี้'
        : rec.ok
          ? `✅ BTC ตรงกัน (${new Date(rec.checkedAt).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' })} น.)`
          : `⚠️ ไม่ตรง: ${rec.reasonTh ?? `ต่าง ${rec.driftBtc} BTC`}`;

    const bkkDate = new Date().toLocaleDateString('th-TH', { day: 'numeric', month: 'short', timeZone: 'Asia/Bangkok' });
    const fields = [
      { name: 'เงินรวม', value: `฿${fmtMoney(a.totalEquityThb)} (${a.vaultCopy.labelTh} ฿${fmtMoney(a.vaultBalanceThb)} · บอท ฿${fmtMoney(a.botEquityThb)})` },
      {
        name: 'ไม้ที่ถือ',
        value: liveOpen.length === 0
          ? 'ไม่มี'
          : `${liveOpen.length} ไม้ · ยังไม่ปิด ${liveOpenPnlThb.gte(0) ? '+' : ''}฿${fmtMoney(liveOpenPnlThb.toFixed(2))}`,
      },
      { name: 'Drawdown', value: `${a.currentDrawdownPct}% (เพดาน ${a.maxDrawdownPct}%)` },
      { name: 'ตรวจยอด Binance', value: recText },
      { name: 'ไม้ปิดสะสม (โหมดนี้)', value: `${closedLiveTrades} / 50 ไม้` },
    ];
    if (botCtx) fields.splice(1, 0, { name: 'เทรนด์ใหญ่ (D1)', value: botCtx.d1RegimeLineTh });

    const res = await this.dispatchAlert(account, {
      event: 'DAILY_SUMMARY',
      title: `${botCtx?.stale ? '⚠️ ข้อมูลตลาดค้าง · ' : ''}สรุปบอท BTC · ${bkkDate}`,
      description,
      color: botCtx?.stale || (botCtx?.state ?? fallbackState) === 'CIRCUIT_BREAKER' ? 'bad' : 'blue',
      fields: [...fields, ...(botCtx?.fields ?? [])],
    });
    return { ok: res.ok, error: res.error };
  }

  async dispatchAlert(
    account: PaperAccount | null,
    rawAlert: WebhookAlertPayload,
  ): Promise<{ ok: boolean; error?: string }> {
    // Single choke point: every LINE / webhook card carries the venue of the money it talks about.
    const venue = getVenueLabelFor(rawAlert.venue ?? this.getActiveVenue());
    const alert: WebhookAlertPayload = {
      ...rawAlert,
      title: stampVenueTitle(rawAlert.title, venue),
      venueLabelTh: venue.labelTh,
    };
    const channel =
      account?.notifyChannel ??
      (process.env.LINE_BRIDGE_URL
        ? 'LINE_BRIDGE'
        : process.env.LINE_CHANNEL_ACCESS_TOKEN && process.env.LINE_USER_ID
          ? 'LINE_DIRECT'
          : null);
    if (!channel) {
      return { ok: false, error: 'ไม่สามารถส่งแจ้งเตือนได้ (account=null และไม่มี env channel)' };
    }

    const attemptOnce = async (): Promise<{ ok: boolean; error?: string; retryable?: boolean }> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      try {
        if (channel === 'LINE_BRIDGE') {
          const url = resolveLineBridgeUrl();
          const key = resolveNotifyApiKey(account?.notifyApiKey ?? null);
          const toUserId = account?.lineUserId || process.env.LINE_USER_ID || '';
          const res = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(key ? { 'X-Notify-Key': key } : {}),
            },
            body: JSON.stringify(buildLineBridgeBody(toUserId, alert)),
            signal: controller.signal,
          });
          if (!res.ok) return { ok: false, error: `LINE Bridge HTTP ${res.status}`, retryable: res.status >= 500 };
          return { ok: true };
        }

        if (channel === 'LINE_DIRECT') {
          const token = account?.lineChannelToken || process.env.LINE_CHANNEL_ACCESS_TOKEN || '';
          const toUserId = account?.lineUserId || process.env.LINE_USER_ID || '';
          if (!token || !toUserId) return { ok: false, error: 'กรุณาใส่ LINE Channel Access Token และ User ID' };
          const res = await fetch(LINE_PUSH_API_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(buildLineFlexPushBody(toUserId, alert)),
            signal: controller.signal,
          });
          if (!res.ok) return { ok: false, error: `LINE Push API HTTP ${res.status}`, retryable: res.status >= 500 };
          return { ok: true };
        }

        if (!account?.notifyWebhookUrl) return { ok: false, error: 'ยังไม่ได้ตั้งค่า Webhook URL' };
        const res = await fetch(account.notifyWebhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildWebhookBody(account.notifyWebhookUrl, alert)),
          signal: controller.signal,
        });
        if (!res.ok) return { ok: false, error: `Webhook HTTP ${res.status}`, retryable: res.status >= 500 };
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Network error', retryable: true };
      } finally {
        clearTimeout(timer);
      }
    };

    const first = await attemptOnce();
    if (first.ok) return { ok: true };

    if (first.retryable) {
      await new Promise((r) => setTimeout(r, 1_500));
      const second = await attemptOnce();
      if (second.ok) return { ok: true };
      this.logger.warn(`dispatchAlert(${alert.event}) failed after retry: ${second.error}`);
      return { ok: false, error: second.error };
    }

    this.logger.warn(`dispatchAlert(${alert.event}) failed: ${first.error}`);
    return { ok: false, error: first.error };
  }

  private async isPositionStillOpen(positionId: string): Promise<boolean> {
    const fresh = await this.prisma.position.findUnique({
      where: { id: positionId },
      select: { status: true },
    });
    return fresh?.status === 'OPEN';
  }

  private async getPositionStopOrderClientIds(pos: {
    id: string;
    stopLoss?: Prisma.Decimal | Decimal | null;
    stopEvents?: Array<{ stopClientOrderId?: string | null }>;
  }): Promise<string[]> {
    const ids: string[] = [];
    const eoRows = await this.prisma.exchangeOrder.findMany({
      where: {
        positionId: pos.id,
        role: { in: ['INITIAL_SL', 'TRAILING_SL', 'RESTORE_SL'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    for (const r of eoRows) {
      // A REJECTED order never reached the book: querying it costs weight on every pass (reviews#50, round 2)
      if (r.status === 'REJECTED') continue;
      if (r.clientOrderId && !ids.includes(r.clientOrderId)) {
        ids.push(r.clientOrderId);
      }
    }

    const ascRows = await this.prisma.positionStopEvent.findMany({
      where: { positionId: pos.id },
      orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }],
      select: { stopClientOrderId: true },
    });
    if (ascRows.length > 0) {
      let lastBookedIdx = -1;
      let lastRslIdx = -1;
      for (let i = 0; i < ascRows.length; i++) {
        const cid = ascRows[i].stopClientOrderId;
        if (cid?.startsWith('booked_')) lastBookedIdx = i;
        if (cid?.startsWith('rsl_')) lastRslIdx = i;
      }
      const cutIdx = Math.max(lastBookedIdx >= 0 ? lastBookedIdx + 1 : 0, lastRslIdx >= 0 ? lastRslIdx : 0);
      const activeSlice = ascRows.slice(cutIdx);
      for (let i = activeSlice.length - 1; i >= 0; i--) {
        const cid = activeSlice[i].stopClientOrderId;
        if (cid && !cid.startsWith('booked_') && !ids.includes(cid)) ids.push(cid);
      }
      if (lastBookedIdx >= 0 || lastRslIdx >= 0 || ids.length > 0) return ids;
    }

    if (pos.stopEvents?.length) {
      let lastBookedIdx = -1;
      let lastRslIdx = -1;
      for (let i = 0; i < pos.stopEvents.length; i++) {
        const cid = pos.stopEvents[i]?.stopClientOrderId;
        if (cid?.startsWith('booked_')) lastBookedIdx = i;
        if (cid?.startsWith('rsl_')) lastRslIdx = i;
      }
      const cutIdx = Math.max(lastBookedIdx >= 0 ? lastBookedIdx + 1 : 0, lastRslIdx >= 0 ? lastRslIdx : 0);
      const activeSlice = pos.stopEvents.slice(cutIdx);
      for (let i = activeSlice.length - 1; i >= 0; i--) {
        const cid = activeSlice[i]?.stopClientOrderId;
        if (cid && !cid.startsWith('booked_') && !ids.includes(cid)) ids.push(cid);
      }
      if (lastBookedIdx >= 0 || lastRslIdx >= 0 || ids.length > 0) return ids;
    }

    if (ids.length > 0) return ids;

    if (pos.stopLoss !== undefined && pos.stopLoss !== null) {
      const slRounded = new Decimal(pos.stopLoss.toString()).toFixed(0);
      ids.push(buildDeterministicClientOrderId('tsl', `${pos.id.slice(-10)}_${slRounded}`, 'SELL'));
    }
    const initialId = buildDeterministicClientOrderId('sl', pos.id, 'SELL');
    if (!ids.includes(initialId)) {
      ids.push(initialId);
    }
    return ids;
  }

  private async loadPositionStopEventsAsc(pos: {
    id: string;
    stopLoss?: Prisma.Decimal | Decimal | null;
    openedAt: Date;
    stopEvents?: Array<{ stopLoss: Prisma.Decimal | Decimal; effectiveFrom: Date }>;
  }): Promise<Array<{ stopLoss: Prisma.Decimal | Decimal; effectiveFrom: Date }>> {
    if (pos.stopEvents && pos.stopEvents.length > 0) {
      return pos.stopEvents;
    }
    const rows = await this.prisma.positionStopEvent.findMany({
      where: { positionId: pos.id },
      orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }],
    });
    if (rows.length > 0) return rows;

    this.logger.error(`Position ${pos.id} has no position_stop_events — skipping kline stop replay`);
    return [];
  }

  private resolveStopAtBarOpen(
    stopEventsAsc: Array<{ stopLoss: Prisma.Decimal | Decimal; effectiveFrom: Date }>,
    barOpenMs: number,
  ): { stopLoss: Prisma.Decimal | Decimal; effectiveFrom: Date } | null {
    if (stopEventsAsc.length === 0) return null;
    if (barOpenMs < stopEventsAsc[0].effectiveFrom.getTime()) return null;
    let active = stopEventsAsc[0];
    for (const ev of stopEventsAsc) {
      if (ev.effectiveFrom.getTime() <= barOpenMs) {
        active = ev;
      } else {
        break;
      }
    }
    return active;
  }

  private async readWatermark(): Promise<Date | null> {
    const row = await this.prisma.runtimeState.findUnique({
      where: { key: 'last_processed_tick_at' },
    });
    return row?.at ?? null;
  }

  private async writeWatermark(at: Date): Promise<void> {
    const cur = await this.prisma.runtimeState.findUnique({
      where: { key: 'last_processed_tick_at' },
    });
    if (cur?.at && cur.at.getTime() >= at.getTime()) {
      return;
    }
    await this.prisma.runtimeState.upsert({
      where: { key: 'last_processed_tick_at' },
      create: { key: 'last_processed_tick_at', at },
      update: { at },
    });
  }

  private scheduleDetached(fn: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    return this.serializedCtx.exit(() => setTimeout(fn, delayMs));
  }

  private scheduleReconcileRetry(): void {
    if (this.reconcileRetryTimer) return;
    const delayMs = Math.min(
      60_000,
      this.retryBaseDelayMs * Math.pow(2, Math.min(this.reconcileRetryAttempt, 4)),
    );
    this.reconcileRetryAttempt += 1;
    this.reconcileRetryTimer = this.scheduleDetached(() => {
      this.reconcileRetryTimer = null;
      void this.runRecoveryCycle().catch((err) =>
        this.logger.warn(`Scheduled recovery retry failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }, delayMs);
    this.reconcileRetryTimer.unref?.();
  }

  /**
   * Mark-to-market drawdown check (reviews#63), run by the bot loop every minute. Bot equity = free cash +
   * locked margin + unrealized P&L of open live positions (entry-FX basis, like the close), against
   * the realized peak. A breach trips the circuit breaker with kind DRAWDOWN (re-labelling a trip of
   * another kind). The peak itself stays realized-only (moved at closes), so an open profit that
   * gives back never counts as drawdown below the last realized high. Skipped on a stale quote.
   */
  async evaluateMarkToMarketDrawdown(): Promise<{ checked: boolean; tripped: boolean; ddPct?: string }> {
    const latest = this.market.getLatest();
    if (!this.isFreshQuote(latest)) return { checked: false, tripped: false };
    const fx = new Decimal(latest.usdThb ?? this.market.getUsdThb());
    const price = latest.price;

    const res = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM paper_accounts WHERE id = ${PERSONAL_ACCOUNT_ID} FOR UPDATE`;
      const acc = await tx.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });
      const open = await tx.position.findMany({
        where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false },
        select: { side: true, entryPrice: true, quantity: true, marginUsedThb: true, fxRateAtEntry: true },
      });
      if (open.length === 0) return { checked: true, tripped: false, acc: null, reason: null };
      let equity = new Decimal(acc.botBalanceThb.toString());
      for (const p of open) {
        const pnlUsd = computePositionPnl(p.side, p.entryPrice.toString(), price, p.quantity.toString());
        equity = equity.plus(p.marginUsedThb.toString()).plus(pnlUsd.mul(bookingFxForPosition(p, fx)));
      }
      const peak = new Decimal(acc.botPeakEquityThb.toString());
      const maxDd = new Decimal(acc.maxDrawdownPct.toString());
      const ddPct = peak.gt(0) ? Decimal.max(0, peak.minus(equity).div(peak).mul(100)) : new Decimal(0);
      if (!ddPct.gte(maxDd)) {
        return { checked: true, tripped: false, ddPct: ddPct.toFixed(2), acc: null, reason: null };
      }
      const reason = `${DRAWDOWN_REASON_PREFIX} ${ddPct.toFixed(2)}% รวมกำไร/ขาดทุนที่ยังไม่ปิด (เกินเพดาน ${maxDd.toFixed(1)}%)`;
      // Already a DRAWDOWN trip, or the drawdown note is already on another cause's trip: nothing to write.
      const update = drawdownTripUpdate(acc, reason);
      if (!update) {
        return { checked: true, tripped: false, ddPct: ddPct.toFixed(2), acc: null, reason: null };
      }
      const updated = await tx.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: { botEnabled: false, circuitBreakerTripped: true, ...update },
      });
      // tripped = this check tripped the breaker; false when it only noted the drawdown on an existing trip.
      return { checked: true, tripped: !acc.circuitBreakerTripped, ddPct: ddPct.toFixed(2), acc: updated, reason };
    }, MONEY_TX_OPTIONS);

    if (res.acc && res.reason) {
      this.logger.error(
        res.tripped
          ? `Mark-to-market drawdown breach — circuit breaker tripped: ${res.reason}`
          : `Mark-to-market drawdown breach while already tripped (${res.acc.circuitBreakerKind ?? 'unknown kind'}): ${res.reason}`,
      );
      await this.dispatchAlert(res.acc, {
        event: 'CIRCUIT_BREAKER',
        title: '🚨 Drawdown (รวมไม้ที่ยังเปิด) ถึงเพดาน — หยุดเปิดไม้ใหม่',
        description: res.tripped
          ? `${res.reason} · ไม้ที่เปิดอยู่ยังมี SL ตามเดิม ระบบไม่ได้ปิดไม้ให้อัตโนมัติ`
          : `${res.reason} · Circuit Breaker ล็อกอยู่แล้ว (${res.acc.circuitBreakerKind ? CIRCUIT_BREAKER_KIND_TH[res.acc.circuitBreakerKind] : 'ไม่ระบุประเภท'}) — สาเหตุเดิมยังอยู่ ตรวจสาเหตุนั้นก่อนปลดล็อก`,
        color: 'bad',
      }).catch(() => undefined);
    }
    return { checked: res.checked, tripped: res.tripped, ...(res.ddPct ? { ddPct: res.ddPct } : {}) };
  }

  private async tripUnprotectedStopBreaker(
    acc: PaperAccount | null,
    title: string,
    description: string,
    reason: string,
    /** Venue(s) of the positions the alert is about; defaults to the active mode in dispatchAlert. */
    venue?: string | readonly string[],
    kind: CircuitBreakerKind = 'OPERATIONAL',
  ): Promise<void> {
    try {
      const updatedAcc = await this.prisma.paperAccount.update({
        where: { id: PERSONAL_ACCOUNT_ID },
        data: {
          botEnabled: false,
          circuitBreakerTripped: true,
          circuitBreakerReason: reason,
          circuitBreakerKind: kind,
        },
      });
      void this.dispatchAlert(updatedAcc ?? acc, {
        event: 'CIRCUIT_BREAKER',
        venue,
        title,
        description,
        color: 'bad',
      });
    } catch {
      void this.dispatchAlert(acc, {
        event: 'CIRCUIT_BREAKER',
        venue,
        title,
        description,
        color: 'bad',
      });
    }
  }

  private mapExchangeOrderStatus(status?: string): ExchangeOrderStatus {
    const s = (status || '').toUpperCase();
    if (s === 'NEW') return 'NEW';
    if (s === 'PARTIALLY_FILLED') return 'PARTIALLY_FILLED';
    if (s === 'FILLED') return 'FILLED';
    if (s === 'CANCELED') return 'CANCELED';
    if (s === 'EXPIRED') return 'EXPIRED';
    if (s === 'REJECTED') return 'REJECTED';
    if (s === 'PENDING') return 'PENDING';
    return 'UNKNOWN';
  }

  private async createOrderIntent(params: {
    positionId: string | null;
    venue: ExecutionVenue;
    role: ExchangeOrderRole;
    side: 'BUY' | 'SELL';
    prefix: string;
    origQty: string;
    requestedLimit?: string | null;
    refPriceAtSend?: string | null;
    quoteAgeMs?: number | null;
    clientOrderId?: string;
  }) {
    const clientOrderId = params.clientOrderId ?? buildUniqueIntentClientOrderId(params.prefix, params.side);
    return this.prisma.exchangeOrder.create({
      data: {
        positionId: params.positionId,
        venue: params.venue,
        symbol: PRIMARY_SYMBOL,
        role: params.role,
        side: params.side,
        clientOrderId,
        status: 'PENDING',
        origQty: new Prisma.Decimal(params.origQty),
        ...(params.requestedLimit ? { requestedLimit: new Prisma.Decimal(params.requestedLimit) } : {}),
        ...(params.refPriceAtSend ? { refPriceAtSend: new Prisma.Decimal(params.refPriceAtSend) } : {}),
        ...(params.quoteAgeMs !== null && params.quoteAgeMs !== undefined ? { quoteAgeMs: Math.round(params.quoteAgeMs) } : {}),
      },
    });
  }

  private async syncOrderIntentFromExecResult(intentId: string, res: SpotOrderExecutionResult): Promise<void> {
    await this.prisma.exchangeOrder.update({
      where: { id: intentId },
      data: {
        exchangeOrderId: res.exchangeOrderId,
        status: this.mapExchangeOrderStatus(res.status),
        executedQty: new Prisma.Decimal(res.executedQtyBtc || '0'),
        cumQuote: new Prisma.Decimal(
          res.cumQuoteUsd ??
            new Decimal(res.executedQtyBtc || '0').mul(res.avgFillPriceUsd || '0').toFixed(8),
        ),
        commission: new Prisma.Decimal(res.commission ?? res.commissionUsd ?? '0'),
        ...(res.commissionAsset ? { commissionAsset: res.commissionAsset } : {}),
        latencyMs: res.latencyMs,
        ...(res.rejectReason ? { rejectReason: res.rejectReason.slice(0, 240) } : {}),
      },
    });
  }

  private async syncOrderIntentFromRaw(
    intentId: string,
    raw: BinanceSpotOrderRaw,
    side: 'BUY' | 'SELL',
    mode: ExecutionVenue,
  ): Promise<SpotOrderExecutionResult> {
    const parsed = parseBinanceSpotOrderResponse(raw, raw.price || '0', side, 0, mode);
    const mappedStatus = this.mapExchangeOrderStatus(raw.status);
    await this.prisma.exchangeOrder.update({
      where: { id: intentId },
      data: {
        exchangeOrderId: raw.orderId !== undefined ? String(raw.orderId) : null,
        status: mappedStatus,
        executedQty: new Prisma.Decimal(raw.executedQty || parsed.executedQtyBtc || '0'),
        cumQuote: new Prisma.Decimal(raw.cummulativeQuoteQty || parsed.cumQuoteUsd || '0'),
        commission: new Prisma.Decimal(parsed.commission ?? parsed.commissionUsd ?? '0'),
        ...(parsed.commissionAsset ? { commissionAsset: parsed.commissionAsset } : {}),
      },
    });
    return parsed;
  }

  /**
   * reviews#52: GET /api/v3/order carries no `fills`, so a BUY learned through a query has no commission and
   * would be booked gross (more BTC than the account holds, oversizing its SL). Fetch the order's
   * trades (GET /api/v3/myTrades) for the real commission; when they are unavailable or do not add
   * up to executedQty yet, report `feeEstimated` so the caller books applyEstimatedBuyFee().
   */
  private async resolveQueriedBuyFills(
    symbol: string,
    raw: BinanceSpotOrderRaw,
    side: 'BUY' | 'SELL',
  ): Promise<{ raw: BinanceSpotOrderRaw; feeEstimated: boolean }> {
    const executed = new Decimal(raw.executedQty || '0');
    if (side !== 'BUY' || executed.lte(0) || (Array.isArray(raw.fills) && raw.fills.length > 0)) {
      return { raw, feeEstimated: false };
    }
    try {
      const trades = (await this.execution!.getMyTrades(symbol, raw.orderId)).filter(
        (t) => String(t.orderId) === String(raw.orderId),
      );
      const tradedQty = trades.reduce((sum, t) => sum.plus(t.qty), new Decimal(0));
      if (trades.length > 0 && tradedQty.eq(executed)) {
        return { raw: { ...raw, fills: fillsFromMyTrades(trades) }, feeEstimated: false };
      }
      this.logger.warn(
        `myTrades for ${raw.clientOrderId} cover ${tradedQty.toFixed(8)}/${executed.toFixed(8)} BTC — booking estimated fee`,
      );
    } catch (err) {
      this.logger.warn(
        `myTrades for ${raw.clientOrderId} failed — booking estimated fee: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { raw, feeEstimated: true };
  }

  private async pollUnknownOrder(
    symbol: string,
    clientOrderId: string,
    intentId: string,
    signalPriceUsd: string,
    side: 'BUY' | 'SELL',
    mode: ExecutionVenue,
  ): Promise<
    | { outcome: 'found'; raw: BinanceSpotOrderRaw; execRes: SpotOrderExecutionResult }
    | { outcome: 'not_found' }
    | { outcome: 'still_unknown'; lastError: unknown }
  > {
    let lastPollQueryErr: unknown = null;
    let stillNewOnLast = false;

    for (let attempt = 0; attempt < this.unknownOrderPollDelaysMs.length; attempt++) {
      await new Promise((r) => setTimeout(r, this.unknownOrderPollDelaysMs[attempt]));
      try {
        const lookup = await this.execution!.queryOrderByClientId(symbol, clientOrderId);
        lastPollQueryErr = null;
        if (lookup.kind === 'found') {
          if (lookup.order.status === 'NEW') {
            stillNewOnLast = attempt === this.unknownOrderPollDelaysMs.length - 1;
            continue;
          }
          const { raw: order, feeEstimated } = await this.resolveQueriedBuyFills(symbol, lookup.order, side);
          let execRes = parseBinanceSpotOrderResponse(order, signalPriceUsd, side, 0, mode);
          if (feeEstimated) execRes = applyEstimatedBuyFee(execRes);
          await this.syncOrderIntentFromRaw(intentId, order, side, mode);
          return { outcome: 'found', raw: order, execRes };
        }
        stillNewOnLast = false;
      } catch (qErr) {
        lastPollQueryErr = qErr;
      }
    }

    if (!lastPollQueryErr && !stillNewOnLast) {
      if (side === 'BUY') {
        // A lagging query can miss a real fill (reviews#90): the row stays UNKNOWN, which blocks entries, until the sweep
        // finds the order or the settle window passes
        this.scheduleReconcileRetry();
        return { outcome: 'not_found' };
      }
      await this.prisma.exchangeOrder.update({
        where: { id: intentId },
        data: { status: 'EXPIRED', rejectReason: 'not_found_after_unknown_poll' },
      });
      return { outcome: 'not_found' };
    }

    return { outcome: 'still_unknown', lastError: lastPollQueryErr };
  }

  private async placeTrackedStopLossOrder(params: {
    positionId: string | null;
    venue: ExecutionVenue;
    role: 'INITIAL_SL' | 'TRAILING_SL' | 'RESTORE_SL' | 'ORPHAN_SL';
    prefix: string;
    symbol: string;
    quantityBtc: string;
    stopPriceUsd: string;
    maxAttempts?: number;
    limitBufferBps?: number;
    /** Fixed id for a stop that must exist at most once; needs maxAttempts 1. The narrow-buffer retry uses fallbackClientOrderId. */
    clientOrderId?: string;
    fallbackClientOrderId?: string;
  }): Promise<StopLossOrderResult & { intentId: string }> {
    const maxAttempts = params.maxAttempts ?? 2;
    let lastErr: unknown;
    const requestedLimit = computeStopLossLimitPrice(params.stopPriceUsd, params.limitBufferBps);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const intent = await this.createOrderIntent({
        positionId: params.positionId,
        venue: params.venue,
        role: params.role,
        side: 'SELL',
        prefix: params.prefix,
        origQty: params.quantityBtc,
        requestedLimit,
        refPriceAtSend: params.stopPriceUsd,
        clientOrderId: params.clientOrderId,
      });

      try {
        const res = await this.execution!.placeSpotStopLossOrder({
          symbol: params.symbol,
          quantityBtc: params.quantityBtc,
          stopPriceUsd: params.stopPriceUsd,
          clientOrderId: intent.clientOrderId,
          limitBufferBps: params.limitBufferBps,
        });
        await this.prisma.exchangeOrder.update({
          where: { id: intent.id },
          data: {
            exchangeOrderId: res.exchangeOrderId,
            status: this.mapExchangeOrderStatus(res.status || 'NEW'),
          },
        });
        return { ...res, intentId: intent.id };
      } catch (err) {
        lastErr = err;
        if (err instanceof ExchangeOrderRejectedError) {
          await this.prisma.exchangeOrder.update({
            where: { id: intent.id },
            data: { status: 'REJECTED', rejectReason: err.message.slice(0, 240) },
          });
          if (params.limitBufferBps === undefined && isPercentPriceFilterRejection(err)) {
            // Wide limit buffer fell outside PERCENT_PRICE_BY_SIDE: retry once (new intent) with the narrow buffer
            this.logger.warn(
              `SL ${intent.clientOrderId} rejected by PERCENT_PRICE filter at limit ${requestedLimit}; retrying with ${SL_LIMIT_BUFFER_FALLBACK_BPS} bps buffer`,
            );
            const acc = await this.ensureAccount().catch(() => null);
            void this.dispatchAlert(acc, {
              event: 'CIRCUIT_BREAKER',
              title: 'SL limit buffer ถูก Binance ปฏิเสธ (PERCENT_PRICE)',
              description: `วาง SL ใหม่ด้วย buffer ${SL_LIMIT_BUFFER_FALLBACK_BPS / 100}% แทน — ช่องว่างราคากว้างอาจทำให้ SL ไม่ fill`,
              color: 'gold',
              fields: [
                { name: 'Stop', value: `$${params.stopPriceUsd}` },
                { name: 'Limit ที่ถูกปฏิเสธ', value: `$${requestedLimit}` },
              ],
            }).catch((alertErr) => this.logger.warn(`PERCENT_PRICE alert failed: ${String(alertErr)}`));
            return this.placeTrackedStopLossOrder({
              ...params,
              limitBufferBps: SL_LIMIT_BUFFER_FALLBACK_BPS,
              clientOrderId: params.fallbackClientOrderId,
            });
          }
          throw err;
        }
        await this.prisma.exchangeOrder.update({
          where: { id: intent.id },
          data: { status: 'UNKNOWN', rejectReason: err instanceof Error ? err.message.slice(0, 240) : 'UNKNOWN' },
        });
        const polled = await this.pollUnknownStopOrder(params.symbol, intent.clientOrderId);
        if (polled.outcome === 'found') {
          await this.syncOrderIntentFromRaw(intent.id, polled.order, 'SELL', params.venue);
          if (
            polled.order.status === 'NEW' ||
            polled.order.status === 'PARTIALLY_FILLED' ||
            polled.order.status === 'FILLED'
          ) {
            return {
              mode: this.execution!.getMode(),
              exchangeOrderId: String(polled.order.orderId),
              clientOrderId: polled.order.clientOrderId,
              stopPriceUsd: params.stopPriceUsd,
              limitPriceUsd: requestedLimit,
              status: polled.order.status,
              intentId: intent.id,
            };
          }
          throw lastErr;
        }
        if (polled.outcome === 'still_unknown') {
          // Last spaced query failed: leave the intent UNKNOWN and do NOT blind-retry
          this.logger.warn(
            `SL intent ${intent.clientOrderId} still UNKNOWN after spaced polls: ${polled.lastError instanceof Error ? polled.lastError.message : String(polled.lastError)}`,
          );
          throw lastErr;
        }
        await this.prisma.exchangeOrder.update({
          where: { id: intent.id },
          data: { status: 'EXPIRED', rejectReason: 'not_found_after_sl_unknown_poll' },
        });
        if (attempt < maxAttempts) continue;
        throw lastErr;
      }
    }
    throw lastErr;
  }

  /**
   * Spaced re-query (slPlacementPollDelaysMs) of a STOP_LOSS_LIMIT whose POST outcome is unknown.
   * Unlike pollUnknownOrder (IOC), a resting NEW stop is the success state, so the first `found` is returned.
   * `not_found` is reported only when every query succeeded and none found the order.
   */
  private async pollUnknownStopOrder(
    symbol: string,
    clientOrderId: string,
  ): Promise<
    | { outcome: 'found'; order: BinanceSpotOrderRaw }
    | { outcome: 'not_found' }
    | { outcome: 'still_unknown'; lastError: unknown }
  > {
    let lastQueryErr: unknown = null;
    for (const delayMs of this.slPlacementPollDelaysMs) {
      await new Promise((r) => setTimeout(r, delayMs));
      try {
        const lookup: QueryOrderResult = await this.execution!.queryOrderByClientId(symbol, clientOrderId);
        lastQueryErr = null;
        if (lookup.kind === 'found') return { outcome: 'found', order: lookup.order };
      } catch (qErr) {
        lastQueryErr = qErr;
      }
    }
    return lastQueryErr ? { outcome: 'still_unknown', lastError: lastQueryErr } : { outcome: 'not_found' };
  }

  /**
   * One stop per filled BUY (reviews#90). The id comes from the entry id, so the booking path and the sweep (also after
   * a restart, also with no DB row) ask Binance for the same order, and Binance refuses a second open one with that id.
   */
  private async placeEmergencyOrphanSl(
    quantityBtc: string,
    stopPriceUsd: string,
    refPriceUsd: string,
    venue: ExecutionVenue,
    entryClientOrderId: string,
  ): Promise<void> {
    if (!this.execution) return;
    if (!checkSpotStopLossMinNotional(quantityBtc, stopPriceUsd).ok) return;
    const tag = entryClientOrderId.replace(/^eb_/, '').replace(/_B$/, '');
    let clientOrderId = buildDeterministicClientOrderId('osl', tag, 'SELL');
    let fallbackClientOrderId = buildDeterministicClientOrderId('osl', `${tag}n`, 'SELL');
    let used = false;
    for (const cid of [clientOrderId, fallbackClientOrderId]) {
      try {
        const lookup = await this.execution.queryOrderByClientId(PRIMARY_SYMBOL, cid);
        if (lookup.kind !== 'found') continue;
        if (['NEW', 'PARTIALLY_FILLED', 'FILLED'].includes(lookup.order.status)) {
          this.logger.warn(`ORPHAN_SL ${cid} for ${entryClientOrderId} is already on Binance (${lookup.order.status})`);
          return;
        }
        used = true;
      } catch (qErr) {
        // Place it anyway: unprotected BTC is worse, and Binance refuses a duplicate open id
        this.logger.warn(`ORPHAN_SL lookup ${cid} failed: ${qErr instanceof Error ? qErr.message : String(qErr)}`);
      }
    }
    if (used) {
      // The earlier stop is off the book (canceled/expired): its id is spent in the DB, so take new ones
      clientOrderId = buildUniqueIntentClientOrderId('osl', 'SELL');
      fallbackClientOrderId = buildUniqueIntentClientOrderId('osl', 'SELL');
    }
    try {
      await this.placeTrackedStopLossOrder({
        positionId: null,
        venue,
        role: 'ORPHAN_SL',
        prefix: 'osl',
        symbol: PRIMARY_SYMBOL,
        quantityBtc,
        stopPriceUsd,
        maxAttempts: 1,
        clientOrderId,
        fallbackClientOrderId,
      });
    } catch (trackedErr) {
      // If DB write failed (e.g. Postgres down), fall back to direct exchange SL so orphan BTC is protected
      try {
        await this.execution.placeSpotStopLossOrder({
          symbol: PRIMARY_SYMBOL,
          quantityBtc,
          stopPriceUsd,
          clientOrderId,
        });
      } catch (directErr) {
        this.logger.error(
          `Failed to place ORPHAN_SL (${quantityBtc} BTC @ $${stopPriceUsd}, ref $${refPriceUsd}): ${directErr instanceof Error ? directErr.message : String(directErr)} (tracked: ${trackedErr instanceof Error ? trackedErr.message : String(trackedErr)})`,
        );
      }
    }
  }

  /**
   * Re-queries an SL after its cancel was sent until Binance reports a final state: the first answer can still be
   * the old NEW, or the query can fail once (reviews#87). Anything but a final state means the SL may still fill.
   */
  private async confirmStopOrderFinal(
    symbol: string,
    clientOrderId: string,
    deadlineMs: number,
  ): Promise<{ order: BinanceSpotOrderRaw } | { order: null; lastStatus: string; lastError: unknown }> {
    let lastStatus = 'not_found';
    let lastError: unknown = null;
    for (const [i, delayMs] of this.slCancelConfirmDelaysMs.entries()) {
      // Every order gets at least one check, also when earlier orders used up the budget
      if (i > 0 && Date.now() + delayMs > deadlineMs) break;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      try {
        const lookup = await this.execution!.queryOrderByClientId(symbol, clientOrderId);
        lastError = null;
        if (lookup.kind === 'found' && FINAL_BINANCE_ORDER_STATUSES.has(lookup.order.status)) {
          return { order: lookup.order };
        }
        lastStatus = lookup.kind === 'found' ? lookup.order.status : 'not_found';
      } catch (err) {
        lastError = err;
      }
    }
    return { order: null, lastStatus, lastError };
  }

  /**
   * Cancels every open SL of the position and reports what filled. Each canceled SL is either confirmed final or
   * listed in stillOpenClientIds; throws when its state stays unknown. Callers must not sell in the last two cases.
   */
  private async syncAndCancelPositionStopOrders(
    pos: {
      id: string;
      symbol: string;
      quantity: Prisma.Decimal | Decimal;
      stopLoss?: Prisma.Decimal | Decimal | null;
      stopEvents?: Array<{ stopClientOrderId?: string | null }>;
    },
    progress?: { cancelSent: boolean; canceledClientIds: string[] },
  ): Promise<{
    totalUnbookedQty: Decimal;
    totalUnbookedQuote: Decimal;
    remainingQty: Decimal;
    canceledAny: boolean;
    stillOpenClientIds: string[];
    markBookedOrders: Array<{ clientOrderId: string; executedQty: string; role?: ExchangeOrderRole; status?: ExchangeOrderStatus }>;
    latestFillAt?: Date;
  }> {
    const slClientIds = await this.getPositionStopOrderClientIds(pos);
    const existingRows = await this.prisma.exchangeOrder.findMany({
      where: { positionId: pos.id },
    });
    const bookedByCid = new Map<string, Decimal>();
    for (const r of existingRows) {
      bookedByCid.set(r.clientOrderId, new Decimal(r.bookedQty?.toString() ?? '0'));
    }

    const origQty = new Decimal(pos.quantity.toString());
    const seenOrderByCid = new Map<string, { execQty: Decimal; cumQuote: Decimal; avgPrice: Decimal }>();
    let totalUnbookedQty = new Decimal(0);
    let totalUnbookedQuote = new Decimal(0);
    const openSlIds: string[] = [];
    const stillOpenClientIds: string[] = [];
    let canceledAny = false;
    let latestFillMs: number | null = null;
    const markBookedOrders: Array<{ clientOrderId: string; executedQty: string; role?: ExchangeOrderRole; status?: ExchangeOrderStatus }> = [];

    for (const cid of slClientIds) {
      const res = await this.execution!.queryOrderByClientId(pos.symbol, cid);
      if (res.kind !== 'found') continue;
      const ord = res.order;
      const eq = new Decimal(ord.executedQty || '0');
      const cq = new Decimal(ord.cummulativeQuoteQty || '0');
      const alreadyBooked = bookedByCid.get(cid) ?? new Decimal(0);
      const unbooked = Decimal.max(0, eq.minus(alreadyBooked));
      const avgPrice = eq.gt(0) && cq.gt(0) ? cq.div(eq) : new Decimal(pos.stopLoss?.toString() ?? '0');

      if (unbooked.gt(0)) {
        totalUnbookedQty = totalUnbookedQty.plus(unbooked);
        totalUnbookedQuote = totalUnbookedQuote.plus(unbooked.mul(avgPrice));
        const fillDate = resolveBinanceOrderFillDate(ord);
        if (fillDate && (latestFillMs === null || fillDate.getTime() > latestFillMs)) {
          latestFillMs = fillDate.getTime();
        }
        markBookedOrders.push({
          clientOrderId: cid,
          executedQty: eq.toFixed(8),
          role: this.inferOrderRoleFromClientId(cid),
          status: this.mapExchangeOrderStatus(ord.status),
        });
      }
      seenOrderByCid.set(cid, { execQty: eq, cumQuote: cq, avgPrice });
      if (ord.status === 'NEW' || ord.status === 'PARTIALLY_FILLED') {
        openSlIds.push(cid);
      }
    }

    const confirmDeadlineMs = Date.now() + this.slCancelConfirmBudgetMs;
    for (const cid of openSlIds) {
      if (progress) progress.cancelSent = true;
      let cancelAccepted = false;
      let cancelErr: unknown = null;
      try {
        cancelAccepted = (await this.execution!.cancelOrderByClientId(pos.symbol, cid)).canceled;
      } catch (err) {
        // The cancel may have reached Binance even though its reply was lost: the order state decides
        cancelErr = err;
        this.logger.warn(`Cancel of SL ${cid} failed, checking its state: ${err instanceof Error ? err.message : String(err)}`);
      }
      let recheck = await this.confirmStopOrderFinal(pos.symbol, cid, confirmDeadlineMs);
      if (cancelErr && !recheck.order) {
        // Reply lost and still not final: canceling again is safe and makes the matching engine say what it knows (reviews#88)
        try {
          cancelAccepted = (await this.execution!.cancelOrderByClientId(pos.symbol, cid)).canceled;
          cancelErr = null;
          recheck = await this.confirmStopOrderFinal(pos.symbol, cid, Date.now() + this.slCancelConfirmBudgetMs);
        } catch (err) {
          this.logger.warn(`Second cancel of SL ${cid} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (cancelAccepted || recheck.order?.status === 'CANCELED') {
        canceledAny = true;
        progress?.canceledClientIds.push(cid);
      }
      if (!recheck.order) {
        const unknownErr = cancelErr ?? recheck.lastError;
        if (unknownErr) throw unknownErr;
        if (recheck.lastStatus === 'not_found') {
          throw new ConflictException(`SL order ${cid} ไม่พบบน Binance หลัง cancel — ยืนยันไม่ได้ว่าจบแล้ว`);
        }
        stillOpenClientIds.push(cid);
      } else {
        const prev = seenOrderByCid.get(cid) ?? { execQty: new Decimal(0), cumQuote: new Decimal(0), avgPrice: new Decimal(0) };
        const nowEq = new Decimal(recheck.order.executedQty || '0');
        const nowCq = new Decimal(recheck.order.cummulativeQuoteQty || '0');
        const deltaEq = Decimal.max(0, nowEq.minus(prev.execQty));
        const deltaCq = Decimal.max(0, nowCq.minus(prev.cumQuote));
        if (deltaEq.gt(0)) {
          totalUnbookedQty = totalUnbookedQty.plus(deltaEq);
          totalUnbookedQuote = totalUnbookedQuote.plus(
            deltaCq.gt(0) ? deltaCq : deltaEq.mul(prev.avgPrice),
          );
          const fillDate = resolveBinanceOrderFillDate(recheck.order);
          if (fillDate && (latestFillMs === null || fillDate.getTime() > latestFillMs)) {
            latestFillMs = fillDate.getTime();
          }
          const item = {
            clientOrderId: cid,
            executedQty: nowEq.toFixed(8),
            role: this.inferOrderRoleFromClientId(cid),
            status: this.mapExchangeOrderStatus(recheck.order.status),
          };
          const idx = markBookedOrders.findIndex((m) => m.clientOrderId === cid);
          if (idx >= 0) {
            markBookedOrders[idx] = item;
          } else {
            markBookedOrders.push(item);
          }
        } else if (
          recheck.order.status === 'CANCELED' ||
          recheck.order.status === 'EXPIRED' ||
          recheck.order.status === 'FILLED'
        ) {
          await this.prisma.exchangeOrder
            .updateMany({
              where: { clientOrderId: cid },
              data: {
                status: this.mapExchangeOrderStatus(recheck.order.status),
                executedQty: new Prisma.Decimal(nowEq.toFixed(8)),
              },
            })
            .catch(() => undefined);
        }
      }
    }

    const remainingQty = Decimal.max(0, origQty.minus(totalUnbookedQty)).toDecimalPlaces(5, Decimal.ROUND_DOWN);
    return {
      totalUnbookedQty,
      totalUnbookedQuote,
      remainingQty,
      canceledAny,
      stillOpenClientIds,
      markBookedOrders,
      latestFillAt: latestFillMs !== null ? new Date(latestFillMs) : undefined,
    };
  }

  private async executeTrackedSpotSell(params: {
    positionId: string;
    venue: ExecutionVenue;
    symbol: string;
    quantityBtc: string;
    signalPriceUsd: string;
    referenceBookPriceUsd: string;
    maxSlippageBps: number;
    limitPriceOverrideUsd?: string;
  }): Promise<{ clientOrderId: string; execRes: SpotOrderExecutionResult; definiteExpired: boolean }> {
    const latestQuote = this.market.getLatest();
    const quoteAgeMs =
      latestQuote?.updatedAt && Number.isFinite(Date.parse(latestQuote.updatedAt))
        ? Math.max(0, Date.now() - Date.parse(latestQuote.updatedAt))
        : null;
    const intent = await this.createOrderIntent({
      positionId: params.positionId,
      venue: params.venue,
      role: 'EXIT_SELL',
      side: 'SELL',
      prefix: 'cls',
      origQty: params.quantityBtc,
      requestedLimit:
        params.limitPriceOverrideUsd ??
        computeLimitIocPrice('SELL', params.referenceBookPriceUsd, params.maxSlippageBps),
      refPriceAtSend: params.referenceBookPriceUsd,
      quoteAgeMs,
    });

    try {
      const execRes = await this.execution!.executeSpotOrder({
        symbol: params.symbol,
        side: 'SELL',
        quantityBtc: params.quantityBtc,
        signalPriceUsd: params.signalPriceUsd,
        referenceBookPriceUsd: params.referenceBookPriceUsd,
        clientOrderId: intent.clientOrderId,
        maxSlippageBps: params.maxSlippageBps,
        ...(params.limitPriceOverrideUsd ? { limitPriceOverrideUsd: params.limitPriceOverrideUsd } : {}),
      });
      await this.syncOrderIntentFromExecResult(intent.id, execRes);
      return {
        clientOrderId: intent.clientOrderId,
        execRes,
        definiteExpired: execRes.status === 'EXPIRED' && new Decimal(execRes.executedQtyBtc || '0').lte(0),
      };
    } catch (err) {
      if (err instanceof ExchangeOrderRejectedError) {
        await this.prisma.exchangeOrder.update({
          where: { id: intent.id },
          data: { status: 'REJECTED', rejectReason: err.message.slice(0, 240) },
        });
        return {
          clientOrderId: intent.clientOrderId,
          definiteExpired: false,
          execRes: {
            mode: params.venue,
            exchangeOrderId: null,
            clientOrderId: intent.clientOrderId,
            status: 'REJECTED',
            executedQtyBtc: '0.00000',
            netReceivedQtyBtc: '0.00000',
            avgFillPriceUsd: '0.00',
            commissionUsd: '0.000000',
            signalPriceUsd: params.signalPriceUsd,
            slippageBps: '0.00',
            latencyMs: 0,
            rawFillsCount: 0,
            executedAt: new Date().toISOString(),
            rejectReason: err.message,
          },
        };
      }

      await this.prisma.exchangeOrder.update({
        where: { id: intent.id },
        data: { status: 'UNKNOWN', rejectReason: err instanceof Error ? err.message.slice(0, 240) : 'UNKNOWN' },
      });
      const polled = await this.pollUnknownOrder(
        params.symbol,
        intent.clientOrderId,
        intent.id,
        params.signalPriceUsd,
        'SELL',
        params.venue,
      );
      if (polled.outcome === 'found') {
        return {
          clientOrderId: intent.clientOrderId,
          definiteExpired:
            polled.execRes.status === 'EXPIRED' && new Decimal(polled.execRes.executedQtyBtc || '0').lte(0),
          execRes: polled.execRes,
        };
      }
      if (polled.outcome === 'not_found') {
        return {
          clientOrderId: intent.clientOrderId,
          definiteExpired: false,
          execRes: {
            mode: params.venue,
            exchangeOrderId: null,
            clientOrderId: intent.clientOrderId,
            status: 'EXPIRED',
            executedQtyBtc: '0.00000',
            netReceivedQtyBtc: '0.00000',
            avgFillPriceUsd: '0.00',
            commissionUsd: '0.000000',
            signalPriceUsd: params.signalPriceUsd,
            slippageBps: '0.00',
            latencyMs: 0,
            rawFillsCount: 0,
            executedAt: new Date().toISOString(),
            rejectReason: err instanceof Error ? err.message : String(err),
          },
        };
      }
      throw err;
    }
  }

  /**
   * A row needs no Binance query when Binance itself reported a final status and every fill on it is booked.
   * REJECTED never reached the book. Locally inferred EXPIRED rows (rejectReason not_found_*) are not confirmed.
   */
  private isSettledOrderRow(row: {
    status: ExchangeOrderStatus;
    rejectReason?: string | null;
    executedQty?: Prisma.Decimal | Decimal | null;
    bookedQty?: Prisma.Decimal | Decimal | null;
  }): boolean {
    if (row.status === 'REJECTED') return true;
    if (!TERMINAL_ORDER_STATUSES.has(row.status)) return false;
    if (row.rejectReason?.startsWith('not_found_')) return false;
    return new Decimal(row.executedQty?.toString() ?? '0').lte(row.bookedQty?.toString() ?? '0');
  }

  /** An UNKNOWN/PENDING EXIT_SELL or ENTRY_BUY sent less than unknownOrderSettleMs ago: a not_found does not prove it never executed. */
  private isYoungUnknownOrder(row: { role: ExchangeOrderRole; status: ExchangeOrderStatus; createdAt: Date }): boolean {
    return (
      (row.role === 'EXIT_SELL' || row.role === 'ENTRY_BUY') &&
      (row.status === 'UNKNOWN' || row.status === 'PENDING') &&
      Date.now() - new Date(row.createdAt).getTime() < this.unknownOrderSettleMs
    );
  }

  /** Returns why a CLOSING position must not try a RESTORE_SL now (parked, or before its due time), else null. */
  private restoreRetryWait(positionId: string): string | null {
    const st = this.restoreRetry.get(positionId);
    if (!st) return null;
    if (st.parked) return `restore_parked: ${st.lastReason}`;
    if (Date.now() < st.nextAttemptAtMs) {
      this.scheduleRestoreRetry(st.nextAttemptAtMs);
      return `restore_backoff until ${new Date(st.nextAttemptAtMs).toISOString()}: ${st.lastReason}`;
    }
    return null;
  }

  /**
   * Records a failed RESTORE_SL for a CLOSING position (reviews#50, round 2). Insufficient balance cannot clear by
   * retrying, so it parks at once; other failures retry after restoreRetryDelaysMs (1m, 2m, 5m, 15m, then hourly) and
   * park after restoreRetryMaxFailures. Alerts once on the hourly escalation and once when parked (CB kept tripped).
   */
  private async noteRestoreFailure(positionId: string, venue: ExecutionVenue, err: unknown): Promise<string> {
    const msg = err instanceof Error ? err.message : String(err);
    const st: RestoreRetryState = this.restoreRetry.get(positionId) ?? {
      failures: 0,
      nextAttemptAtMs: 0,
      lastReason: '',
      parked: false,
      escalationAlerted: false,
    };
    st.failures += 1;
    st.lastReason = msg.slice(0, 200);
    this.restoreRetry.set(positionId, st);
    const definite = isInsufficientBalanceRejection(err);
    if (definite || st.failures >= this.restoreRetryMaxFailures) {
      st.parked = true;
      this.logger.error(`RESTORE_SL for ${positionId} parked after ${st.failures} failure(s): ${msg}`);
      const acc = await this.ensureAccount().catch(() => null);
      await this.tripUnprotectedStopBreaker(
        acc,
        '🚨 หยุดวาง SL คืนอัตโนมัติ — BTC ไม่มี SL บน Binance',
        `Position ${positionId}: วาง RESTORE_SL ไม่สำเร็จ ${st.failures} ครั้ง (${definite ? 'ยอด BTC บน Binance ไม่พอ' : 'ครบจำนวนครั้งที่ให้ลอง'}): ${st.lastReason} · ระบบหยุดลองเอง — ตรวจบน Binance แล้วกด Recover`,
        `RESTORE_SL parked for ${positionId}: ${st.lastReason}`,
        venue,
        'OPERATIONAL',
      );
      return `restore_parked: ${st.lastReason}`;
    }
    const delayMs = this.restoreRetryDelaysMs[Math.min(st.failures - 1, this.restoreRetryDelaysMs.length - 1)];
    st.nextAttemptAtMs = Date.now() + delayMs;
    this.scheduleRestoreRetry(st.nextAttemptAtMs);
    if (!st.escalationAlerted && st.failures >= this.restoreRetryDelaysMs.length) {
      st.escalationAlerted = true;
      const acc = await this.ensureAccount().catch(() => null);
      await this.tripUnprotectedStopBreaker(
        acc,
        '⚠️ วาง SL คืนยังไม่สำเร็จ — ลองใหม่ทุก 60 นาที',
        `Position ${positionId}: วาง RESTORE_SL ไม่สำเร็จ ${st.failures} ครั้ง ล่าสุด: ${st.lastReason} · ลองใหม่ทุก ${Math.round(delayMs / 60_000)} นาที อีกไม่เกิน ${this.restoreRetryMaxFailures - st.failures} ครั้ง · BTC ยังไม่มี SL บน Binance`,
        `RESTORE_SL retry escalated for ${positionId}`,
        venue,
        'OPERATIONAL',
      );
    }
    return `restore_failed (${st.failures}/${this.restoreRetryMaxFailures}), next ${new Date(st.nextAttemptAtMs).toISOString()}: ${st.lastReason}`;
  }

  /** One wake-up for the earliest due RESTORE_SL retry (no 60 s polling while a position waits on its backoff). */
  private scheduleRestoreRetry(dueMs: number): void {
    if (this.restoreRetryTimer && this.restoreRetryDueMs !== null && this.restoreRetryDueMs <= dueMs) return;
    if (this.restoreRetryTimer) clearTimeout(this.restoreRetryTimer);
    this.restoreRetryDueMs = dueMs;
    this.restoreRetryTimer = this.scheduleDetached(() => {
      this.restoreRetryTimer = null;
      this.restoreRetryDueMs = null;
      void this.runRecoveryCycle().catch((err) =>
        this.logger.warn(`Scheduled RESTORE_SL retry failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }, Math.max(0, dueMs - Date.now()));
    this.restoreRetryTimer.unref?.();
  }

  /**
   * One recovery pass for a CLOSING position. A position whose RESTORE_SL failed waits for its next due attempt (or is
   * parked) without any Binance query; a resolved position drops its retry state.
   */
  private async resolveClosingPosition(
    pos: Awaited<ReturnType<PrismaService['position']['findMany']>>[number],
    activeMode: ExecutionVenue,
    callerAlerts = false,
  ): Promise<{ resolved: boolean; closed: boolean; needsRetry: boolean; tripBreaker: boolean; reason?: string; detail?: string }> {
    const waiting = this.restoreRetryWait(pos.id);
    if (waiting) return { resolved: false, closed: false, needsRetry: false, tripBreaker: true, reason: waiting };
    const res = await this.resolveClosingPositionOnce(pos, activeMode, callerAlerts);
    if (res.resolved) this.restoreRetry.delete(pos.id);
    return res;
  }

  private async resolveClosingPositionOnce(
    pos: Awaited<ReturnType<PrismaService['position']['findMany']>>[number],
    activeMode: ExecutionVenue,
    callerAlerts = false,
  ): Promise<{ resolved: boolean; closed: boolean; needsRetry: boolean; tripBreaker: boolean; reason?: string; detail?: string }> {
    const orders = await this.prisma.exchangeOrder.findMany({
      where: { positionId: pos.id },
      orderBy: { createdAt: 'asc' },
    });
    const legacySlIds = await this.getPositionStopOrderClientIds(pos);
    const seenCids = new Set(orders.map((o) => o.clientOrderId));
    const allOrderChecks: Array<{
      id?: string;
      clientOrderId: string;
      role: string;
      bookedQty: Decimal;
      settled?: boolean;
      row?: (typeof orders)[number];
    }> = orders.map((o) => ({
      id: o.id,
      clientOrderId: o.clientOrderId,
      role: o.role,
      bookedQty: new Decimal(o.bookedQty?.toString() ?? '0'),
      settled: this.isSettledOrderRow(o),
      row: o,
    }));
    for (const cid of legacySlIds) {
      if (!seenCids.has(cid)) {
        allOrderChecks.push({ clientOrderId: cid, role: 'INITIAL_SL', bookedQty: new Decimal(0) });
      }
    }

    if (allOrderChecks.length === 0) {
      return { resolved: false, closed: false, needsRetry: false, tripBreaker: true, reason: 'no_exchange_orders_found' };
    }

    let unbookedQty = new Decimal(0);
    let unbookedQuote = new Decimal(0);
    let hasLiveSl = false;
    let liveSlClientId = '';
    let hasLiveExit = false;
    let latestFillMs: number | null = null;
    const markBookedOrders: Array<{ clientOrderId: string; executedQty: string; role?: ExchangeOrderRole; status?: ExchangeOrderStatus }> = [];
    let unresolvedExitCid: string | null = null;

    for (const item of allOrderChecks) {
      if (item.role === 'ENTRY_BUY' || item.settled) continue;
      const lookup = await this.execution!.queryOrderByClientId(pos.symbol, item.clientOrderId);
      if (lookup.kind !== 'found') {
        const r = item.row;
        if (r && r.role === 'EXIT_SELL' && (r.status === 'UNKNOWN' || r.status === 'PENDING')) {
          if (this.isYoungUnknownOrder(r)) {
            unresolvedExitCid = item.clientOrderId;
          } else {
            await this.prisma.exchangeOrder.update({
              where: { id: r.id },
              data: { status: 'EXPIRED', rejectReason: 'not_found_after_settle_window' },
            });
          }
        }
        continue;
      }
      const ord = lookup.order;
      if (item.id) {
        await this.syncOrderIntentFromRaw(item.id, ord, 'SELL', activeMode);
      }
      const eq = new Decimal(ord.executedQty || '0');
      const cq = new Decimal(ord.cummulativeQuoteQty || '0');
      const delta = Decimal.max(0, eq.minus(item.bookedQty));
      if (delta.gt(0)) {
        const avgPrice = eq.gt(0) && cq.gt(0) ? cq.div(eq) : new Decimal(pos.stopLoss?.toString() ?? pos.entryPrice.toString());
        unbookedQty = unbookedQty.plus(delta);
        unbookedQuote = unbookedQuote.plus(delta.mul(avgPrice));
        const fillDate = resolveBinanceOrderFillDate(ord);
        if (fillDate && (latestFillMs === null || fillDate.getTime() > latestFillMs)) {
          latestFillMs = fillDate.getTime();
        }
        markBookedOrders.push({
          clientOrderId: item.clientOrderId,
          executedQty: eq.toFixed(8),
          role: item.role as ExchangeOrderRole,
          status: this.mapExchangeOrderStatus(ord.status),
        });
      }
      if ((ord.status === 'NEW' || ord.status === 'PARTIALLY_FILLED') && item.role !== 'EXIT_SELL') {
        hasLiveSl = true;
        if (!liveSlClientId) liveSlClientId = item.clientOrderId;
      }
      if (ord.status === 'NEW' && item.role === 'EXIT_SELL') {
        hasLiveExit = true;
      }
    }

    const origQty = new Decimal(pos.quantity.toString());
    const remainingQty = Decimal.max(0, origQty.minus(unbookedQty)).toDecimalPlaces(5, Decimal.ROUND_DOWN);
    const fx = new Decimal(this.market.getUsdThb());

    if (remainingQty.lte(0) && unbookedQty.gt(0)) {
      const avgExit = unbookedQuote.div(unbookedQty).toFixed(2);
      await this.settlePositionInDb(
        pos.id,
        'STOP_LOSS',
        avgExit,
        fx,
        null,
        'CLOSING',
        markBookedOrders,
        latestFillMs !== null ? new Date(latestFillMs) : undefined,
      );
      return { resolved: true, closed: true, needsRetry: false, tripBreaker: false };
    }

    if (unresolvedExitCid) {
      // The SELL may still execute: restoring (or reopening) for the full qty could cover BTC that is already sold
      return { resolved: false, closed: false, needsRetry: true, tripBreaker: true, reason: `exit_sell_unknown (${unresolvedExitCid})` };
    }

    if (hasLiveSl) {
      if (unbookedQty.gt(0)) {
        await this.handleIncompleteExchangeClose({
          pos,
          origQty,
          totalSoldNow: unbookedQty,
          btcStillHeld: remainingQty,
          avgPartialExit: unbookedQuote.div(unbookedQty).toFixed(2),
          fx,
          slRestored: true,
          restoreStopPrice: pos.stopLoss ? new Decimal(pos.stopLoss.toString()).toFixed(2) : pos.entryPrice.toString(),
          restoreSlId: liveSlClientId,
          markBookedOrders,
          skipAlert: callerAlerts,
        });
      } else {
        await this.prisma.position.updateMany({
          where: { id: pos.id, status: 'CLOSING' },
          data: { status: 'OPEN' },
        });
      }
      const detail = `ขายได้ ${unbookedQty.toFixed(5)} BTC เหลือ ${remainingQty.toFixed(5)} BTC · SL ${liveSlClientId}`;
      return { resolved: true, closed: false, needsRetry: false, tripBreaker: false, detail };
    }

    if (hasLiveExit) {
      return { resolved: false, closed: false, needsRetry: true, tripBreaker: false, reason: 'exit_sell_still_new' };
    }

    const latestQuote = this.market.getLatest();
    if (!this.isFreshQuote(latestQuote)) {
      return { resolved: false, closed: false, needsRetry: true, tripBreaker: true, reason: 'awaiting_fresh_quote' };
    }

    const lastRef = latestQuote.price || latestQuote.bestBid;
    const curSl = pos.stopLoss ? new Decimal(pos.stopLoss.toString()) : null;
    const restoreStop =
      curSl && curSl.lt(lastRef)
        ? curSl.toFixed(2)
        : Decimal.max('0.01', new Decimal(lastRef).mul('0.995')).toFixed(2);

    if (remainingQty.gt(0) && checkSpotStopLossMinNotional(remainingQty, restoreStop).ok) {
      try {
        const placed = await this.placeTrackedStopLossOrder({
          positionId: pos.id,
          venue: activeMode,
          role: 'RESTORE_SL',
          prefix: 'rsl',
          symbol: pos.symbol,
          quantityBtc: remainingQty.toFixed(5),
          stopPriceUsd: restoreStop,
        });
        await this.handleIncompleteExchangeClose({
          pos,
          origQty,
          totalSoldNow: unbookedQty,
          btcStillHeld: remainingQty,
          avgPartialExit: unbookedQty.gt(0) ? unbookedQuote.div(unbookedQty).toFixed(2) : lastRef,
          fx,
          slRestored: true,
          restoreStopPrice: restoreStop,
          restoreSlId: placed.clientOrderId,
          markBookedOrders,
          skipAlert: callerAlerts,
        });
        const detail = `ขายได้ ${unbookedQty.toFixed(5)} BTC เหลือ ${remainingQty.toFixed(5)} BTC · SL ${placed.clientOrderId} @ $${restoreStop}`;
        return { resolved: true, closed: false, needsRetry: false, tripBreaker: false, detail };
      } catch (restoreErr) {
        // Bounded: the next attempt waits on the backoff schedule (its own timer), or the position is parked
        const reason = await this.noteRestoreFailure(pos.id, pos.venue, restoreErr);
        return { resolved: false, closed: false, needsRetry: false, tripBreaker: true, reason };
      }
    }

    if (remainingQty.gt(0)) {
      // No SL fits the remainder: sell it when the sale clears min notional at a trusted bid, write off the rest
      const dust = await this.assessDustRemainder(pos.symbol, remainingQty, latestQuote.bestBid);
      if (dust.kind === 'untrusted') {
        return { resolved: false, closed: false, needsRetry: true, tripBreaker: true, reason: `dust_price_untrusted: ${dust.reason}` };
      }
      let soldQty = unbookedQty;
      let soldQuote = unbookedQuote;
      if (dust.kind === 'sell') {
        const sold = await this.sellDustRemainder(pos, activeMode, remainingQty, dust.bid, markBookedOrders);
        soldQty = soldQty.plus(sold.qty);
        soldQuote = soldQuote.plus(sold.quote);
        if (Decimal.max(0, origQty.minus(soldQty)).toDecimalPlaces(5, Decimal.ROUND_DOWN).lte(0)) {
          await this.settlePositionInDb(pos.id, 'STOP_LOSS', soldQuote.div(soldQty).toFixed(2), fx, null, 'CLOSING', markBookedOrders);
          return { resolved: true, closed: true, needsRetry: false, tripBreaker: false };
        }
      }
      // Remainder that could not be protected or sold: write it off as dust instead of leaving the position CLOSING forever
      const writtenOff = await this.writeOffDustRemainder({
        positionId: pos.id,
        soldQty,
        avgExit: soldQty.gt(0) ? soldQuote.div(soldQty).toFixed(2) : pos.entryPrice.toString(),
        reason: 'STOP_LOSS',
        fx,
        markBookedOrders,
      });
      return writtenOff
        ? { resolved: true, closed: true, needsRetry: false, tripBreaker: false }
        : { resolved: true, closed: false, needsRetry: false, tripBreaker: false };
    }

    return { resolved: false, closed: false, needsRetry: false, tripBreaker: true, reason: 'cannot_restore_sl' };
  }
}

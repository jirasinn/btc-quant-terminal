import { Injectable, Logger, Optional } from '@nestjs/common';
import { ExecutionVenue, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ExecutionAdapterService } from './execution.adapter';
import { PERSONAL_ACCOUNT_ID } from './trading.service';

export const DECISION_RETENTION_DAYS = 400;
const PRUNE_EVERY_MS = 24 * 3600_000;
const DAY_MS = 86_400_000;

export type DecisionOutcome = 'ENTERED' | 'NO_SIGNAL' | 'SKIPPED';

/**
 * Why a closed bar did or did not produce an entry (reviews#64). Stored as text so new reasons need
 * no enum migration.
 */
export type DecisionReason =
  | 'ENTERED'
  // no signal on the bar
  | 'NO_BREAKOUT'
  | 'MACRO_BLOCK'
  | 'SPOT_NO_SHORT'
  | 'NO_ATR'
  // a signal existed but no position was opened
  | 'BOOT_SYNC_NO_CHASE' // first bar after boot / timeframe switch was older than 15 min: not chased
  | 'STALE_BAR_NO_CHASE' // running bot saw a closed bar already older than 15 min (e.g. after data outage): not chased
  | 'CIRCUIT_BREAKER' // circuit breaker tripped (the kill switch trips it too)
  | 'BOT_PAUSED' // botEnabled / turtleEnabled off
  | 'NO_BOOK'
  | 'STALE_TICK'
  | 'SPREAD_TOO_WIDE'
  | 'REDIS_DOWN' // strict once-key claim failed closed while Redis was not ready
  | 'REDIS_ERROR' // Redis ready but the claim SET failed (OOM, MISCONF, timeout) under strict locks
  | 'CLAIM_NOT_ACQUIRED' // the bar was already claimed elsewhere (e.g. before a restart)
  | 'ENTRY_ERROR' // openBotPosition threw
  | 'IOC_EXPIRED'
  | 'ORDER_REJECTED'
  | 'ORDER_NOT_FILLED'
  | 'POSITION_GUARD' // max concurrent / opposite-side bot position
  | 'VENUE_FILTER' // inferred: below the venue minimum (entry qty/notional or SL notional)
  | 'STALE_DATA' // bar data stale (reviews#57): expected bar not evaluated, or D1 macro stale
  | 'UNKNOWN';

export interface DecisionInput {
  timeframe: '1h' | '4h';
  /** Open time of the closed strategy bar, seconds. */
  barTimeSec: number;
  macroRegime: string;
  macroGuardEnabled: boolean;
  signal: 'LONG' | 'SHORT' | null;
  outcome: DecisionOutcome;
  reason: DecisionReason;
  detail?: string | null;
  closePrice?: number | null;
  donchianHigh20?: number | null;
  donchianLow20?: number | null;
  atr14?: number | null;
  /** Evaluations of this bar before the decision became final (retries for NO_BOOK, REDIS_DOWN, ...). */
  attempts: number;
  /** Seconds between the bar close and the final decision (late entries are visible here). */
  decisionDelaySec?: number | null;
  positionId?: string | null;
}

const MAX_DETAIL = 500;

@Injectable()
export class DecisionLedgerService {
  private readonly logger = new Logger(DecisionLedgerService.name);
  private lastPruneAtMs = 0;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly execution?: ExecutionAdapterService,
  ) {}

  venue(): ExecutionVenue {
    return (this.execution?.getMode() ?? 'PAPER') as ExecutionVenue;
  }

  /**
   * Writes the decision for one bar. The first real decision for (venue, timeframe, bar) wins; a
   * STALE_DATA placeholder is replaced by the real decision once the bar is finally evaluated.
   * Never throws: a ledger failure is logged and must not change what the bot does.
   */
  async record(input: DecisionInput): Promise<boolean> {
    const venue = this.venue();
    const barTime = new Date(input.barTimeSec * 1000);
    const data = {
      venue,
      timeframe: input.timeframe,
      barTime,
      macroRegime: input.macroRegime,
      macroGuardEnabled: input.macroGuardEnabled,
      signal: input.signal,
      outcome: input.outcome,
      reason: input.reason,
      detail: input.detail ? input.detail.slice(0, MAX_DETAIL) : null,
      closePrice: input.closePrice ?? null,
      donchianHigh20: input.donchianHigh20 ?? null,
      donchianLow20: input.donchianLow20 ?? null,
      atr14: input.atr14 ?? null,
      attempts: input.attempts,
      decisionDelaySec: input.decisionDelaySec ?? null,
      positionId: input.positionId ?? null,
    } satisfies Prisma.BotDecisionCreateManyInput;
    try {
      const created = await this.prisma.botDecision.createMany({ data: [data], skipDuplicates: true });
      if (created.count === 0 && input.reason !== 'STALE_DATA') {
        await this.prisma.botDecision.updateMany({
          where: { venue, timeframe: input.timeframe, barTime, reason: 'STALE_DATA' },
          data: { ...data, evaluatedAt: new Date() },
        });
      }
    } catch (err) {
      this.logger.warn(
        `Decision ledger write failed (${input.timeframe} ${barTime.toISOString()} ${input.reason}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
    await this.maybePrune();
    return true;
  }

  /**
   * Read-only diagnosis of an openBotPosition() that returned null (it does not say why). An ENTRY_BUY
   * row without a position (so not a manual entry that filled meanwhile) created during the attempt gives the exchange outcome; without one, nothing was sent, so the
   * skip was a pre-send guard: open-position guard, bot paused / CB tripped mid-flight, or (by
   * elimination) the venue minimum-size filters.
   */
  async classifyNullEntry(attemptStartedAtMs: number): Promise<{ reason: DecisionReason; detail: string }> {
    try {
      const order = await this.prisma.exchangeOrder.findFirst({
        where: { venue: this.venue(), role: 'ENTRY_BUY', positionId: null, createdAt: { gte: new Date(attemptStartedAtMs) } },
        orderBy: { createdAt: 'desc' },
        select: { clientOrderId: true, status: true, rejectReason: true },
      });
      if (order) {
        const base = `ENTRY_BUY ${order.clientOrderId} ${order.status}`;
        const detail = order.rejectReason ? `${base}: ${order.rejectReason}` : base;
        if (order.status === 'EXPIRED') return { reason: 'IOC_EXPIRED', detail };
        if (order.status === 'REJECTED') return { reason: 'ORDER_REJECTED', detail };
        return { reason: 'ORDER_NOT_FILLED', detail };
      }
      const openBot = await this.prisma.position.count({
        where: { status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false, rule: { not: 'MANUAL' } },
      });
      if (openBot > 0) return { reason: 'POSITION_GUARD', detail: `${openBot} open bot position(s): max-concurrent / opposite-side guard` };
      const acc = await this.prisma.paperAccount.findUnique({
        where: { id: PERSONAL_ACCOUNT_ID },
        select: { botEnabled: true, turtleEnabled: true, circuitBreakerTripped: true },
      });
      if (acc?.circuitBreakerTripped) return { reason: 'CIRCUIT_BREAKER', detail: 'circuit breaker tripped during the entry attempt' };
      if (acc && (!acc.botEnabled || !acc.turtleEnabled)) return { reason: 'BOT_PAUSED', detail: 'bot paused during the entry attempt' };
      return {
        reason: 'VENUE_FILTER',
        detail: 'inferred: no order was sent and no guard applied, so the size was below the venue minimum (entry qty/notional or SL notional); see the server log line',
      };
    } catch (err) {
      return { reason: 'UNKNOWN', detail: `classification failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  list(limit: number) {
    const take = Math.min(Math.max(Math.trunc(limit) || 1, 1), 500);
    return this.prisma.botDecision.findMany({ orderBy: { barTime: 'desc' }, take });
  }

  /** Bounded growth without cron (no new ops components): at most one delete per 24 h, on write. */
  private async maybePrune(): Promise<void> {
    const now = Date.now();
    if (now - this.lastPruneAtMs < PRUNE_EVERY_MS) return;
    this.lastPruneAtMs = now;
    try {
      const res = await this.prisma.botDecision.deleteMany({
        where: { barTime: { lt: new Date(now - DECISION_RETENTION_DAYS * DAY_MS) } },
      });
      if (res.count > 0) this.logger.log(`Decision ledger pruned ${res.count} row(s) older than ${DECISION_RETENTION_DAYS} days`);
    } catch (err) {
      this.logger.warn(`Decision ledger prune failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

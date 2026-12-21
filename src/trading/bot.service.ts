import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Side } from '@prisma/client';
import {
  BTC_KLINE_CLOSED_EVENT,
  BTC_TICK_EVENT,
  BTC_WS_RECONNECTED_EVENT,
  BtcKlineClosedEvent,
  BtcTick,
  MarketService,
} from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { SimulateSignalDto } from './dto/trading.dto';
import {
  computeD1MacroRegime,
  computeTurtleH4Snapshot,
  D1MacroState,
  MAX_CONCURRENT_TURTLE,
  TURTLE_SL_ATR_MULT,
  TurtleH4Snapshot,
} from './quant.util';
import {
  BotUiState,
  buildBotStatusCopy,
  computeExpectancyCi,
  d1RegimeLineTh,
  ExpectancyCi,
  getVenueLabel,
} from './owner-copy.util';
import { BtcReplayResult, runBtcHistoricalReplay } from './replay.util';
import {
  BOT_ACTIVITY_EVENT,
  DailySummaryBotContext,
  PERSONAL_ACCOUNT_ID,
  TradingService,
} from './trading.service';
import { DeadmanService } from '../common/deadman.service';
import { assessFreshness, FreshnessReport, lastClosedBarOpenSec } from '../health/freshness';
import { FreshnessService } from '../health/freshness.service';
import { WebhookAlertPayload } from './webhook.util';
import { DecisionLedgerService, DecisionOutcome, DecisionReason } from './decision-ledger.service';
import {
  barFreshnessTh,
  fmtBkkDateTime,
  noSignalReason,
  PendingDecision,
  OWN_CLAIM_FAILURES,
  QUIET_SKIP_REASONS,
} from './bot-decision.util';

export interface BotDecisionLog {
  at: string;
  rule: 'TURTLE_H4' | 'MACRO' | 'SYSTEM';
  level: 'INFO' | 'SIGNAL' | 'WARN';
  messageTh: string;
  messageEn: string;
}

const TURTLE_BAR_KEY_PREFIX = 'btcqt:turtle:';
const DAILY_SUMMARY_KEY_PREFIX = 'btcqt:daily-summary:';
const DAILY_SUMMARY_RETRY_KEY = 'btcqt:daily-summary:retry';
const MAX_ALLOWED_SPREAD_BPS = 15; // 0.15% max BTC spread guard
// reviews#57: a stale snapshot made every tick (~10/s) re-run refresh + REST klines; throttle tick refreshes.
const TICK_REFRESH_MIN_INTERVAL_MS = 30_000;
// reviews#57: reconcile by wall time, not every 5th refresh (tick-driven refreshes made it run ~2x/s).
const RECONCILE_INTERVAL_MS = 5 * 60_000;
/** An undelivered stale-data alert is sent again at most this often (reviews#85). */
const STALE_ALERT_RETRY_MS = 5 * 60_000;

type BotAccount = Awaited<ReturnType<TradingService['ensureAccount']>>;

function fmtUsd(val: string | number): string {
  const n = Number(val);
  return Number.isFinite(n) ? n.toFixed(2) : String(val);
}

@Injectable()
export class BotService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BotService.name);
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshing = false;
  private destroyed = false;

  private activeTimeframe: '1h' | '4h' | null = null;
  private d1Macro: D1MacroState = {
    regime: 'INSUFFICIENT_DATA',
    lastClosedClose: null,
    ema50: null,
    aboveEma50: null,
  };

  private snapshot: TurtleH4Snapshot = {
    closedBarTime: null,
    closedBarClose: null,
    donchianHigh20: null,
    donchianLow20: null,
    donchianHigh10: null,
    donchianLow10: null,
    atr14: null,
    signal: null,
    blockedByMacro: false,
    reasonTh: 'กำลังโหลดแท่งเทียนจาก Binance...',
  };

  private lastProcessedBarTime: number | null = null;
  private skippedStaleSignalOnBoot = false;
  private lastReconcileAtMs = Date.now();
  private lastTickRefreshAtMs = 0;
  private dailySummarySentDate: string | null = null;
  private dailySummaryRetryUntil = 0;
  private readonly logs: BotDecisionLog[] = [];

  // reviews#57 / #59 / #64 state
  private readonly startedAtMs = Date.now();
  private lastEvalAtMs: number | null = null;
  private lastTfClosedBarTime: number | null = null;
  private lastD1ClosedBarTime: number | null = null;
  private freshnessReport: FreshnessReport | null = null;
  private staleSinceMs: number | null = null;
  private staleAlertSent = false;
  private staleAlertRetryAtMs = 0;
  private lastStalePlaceholderBar: number | null = null;
  private pendingDecision: PendingDecision | null = null;
  private lastMacroGuardEnabled = true;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly market: MarketService,
    private readonly trading: TradingService,
    private readonly events: EventEmitter2,
    @Optional() private readonly freshness?: FreshnessService,
    @Optional() private readonly decisions?: DecisionLedgerService,
    @Optional() private readonly deadman?: DeadmanService,
  ) {}

  onModuleInit(): void {
    const enabled = this.config.get<string>('MARKET_STREAM_ENABLED', 'true') !== 'false';
    if (!enabled) return;

    this.pushLog(
      'SYSTEM',
      'INFO',
      'เริ่มระบบบอท BTC Turtle (H4 + D1 EMA50 · 1H Experimental) อัตโนมัติ',
      'BTC Turtle + D1 Macro engine started',
    );
    this.trading.markGapPending();
    void this.trading
      .runRecoveryCycle()
      .catch((err) =>
        this.logger.error(
          `Boot recovery failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      )
      .finally(() => {
        if (this.destroyed) return;
        void this.refreshAndEvaluate().catch((err) =>
          this.logger.warn(
            `Initial refreshAndEvaluate failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        this.refreshTimer = setInterval(
          () =>
            void this.refreshAndEvaluate().catch((err) =>
              this.logger.warn(
                `Periodic refreshAndEvaluate failed: ${err instanceof Error ? err.message : String(err)}`,
              ),
            ),
          60_000,
        );
      });
  }

  @OnEvent(BTC_WS_RECONNECTED_EVENT)
  handleWsReconnected(): void {
    this.trading.markGapPending();
    void this.trading.runRecoveryCycle().catch((err) =>
      this.logger.error(
        `WS open/reconnect recovery failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private intervalSec(tf: '1h' | '4h'): number {
    return tf === '1h' ? 3600 : 4 * 3600;
  }

  private tfLabelTh(tf: '1h' | '4h'): string {
    return tf === '1h' ? '1 ชม.' : '4 ชม.';
  }

  private pushLog(
    rule: BotDecisionLog['rule'],
    level: BotDecisionLog['level'],
    messageTh: string,
    messageEn: string,
  ): void {
    const entry: BotDecisionLog = {
      at: new Date().toISOString(),
      rule,
      level,
      messageTh,
      messageEn,
    };
    this.logs.unshift(entry);
    if (this.logs.length > 60) this.logs.length = 60;
    this.events.emit(BOT_ACTIVITY_EVENT, entry);
  }

  @OnEvent(BTC_KLINE_CLOSED_EVENT)
  handleKlineClosed(ev: BtcKlineClosedEvent): void {
    const activeTf = this.activeTimeframe ?? '4h';
    if (ev.interval === activeTf && !this.refreshing) {
      void this.refreshAndEvaluate();
    }
  }

  @OnEvent(BTC_TICK_EVENT)
  handleTick(_tick: BtcTick): void {
    if (this.snapshot.closedBarTime !== null) {
      const iv = this.intervalSec(this.activeTimeframe ?? '4h');
      const nextCloseSec = this.snapshot.closedBarTime + iv * 2 + 10;
      if (
        Math.floor(Date.now() / 1000) >= nextCloseSec &&
        !this.refreshing &&
        Date.now() - this.lastTickRefreshAtMs >= TICK_REFRESH_MIN_INTERVAL_MS
      ) {
        this.lastTickRefreshAtMs = Date.now();
        void this.refreshAndEvaluate();
      }
    }
  }

  private async maybeSendDailySummary(): Promise<void> {
    const now = new Date();
    const bkkNow = new Date(now.getTime() + 7 * 3600 * 1000);
    if (bkkNow.getUTCHours() < 21) return;

    const bkkDateKey = bkkNow.toISOString().slice(0, 10);
    if (this.dailySummarySentDate === bkkDateKey) return;
    if (Date.now() < this.dailySummaryRetryUntil) return;
    if (await this.redis.hasKey(`${DAILY_SUMMARY_KEY_PREFIX}${bkkDateKey}`)) {
      this.dailySummarySentDate = bkkDateKey;
      return;
    }
    if (await this.redis.hasKey(DAILY_SUMMARY_RETRY_KEY)) return;

    const account = await this.trading.ensureAccount();
    if (!account.notifyDailySummary) return;

    // In-memory claim before send prevents 180x/night spam when Redis fails closed under STRICT_REDIS_LOCKS
    this.dailySummarySentDate = bkkDateKey;
    const doneKey = `${DAILY_SUMMARY_KEY_PREFIX}${bkkDateKey}`;
    const res = await this.trading.sendDailySummary(false, await this.buildDailySummaryContext());
    if (res.ok) {
      await this.redis.acquireOnceKey(doneKey, 36 * 3600);
      this.pushLog(
        'SYSTEM',
        'INFO',
        `ส่งสรุปพอร์ตประจำวัน (${bkkDateKey} 21:00 น.) เข้า LINE เรียบร้อย`,
        `Sent daily summary for ${bkkDateKey}`,
      );
    } else if (!res.skipped) {
      this.dailySummarySentDate = null;
      this.dailySummaryRetryUntil = Date.now() + 300_000;
      await this.redis.acquireOnceKey(DAILY_SUMMARY_RETRY_KEY, 300);
    }
  }

  async refreshAndEvaluate(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const account = await this.trading.ensureAccount();
      const tf: '1h' | '4h' = account.strategyTimeframe === '1h' ? '1h' : '4h';
      const ivSec = this.intervalSec(tf);
      const tfSwitched = this.activeTimeframe !== null && tf !== this.activeTimeframe;
      if (this.activeTimeframe === null) {
        this.activeTimeframe = tf;
      } else if (tfSwitched) {
        this.activeTimeframe = tf;
        this.lastProcessedBarTime = null;
        this.skippedStaleSignalOnBoot = false;
        this.pushLog(
          'SYSTEM',
          'INFO',
          `สลับโหมดบอทเป็น ${tf === '1h' ? '⚡ 1 ชม. (Experimental — งานวิจัยไม่ผ่าน)' : '🛡️ 4 ชม. (สูตรหลักตามแผน)'} เรียบร้อย`,
          `Switched active strategy timeframe to ${tf}`,
        );
      }

      const [tfBars, d1Bars] = await Promise.all([
        this.market.getRawKlines(tf, 80, true),
        this.market.getRawKlines('1d', 250, true),
      ]);

      this.d1Macro = computeD1MacroRegime(d1Bars);
      this.snapshot = computeTurtleH4Snapshot(
        tfBars,
        this.d1Macro,
        account.macroGuardEnabled,
        Date.now(),
        ivSec,
        account.costModel !== 'BINANCE_SPOT',
      );
      this.trackFreshness(account, tf, tfBars, d1Bars);

      await this.maybeSendDailySummary();

      // reviews#63: mark-to-market drawdown check every loop, before any entry decision of this tick.
      try {
        await this.trading.evaluateMarkToMarketDrawdown();
      } catch (err) {
        this.logger.warn(`Mark-to-market drawdown check failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      if (Date.now() - this.lastReconcileAtMs >= RECONCILE_INTERVAL_MS) {
        this.lastReconcileAtMs = Date.now();
        if (typeof this.trading.reconcileExchangeState === 'function') {
          void this.trading
            .reconcileExchangeState()
            .catch((err) =>
              this.logger.warn(
                `Periodic exchange reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
        }
      }

      const barTime = this.snapshot.closedBarTime;
      if (!barTime || barTime === this.lastProcessedBarTime) return;

      // Always ratchet Donchian 10 trailing stops on every newly closed bar
      if (this.snapshot.donchianHigh10 !== null && this.snapshot.donchianLow10 !== null) {
        const ratcheted = await this.trading.ratchetTrailingStops(
          this.snapshot.donchianHigh10,
          this.snapshot.donchianLow10,
        );
        if (ratcheted > 0) {
          this.pushLog(
            'TURTLE_H4',
            'INFO',
            `เลื่อนจุดออกตามกำไร (Donchian 10 · ${this.tfLabelTh(tf)}) ให้ ${ratcheted} ไม้ที่เปิดอยู่เรียบร้อย`,
            `Ratcheted ${tf} Donchian 10 trailing stop for ${ratcheted} open position(s)`,
          );
        }
      }

      // First boot or timeframe switch: do not chase a stale bar older than 15 minutes
      if (this.lastProcessedBarTime === null) {
        const ageSec = Math.floor(Date.now() / 1000) - (barTime + ivSec);
        if (ageSec > 15 * 60 || tfSwitched) {
          this.lastProcessedBarTime = barTime;
          this.skippedStaleSignalOnBoot = this.snapshot.signal !== null;
          this.finalizeDecision(account, tf, barTime, true);
          this.pushLog(
            'SYSTEM',
            'INFO',
            this.skippedStaleSignalOnBoot
              ? `ซิงค์แท่ง ${this.tfLabelTh(tf)} แล้ว — แท่งก่อนหน้ามีสัญญาณ ${this.snapshot.signal} แต่ไม่ไล่ราคา รอตรวจแท่งใหม่รอบถัดไป`
              : `ซิงค์แท่ง ${this.tfLabelTh(tf)} ล่าสุดแล้ว (เทรนด์ใหญ่: ${this.d1Macro.regime} · High20: $${this.snapshot.donchianHigh20} / Low20: $${this.snapshot.donchianLow20})`,
            `Synced latest closed ${tf} bar (D1=${this.d1Macro.regime}, skippedStale=${this.skippedStaleSignalOnBoot})`,
          );
          return;
        }
      }

      // reviews#86: running bot also enforces the 15-min no-chase window after a data outage or expired retry.
      const preEntryAgeSec = Math.floor(Date.now() / 1000) - (barTime + ivSec);
      if (preEntryAgeSec > 15 * 60) {
        this.skippedStaleSignalOnBoot = false;
        this.lastProcessedBarTime = barTime;
        this.finalizeDecision(account, tf, barTime, false);
        if (this.snapshot.signal) {
          this.pushLog(
            'TURTLE_H4',
            'WARN',
            `ข้ามสัญญาณ ${this.snapshot.signal} ของแท่ง ${this.tfLabelTh(tf)} (ปิดไปแล้ว ${Math.round(preEntryAgeSec / 60)} นาที เกิน 15 นาที — ไม่ไล่ราคา)`,
            `Skipped ${this.snapshot.signal} [STALE_BAR_NO_CHASE]: bar closed ${preEntryAgeSec}s ago (>900s)`,
          );
        }
        return;
      }

      this.skippedStaleSignalOnBoot = false;
      const handled = await this.tryExecuteTurtleEntry(tf, barTime);
      const barAgeSec = Math.floor(Date.now() / 1000) - (barTime + ivSec);
      if (handled || barAgeSec > 15 * 60) {
        this.lastProcessedBarTime = barTime;
        this.finalizeDecision(account, tf, barTime, false);
      }
    } catch (err) {
      this.logger.warn(`refreshAndEvaluate failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.refreshing = false;
    }
  }

  async tryExecuteTurtleEntry(tf: '1h' | '4h', barTime: number): Promise<boolean> {
    const account = await this.trading.ensureAccount();
    const signal = this.snapshot.signal;
    const atr = this.snapshot.atr14;
    this.closeSupersededDecision(account, tf, barTime);
    // reviews#64: every return below notes why this bar did / did not enter (finalized at the watermark).
    if (!signal) {
      this.noteDecision(tf, barTime, 'NO_SIGNAL', noSignalReason(this.snapshot, account.costModel !== 'BINANCE_SPOT'));
    } else if (account.circuitBreakerTripped) {
      this.noteDecision(tf, barTime, 'SKIPPED', 'CIRCUIT_BREAKER', account.circuitBreakerReason ?? null);
    } else if (!account.botEnabled || !account.turtleEnabled) {
      this.noteDecision(tf, barTime, 'SKIPPED', 'BOT_PAUSED');
    } else if (!atr || atr <= 0) {
      this.noteDecision(tf, barTime, 'SKIPPED', 'NO_ATR');
    }
    if (!account.botEnabled || !account.turtleEnabled || account.circuitBreakerTripped) return true;
    if (!signal || !atr || atr <= 0) return true;

    const tick = this.market.getLatest();
    if (!tick || !tick.hasBook) {
      this.noteDecision(tf, barTime, 'SKIPPED', 'NO_BOOK');
      this.pushLog(
        'TURTLE_H4',
        'WARN',
        `พบสัญญาณ ${signal} แต่ยังไม่ได้รับราคา Bid/Ask สดจาก Binance — ข้ามรอบนี้เพื่อความปลอดภัย`,
        `Skipped ${signal} signal: live order book (hasBook) unavailable [NO_BOOK]`,
      );
      return false;
    }

    if (tick.updatedAt) {
      const tickTs = Date.parse(tick.updatedAt);
      if (!Number.isFinite(tickTs) || Date.now() - tickTs > 15_000) {
        this.noteDecision(tf, barTime, 'SKIPPED', 'STALE_TICK');
        this.pushLog(
          'TURTLE_H4',
          'WARN',
          `ราคาจาก Binance ค้างเกิน 15 วินาที — รอลองใหม่รอบถัดไปเพื่อความปลอดภัย`,
          `Skipped ${signal} temporarily: stale Binance tick (>15s) [STALE_TICK]`,
        );
        return false;
      }
    }

    if (Number(tick.spreadBps) > MAX_ALLOWED_SPREAD_BPS) {
      this.noteDecision(tf, barTime, 'SKIPPED', 'SPREAD_TOO_WIDE', `${tick.spreadBps} bps`);
      this.pushLog(
        'TURTLE_H4',
        'WARN',
        `ส่วนต่างราคาซื้อ-ขาย (Spread) กว้างผิดปกติ (${tick.spreadBps} bps) — ข้ามสัญญาณ ${signal}`,
        `Skipped ${signal}: abnormal BTC spread ${tick.spreadBps} bps [SPREAD_TOO_WIDE]`,
      );
      return false;
    }

    const claimKey = `${TURTLE_BAR_KEY_PREFIX}${tf}:bar:${barTime}`;
    const claim = await this.redis.claimOnce(claimKey, 12 * 3600);
    if (claim === 'ALREADY_CLAIMED') {
      const prev = this.pendingDecision;
      const ownFailure = prev?.timeframe === tf && prev.barTimeSec === barTime && OWN_CLAIM_FAILURES.has(prev.reason) ? prev : null;
      this.noteDecision(tf, barTime, 'SKIPPED', ownFailure?.reason ?? 'CLAIM_NOT_ACQUIRED', ownFailure?.detail ?? null);
      return true;
    }
    if (claim === 'ERROR') {
      // reviews#64 / reviews#85: no claim, no order. Retried while the bar is fresh, then alerted.
      const reason: DecisionReason = this.redis.isReady() ? 'REDIS_ERROR' : 'REDIS_DOWN';
      this.noteDecision(tf, barTime, 'SKIPPED', reason);
      this.pushLog(
        'TURTLE_H4',
        'WARN',
        `พบสัญญาณ ${signal} แต่ล็อกแท่งใน Redis ไม่สำเร็จ — ข้ามรอบนี้ รอลองใหม่`,
        `Skipped ${signal} [${reason}]: once-key claim failed closed`,
      );
      return false;
    }

    const entryPrice = fmtUsd(signal === 'LONG' ? tick.bestAsk : tick.bestBid);
    const signalPriceUsd =
      this.snapshot.closedBarClose !== null ? fmtUsd(this.snapshot.closedBarClose) : entryPrice;
    const slDist = Number((TURTLE_SL_ATR_MULT * atr).toFixed(2));
    const tfTag = tf === '1h' ? '1H Fast' : '4H Steady';

    let opened: Awaited<ReturnType<TradingService['openBotPosition']>>;
    const attemptStartedAtMs = Date.now();
    try {
      opened = await this.trading.openBotPosition({
        rule: 'TURTLE_H4',
        isSimulated: false,
        side: signal,
        entryPrice,
        signalPriceUsd,
        slDistanceUsd: slDist,
        tpDistanceUsd: null,
        setupTag: `Turtle ${tfTag} · Donchian 20/10`,
        entryNote: this.snapshot.reasonTh,
        liveGuards: {
          maxOpenSameRule: MAX_CONCURRENT_TURTLE,
          forbidOppositeBotSide: true,
        },
      });
    } catch (err) {
      // 409 = a permanent refusal for this bar (CB, guards, cross-venue): keep the claim. Anything else,
      // e.g. 503 stale FX / balance read (reviews#70), is retry-later: release it so the next loop retries
      // while the bar is still fresh.
      const finalForBar = err instanceof ConflictException;
      if (!finalForBar) {
        await this.redis.releaseKey(claimKey);
      }
      this.noteDecision(tf, barTime, 'SKIPPED', 'ENTRY_ERROR', err instanceof Error ? err.message : String(err));
      this.pushLog(
        'TURTLE_H4',
        'WARN',
        `เปิดไม้ ${signal} ไม่สำเร็จ (${err instanceof Error ? err.message : String(err)})`,
        `Failed to open ${signal} [ENTRY_ERROR]: ${err instanceof Error ? err.message : String(err)}`,
      );
      return finalForBar; // reviews#85: retrying a 409 only met our own claim, which hid the reason
    }

    if (!opened) {
      // reviews#64: null = no position (IOC/FOK expired, venue filter skip, guard): classify from the order rows.
      let cls: { reason: DecisionReason; detail: string } = { reason: 'UNKNOWN', detail: 'openBotPosition returned null' };
      try {
        if (this.decisions) cls = await this.decisions.classifyNullEntry(attemptStartedAtMs);
      } catch {
        // keep UNKNOWN: classification is best-effort and must never affect the entry path
      }
      this.noteDecision(tf, barTime, 'SKIPPED', cls.reason, cls.detail);
    }

    if (opened) {
      this.noteDecision(tf, barTime, 'ENTERED', 'ENTERED', null, (opened as { id?: string }).id ?? null);
      this.pushLog(
        'TURTLE_H4',
        'SIGNAL',
        `เปิดไม้บอท [${getVenueLabel(opened.venue).labelTh}] (${tfTag}) ${signal} BTCUSDT ที่ $${entryPrice} (SL ห่าง $${slDist} · ออกด้วย Donchian 10)`,
        `Opened LIVE ${tfTag} ${signal} BTCUSDT @ $${entryPrice} (SL dist $${slDist})`,
      );
    }
    return true;
  }

  /**
   * reviews#57: freshness of the bars just evaluated. Publishes to /health, and on a stale episode
   * start logs one WARN, alerts once, sends the dead-man /fail once (reviews#59) and writes one
   * STALE_DATA ledger placeholder per expected-but-missing bar (reviews#64).
   */
  private trackFreshness(account: BotAccount, tf: '1h' | '4h', tfBars: ReadonlyArray<{ time: number }>, d1Bars: ReadonlyArray<{ time: number }>): void {
    const ivSec = this.intervalSec(tf);
    const nowMs = Date.now();
    this.lastEvalAtMs = nowMs;
    this.lastMacroGuardEnabled = account.macroGuardEnabled;
    this.lastTfClosedBarTime = lastClosedBarOpenSec(tfBars, ivSec, nowMs);
    this.lastD1ClosedBarTime = lastClosedBarOpenSec(d1Bars, 86_400, nowMs);
    const input = {
      timeframe: tf,
      tfClosedBarOpenSec: this.lastTfClosedBarTime,
      d1ClosedBarOpenSec: this.lastD1ClosedBarTime,
      lastEvalAtMs: nowMs,
    };
    this.freshness?.publish(input);
    const report = assessFreshness({ ...input, startedAtMs: this.startedAtMs }, nowMs);
    this.freshnessReport = report;
    const detailTh = barFreshnessTh(report, this.tfLabelTh(tf), this.lastTfClosedBarTime, ivSec);

    if (report.stale) {
      if (this.staleSinceMs === null) {
        this.staleSinceMs = nowMs;
        this.pushLog(
          'SYSTEM',
          'WARN',
          `ข้อมูลตลาดค้าง — บอทไม่ได้ประเมินแท่งใหม่ (${detailTh})`,
          `Market data stale (${report.reasons.join(', ')}): no fresh closed bar evaluated`,
        );
        this.staleAlertSent = false;
        this.staleAlertRetryAtMs = 0;
        this.pingDeadman('fail');
      }
      if (!this.staleAlertSent && nowMs >= this.staleAlertRetryAtMs) {
        this.staleAlertRetryAtMs = nowMs + STALE_ALERT_RETRY_MS;
        const episode = this.staleSinceMs;
        void this.sendSystemAlert(account, {
          title: '⚠️ ข้อมูลตลาดค้าง — บอทไม่ได้ประเมินแท่งใหม่',
          description: detailTh,
          color: 'bad',
        }).then((ok) => {
          if (ok && this.staleSinceMs === episode) this.staleAlertSent = true;
        });
      }
      if (report.reasons.includes('TF_BAR_STALE') || report.reasons.includes('NO_BARS')) {
        const nowSec = Math.floor(nowMs / 1000);
        const expectedBar = Math.floor(nowSec / ivSec) * ivSec - ivSec;
        if (expectedBar !== this.lastStalePlaceholderBar) {
          this.lastStalePlaceholderBar = expectedBar;
          this.recordDecision({
            ...this.decisionBase(tf, expectedBar),
            signal: null,
            closePrice: null,
            donchianHigh20: null,
            donchianLow20: null,
            atr14: null,
            outcome: 'SKIPPED',
            reason: 'STALE_DATA',
            detail: `${report.reasons.join(',')}; last evaluated bar ${report.tfBar.barOpenTime ?? 'none'}`,
            positionId: null,
            attempts: 1,
          });
        }
      }
    } else if (this.staleSinceMs !== null && report.status === 'fresh') {
      const staleMin = Math.round((nowMs - this.staleSinceMs) / 60_000);
      this.staleSinceMs = null;
      this.pushLog('SYSTEM', 'INFO', `ข้อมูลตลาดกลับมาปกติ (${detailTh})`, `Market data fresh again after ${staleMin} min`);
      void this.sendSystemAlert(account, {
        title: '✅ ข้อมูลตลาดกลับมาปกติ',
        description: `ค้างนาน ${staleMin} นาที · ${detailTh}`,
        color: 'good',
      });
      // The last bar was already evaluated, so no watermark advance will clear the /fail sent above.
      if (this.lastProcessedBarTime !== null && this.snapshot.closedBarTime === this.lastProcessedBarTime) {
        this.pingDeadman('success');
      }
    }
  }

  /** Judged on the timeframe of the bars last evaluated: a just-saved switch applies on the next refresh. */
  private freshnessNow(tf: '1h' | '4h'): FreshnessReport {
    return assessFreshness({
      timeframe: this.freshnessReport?.timeframe ?? tf,
      tfClosedBarOpenSec: this.lastTfClosedBarTime,
      d1ClosedBarOpenSec: this.lastD1ClosedBarTime,
      lastEvalAtMs: this.lastEvalAtMs,
      startedAtMs: this.startedAtMs,
    });
  }

  private decisionBase(tf: '1h' | '4h', barTime: number) {
    return {
      timeframe: tf,
      barTimeSec: barTime,
      macroRegime: this.d1Macro.regime,
      macroGuardEnabled: this.lastMacroGuardEnabled,
      signal: this.snapshot.signal,
      closePrice: this.snapshot.closedBarClose,
      donchianHigh20: this.snapshot.donchianHigh20,
      donchianLow20: this.snapshot.donchianLow20,
      atr14: this.snapshot.atr14,
      ivSec: this.intervalSec(tf),
      decisionDelaySec: Math.max(0, Math.floor(Date.now() / 1000) - (barTime + this.intervalSec(tf))),
    };
  }

  /**
   * reviews#57: a decision taken on a regime from stale D1 bars is marked in the ledger. It is recorded,
   * not gated: blocking entries on stale D1 would change the frozen strategy (owner follow-up).
   */
  private withD1Note(detail: string | null): string | null {
    if (!this.freshnessReport?.reasons.includes('D1_BAR_STALE') || detail?.includes('D1_BAR_STALE')) return detail;
    return detail ? `${detail}; D1_BAR_STALE` : 'D1_BAR_STALE';
  }

  /** reviews#64: remember why this bar did / did not enter; retries of the same bar bump `attempts`. */
  private noteDecision(
    tf: '1h' | '4h',
    barTime: number,
    outcome: DecisionOutcome,
    reason: DecisionReason,
    detail: string | null = null,
    positionId: string | null = null,
  ): void {
    const prev = this.pendingDecision;
    const sameBar = prev !== null && prev.timeframe === tf && prev.barTimeSec === barTime;
    this.pendingDecision = {
      ...this.decisionBase(tf, barTime),
      outcome,
      reason,
      detail: this.withD1Note(detail),
      positionId,
      attempts: sameBar && prev ? prev.attempts + 1 : 1,
    };
  }

  /**
   * Called when the watermark advances past `barTime`: writes the ledger row, alerts a signal that was
   * seen but not taken (reviews#64) and pings the dead-man only for fresh data (reviews#59).
   */
  private finalizeDecision(account: BotAccount, tf: '1h' | '4h', barTime: number, bootSync: boolean): void {
    this.closeSupersededDecision(account, tf, barTime);
    const prev = this.pendingDecision;
    this.pendingDecision = null;
    let d: PendingDecision;
    if (prev) {
      d = prev;
    } else {
      const signal = this.snapshot.signal;
      const ageSec = Math.floor(Date.now() / 1000) - (barTime + this.intervalSec(tf));
      const fallbackSkipReason: DecisionReason = bootSync
        ? 'BOOT_SYNC_NO_CHASE'
        : ageSec > 15 * 60
          ? 'STALE_BAR_NO_CHASE'
          : 'UNKNOWN';
      d = {
        ...this.decisionBase(tf, barTime),
        outcome: signal ? 'SKIPPED' : 'NO_SIGNAL',
        reason: signal
          ? fallbackSkipReason
          : noSignalReason(this.snapshot, account.costModel !== 'BINANCE_SPOT'),
        detail: this.withD1Note(null),
        positionId: null,
        attempts: 1,
      };
    }
    this.closeDecision(account, d);
    // Not on boot sync: a restart loop would keep re-arming the dead-man with the same old bar (reviews#85).
    if (!bootSync && this.freshnessReport?.status === 'fresh') this.pingDeadman('success');
  }

  /** A bar that was still being retried when the bot moved on (timeframe switch, outage) ends here. */
  private closeSupersededDecision(account: BotAccount, tf: '1h' | '4h', barTime: number): void {
    const prev = this.pendingDecision;
    if (!prev || (prev.timeframe === tf && prev.barTimeSec === barTime)) return;
    this.pendingDecision = null;
    this.closeDecision(account, prev);
  }

  /** The only way a decision becomes final: ledger row, plus an alert for a signal that was not taken. */
  private closeDecision(account: BotAccount, d: PendingDecision): void {
    this.recordDecision(d);
    if (d.signal && d.outcome === 'SKIPPED' && !QUIET_SKIP_REASONS.has(d.reason)) {
      void this.sendSystemAlert(account, {
        title: `⚠️ พบสัญญาณ ${d.signal} แต่ไม่ได้เปิดไม้`,
        description: `แท่ง ${this.tfLabelTh(d.timeframe)} ปิด ${fmtBkkDateTime(d.barTimeSec + d.ivSec)} น. · เหตุผล ${d.reason}${d.detail ? ` (${d.detail})` : ''} · ลองแล้ว ${d.attempts} ครั้ง`,
        color: 'bad',
      });
    }
  }

  /** Fire-and-forget: a ledger failure must never block or fail the evaluation (reviews#64). */
  private recordDecision(d: PendingDecision): void {
    if (!this.decisions) return;
    const { ivSec: _ivSec, ...input } = d;
    try {
      void this.decisions.record(input).catch((err: unknown) =>
        this.logger.warn(`Decision ledger write failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    } catch (err) {
      this.logger.warn(`Decision ledger write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Resolves true only when the channel accepted the alert; never rejects. Callers must not await it on the tick path. */
  private async sendSystemAlert(account: BotAccount, a: Pick<WebhookAlertPayload, 'title' | 'description' | 'color'>): Promise<boolean> {
    try {
      const res = await this.trading.dispatchAlert(account, { event: 'SYSTEM_WARNING', ...a });
      if (!res.ok) this.logger.warn(`System alert not delivered: ${res.error ?? 'unknown error'}`);
      return res.ok;
    } catch (err) {
      this.logger.warn(`System alert failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** reviews#59: never awaited, so a hanging ping cannot delay the tick. */
  private pingDeadman(kind: 'success' | 'fail'): void {
    if (!this.deadman) return;
    void this.deadman.ping(kind).catch(() => false);
  }

  async simulateSignal(dto: SimulateSignalDto) {
    const tick = this.market.getLatest();
    const fallbackPrice = this.snapshot.closedBarClose?.toString() ?? '50000';
    const side: Side = dto.side ?? (this.d1Macro.regime === 'BEAR' ? 'SHORT' : 'LONG');
    const rawPrice = tick?.hasBook
      ? side === 'LONG'
        ? tick.bestAsk
        : tick.bestBid
      : fallbackPrice;
    const entryPrice = fmtUsd(rawPrice);
    const atr = this.snapshot.atr14 ?? Number((Number(entryPrice) * 0.012).toFixed(2));
    const slDist = Number((TURTLE_SL_ATR_MULT * atr).toFixed(2));

    const pos = await this.trading.openBotPosition({
      rule: dto.rule ?? 'TURTLE_H4',
      isSimulated: true,
      side,
      entryPrice,
      slDistanceUsd: slDist,
      tpDistanceUsd: null,
      setupTag: `SIM · ${(this.activeTimeframe ?? '4h').toUpperCase()} ไม้ฝึกซ้อม`,
      entryNote: `[SIM ฝึกซ้อม] จำลองเปิดไม้ ${side} BTC ที่ $${entryPrice} (ไม่ใช้เงิน ไม่ส่งออเดอร์)`,
    });

    this.pushLog(
      'TURTLE_H4',
      'SIGNAL',
      `[SIM ฝึกซ้อม] เปิดไม้จำลอง ${side} BTC ที่ $${entryPrice} (ไม่ใช้เงิน ไม่ส่งออเดอร์)`,
      `[SIM] Opened simulated ${side} BTC @ $${entryPrice}`,
    );

    return pos;
  }

  async runHistoricalReplay(days = 180): Promise<BtcReplayResult & { expectancyCi: ExpectancyCi }> {
    const account = await this.trading.ensureAccount();
    const tf: '1h' | '4h' = account.strategyTimeframe === '1h' ? '1h' : '4h';
    const safeDays = Math.min(Math.max(days, 30), 365);

    const [bars, d1Bars] = await Promise.all([
      this.market.getHistoricalBars(tf, safeDays),
      this.market.getHistoricalBars('1d', safeDays + 80),
    ]);

    if (bars.length < 40) {
      throw new BadRequestException(`ไม่สามารถดึงข้อมูลแท่งเทียน ${this.tfLabelTh(tf)} ย้อนหลังจาก Binance ได้ในขณะนี้`);
    }

    const result = runBtcHistoricalReplay(bars, d1Bars, {
      timeframe: tf,
      days: safeDays,
      initialVaultThb: Number(account.initialVaultThb),
      initialBotThb: Number(account.initialBotThb),
      riskPerTradePct: Number(account.riskPerTradePct),
      skimTriggerPct: Number(account.skimTriggerPct),
      skimMode: account.skimMode,
      maxDrawdownPct: Number(account.maxDrawdownPct),
      costModel: account.costModel,
      macroGuardEnabled: account.macroGuardEnabled,
      usdThb: Number(this.market.getUsdThb()),
    });
    return { ...result, expectancyCi: computeExpectancyCi(result.trades.map((t) => t.rMultiple)) };
  }

  /** Everything the LINE daily summary (21:00 and manual) says about the bot, from the same source as /bot/status. */
  async buildDailySummaryContext(): Promise<DailySummaryBotContext> {
    const status = await this.getBotStatus();
    return {
      state: status.turtle.state,
      plainStatusTh: status.plainStatusTh,
      d1RegimeLineTh: d1RegimeLineTh(status.macro.regime, status.macro.lastClosedClose, status.macro.ema50),
      stale: status.freshness.stale,
      fields: [
        { name: 'ข้อมูลแท่ง', value: status.freshness.lineTh },
        { name: 'โหมด', value: `${this.decisions?.venue() ?? '—'} · ${status.strategyTimeframe}` },
      ],
    };
  }

  /** Manual "send summary now" from the dashboard (ignores the notifyDailySummary toggle). */
  async sendDailySummaryNow() {
    return this.trading.sendDailySummary(true, await this.buildDailySummaryContext());
  }

  async getBotStatus() {
    const account = await this.trading.ensureAccount();
    const tf: '1h' | '4h' = account.strategyTimeframe === '1h' ? '1h' : '4h';
    const ivSec = this.intervalSec(tf);
    const tfTh = this.tfLabelTh(tf);
    const tick = this.market.getLatest();
    const openLiveCount = await this.prisma.position.count({
      where: { accountId: PERSONAL_ACCOUNT_ID, status: { in: ['OPEN', 'CLOSING'] }, isSimulated: false, rule: 'TURTLE_H4' },
    });

    const nextCloseIso = this.snapshot.closedBarTime
      ? new Date((this.snapshot.closedBarTime + ivSec * 2) * 1000).toISOString()
      : null;

    // reviews#57: "WATCHING" must mean fresh bars are being evaluated. Before the first evaluation with
    // the stream disabled there is nothing to judge, so it is not reported stale.
    const streamEnabled = this.config.get<string>('MARKET_STREAM_ENABLED', 'true') !== 'false';
    const fr = this.freshnessNow(tf);
    const frLineTh = barFreshnessTh(fr, this.tfLabelTh(fr.timeframe), this.lastTfClosedBarTime, this.intervalSec(fr.timeframe));
    const dataStale = fr.stale && (streamEnabled || this.lastEvalAtMs !== null);
    const curPrice = tick ? Number(tick.price) : this.snapshot.closedBarClose;
    const hi20 = this.snapshot.donchianHigh20;
    const lo20 = this.snapshot.donchianLow20;

    const nextBkkTime = nextCloseIso
      ? new Date(nextCloseIso).toLocaleTimeString('th-TH', {
          hour: '2-digit',
          minute: '2-digit',
          timeZone: 'Asia/Bangkok',
        })
      : '—';

    const copy = buildBotStatusCopy({
      circuitBreakerTripped: account.circuitBreakerTripped,
      circuitBreakerReason: account.circuitBreakerReason,
      botEnabled: account.botEnabled,
      turtleEnabled: account.turtleEnabled,
      openLiveCount,
      maxConcurrent: MAX_CONCURRENT_TURTLE,
      costModel: account.costModel,
      macroGuardEnabled: account.macroGuardEnabled,
      regime: this.d1Macro.regime,
      ema50: this.d1Macro.ema50,
      curPrice,
      hi20,
      lo20,
      tfTh,
      nextBkkTime,
      skippedStaleSignal: this.skippedStaleSignalOnBoot,
      staleSignal: this.snapshot.signal,
    });
    // reviews#57: stale bars override every state except the circuit breaker (WATCHING must mean fresh).
    const turtleState: BotUiState = dataStale && copy.state !== 'CIRCUIT_BREAKER' ? 'STALE_DATA' : copy.state;
    const plainStatusTh = turtleState === 'STALE_DATA'
      ? `⚠️ ข้อมูลแท่งค้าง — ${frLineTh}${openLiveCount > 0 ? ` · ยังถือไม้อยู่ ${openLiveCount} ไม้` : ''}${fr.reasons.includes('TF_BAR_STALE') || fr.reasons.includes('NO_BARS') ? ' · บอทไม่ได้ประเมินแท่งใหม่' : ''}${fr.reasons.includes('D1_BAR_STALE') ? ' · เทรนด์ D1 คำนวณจากแท่งวันที่ค้าง' : ''} — ดู /api/health และ log`
      : copy.plainStatusTh;

    const distToLongPct =
      curPrice && hi20 ? Number((((hi20 - curPrice) / curPrice) * 100).toFixed(2)) : null;
    // Spot cannot open SHORT at all: never show a "distance to SHORT" there (reviews#38).
    const distToShortPct =
      copy.canShort && curPrice && lo20 ? Number((((curPrice - lo20) / curPrice) * 100).toFixed(2)) : null;

    return {
      symbol: 'BTCUSDT',
      strategyTimeframe: tf,
      strategyName: `BTC Turtle ${tf.toUpperCase()} (Donchian 20/10) + D1 EMA50 Macro`,
      botEnabled: account.botEnabled,
      turtleEnabled: account.turtleEnabled,
      macroGuardEnabled: account.macroGuardEnabled,
      costModel: account.costModel,
      canShort: copy.canShort,
      circuitBreakerTripped: account.circuitBreakerTripped,
      hasBook: tick?.hasBook ?? false,
      spreadBps: tick?.spreadBps ?? null,
      plainStatusTh,
      freshness: {
        status: dataStale ? fr.status : fr.stale ? 'disabled' : fr.status,
        stale: dataStale,
        reasons: dataStale ? fr.reasons : [],
        lastClosedBarOpenAt: fr.tfBar.barOpenTime,
        lastClosedBarAgeSec: fr.tfBar.closedAgeSec,
        maxAgeSec: fr.tfBar.maxAgeSec,
        d1LastClosedBarOpenAt: fr.d1Bar.barOpenTime,
        d1LastClosedBarAgeSec: fr.d1Bar.closedAgeSec,
        lastEvalAgeSec: fr.lastEvalAgeSec,
        lineTh: fr.stale && !dataStale ? 'ไม่ได้รับข้อมูลตลาด (ปิดสตรีม)' : frLineTh,
      },
      macro: this.d1Macro,
      turtle: {
        state: turtleState,
        timeframe: tf,
        openLivePositions: openLiveCount,
        maxConcurrent: MAX_CONCURRENT_TURTLE,
        donchianHigh20: hi20,
        donchianLow20: lo20,
        donchianHigh10: this.snapshot.donchianHigh10,
        donchianLow10: this.snapshot.donchianLow10,
        distToLongPct,
        distToShortPct,
        distToEma50Pct: copy.distToEma50Pct,
        idleReasonTh: copy.idleReasonTh,
        atr14: this.snapshot.atr14,
        initialSlDistanceUsd:
          this.snapshot.atr14 !== null ? Number((TURTLE_SL_ATR_MULT * this.snapshot.atr14).toFixed(2)) : null,
        lastClosedBarTime: this.snapshot.closedBarTime
          ? new Date(this.snapshot.closedBarTime * 1000).toISOString()
          : null,
        nextH4CloseAt: nextCloseIso,
        signal: this.snapshot.signal,
        skippedStaleSignalOnBoot: this.skippedStaleSignalOnBoot,
        blockedByMacro: this.snapshot.blockedByMacro,
        // While idle by design, the formula's "waiting for breakout" text is misleading: say what the bot will do.
        reasonTh: copy.idleNoteTh
          ? `${copy.idleNoteTh}${this.snapshot.blockedByMacro ? ` · ${this.snapshot.reasonTh}` : ''}`
          : this.snapshot.reasonTh,
      },
      r1: {
        state: turtleState,
        buyLevel: hi20,
        sellLevel: lo20,
      },
      logs: this.logs.slice(0, 25),
    };
  }
}

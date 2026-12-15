import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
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
  private reconcileTickCounter = 0;
  private dailySummarySentDate: string | null = null;
  private dailySummaryRetryUntil = 0;
  private readonly logs: BotDecisionLog[] = [];

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly market: MarketService,
    private readonly trading: TradingService,
    private readonly events: EventEmitter2,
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
      if (Math.floor(Date.now() / 1000) >= nextCloseSec && !this.refreshing) {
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

      await this.maybeSendDailySummary();

      // reviews#63: mark-to-market drawdown check every loop, before any entry decision of this tick.
      try {
        await this.trading.evaluateMarkToMarketDrawdown();
      } catch (err) {
        this.logger.warn(`Mark-to-market drawdown check failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      this.reconcileTickCounter += 1;
      if (this.reconcileTickCounter >= 5) {
        this.reconcileTickCounter = 0;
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

      this.skippedStaleSignalOnBoot = false;
      const handled = await this.tryExecuteTurtleEntry(tf, barTime);
      const barAgeSec = Math.floor(Date.now() / 1000) - (barTime + ivSec);
      if (handled || barAgeSec > 15 * 60) {
        this.lastProcessedBarTime = barTime;
      }
    } catch (err) {
      this.logger.warn(`refreshAndEvaluate failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.refreshing = false;
    }
  }

  async tryExecuteTurtleEntry(tf: '1h' | '4h', barTime: number): Promise<boolean> {
    const account = await this.trading.ensureAccount();
    if (!account.botEnabled || !account.turtleEnabled || account.circuitBreakerTripped) return true;

    const signal = this.snapshot.signal;
    const atr = this.snapshot.atr14;
    if (!signal || !atr || atr <= 0) return true;

    const tick = this.market.getLatest();
    if (!tick || !tick.hasBook) {
      this.pushLog(
        'TURTLE_H4',
        'WARN',
        `พบสัญญาณ ${signal} แต่ยังไม่ได้รับราคา Bid/Ask สดจาก Binance — ข้ามรอบนี้เพื่อความปลอดภัย`,
        `Skipped ${signal} signal: live order book (hasBook) unavailable`,
      );
      return false;
    }

    if (tick.updatedAt) {
      const tickTs = Date.parse(tick.updatedAt);
      if (!Number.isFinite(tickTs) || Date.now() - tickTs > 15_000) {
        this.pushLog(
          'TURTLE_H4',
          'WARN',
          `ราคาจาก Binance ค้างเกิน 15 วินาที — รอลองใหม่รอบถัดไปเพื่อความปลอดภัย`,
          `Skipped ${signal} temporarily: stale Binance tick (>15s)`,
        );
        return false;
      }
    }

    if (Number(tick.spreadBps) > MAX_ALLOWED_SPREAD_BPS) {
      this.pushLog(
        'TURTLE_H4',
        'WARN',
        `ส่วนต่างราคาซื้อ-ขาย (Spread) กว้างผิดปกติ (${tick.spreadBps} bps) — ข้ามสัญญาณ ${signal}`,
        `Skipped ${signal}: abnormal BTC spread ${tick.spreadBps} bps`,
      );
      return false;
    }

    const claimKey = `${TURTLE_BAR_KEY_PREFIX}${tf}:bar:${barTime}`;
    const claimed = await this.redis.acquireOnceKey(claimKey, 12 * 3600);
    if (!claimed) {
      return typeof this.redis.isReady === 'function' ? this.redis.isReady() : true;
    }

    const entryPrice = fmtUsd(signal === 'LONG' ? tick.bestAsk : tick.bestBid);
    const signalPriceUsd =
      this.snapshot.closedBarClose !== null ? fmtUsd(this.snapshot.closedBarClose) : entryPrice;
    const slDist = Number((TURTLE_SL_ATR_MULT * atr).toFixed(2));
    const tfTag = tf === '1h' ? '1H Fast' : '4H Steady';

    let opened: Awaited<ReturnType<TradingService['openBotPosition']>>;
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
      if (!(err instanceof ConflictException)) {
        await this.redis.releaseKey(claimKey);
      }
      this.pushLog(
        'TURTLE_H4',
        'WARN',
        `เปิดไม้ ${signal} ไม่สำเร็จ (${err instanceof Error ? err.message : String(err)})`,
        `Failed to open ${signal}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }

    if (opened) {
      this.pushLog(
        'TURTLE_H4',
        'SIGNAL',
        `เปิดไม้บอท [${getVenueLabel(opened.venue).labelTh}] (${tfTag}) ${signal} BTCUSDT ที่ $${entryPrice} (SL ห่าง $${slDist} · ออกด้วย Donchian 10)`,
        `Opened LIVE ${tfTag} ${signal} BTCUSDT @ $${entryPrice} (SL dist $${slDist})`,
      );
    }
    return true;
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

  /** Bot state + D1 regime for the LINE daily summary, from the same copy builder as /bot/status. */
  async buildDailySummaryContext(): Promise<DailySummaryBotContext> {
    const status = await this.getBotStatus();
    return {
      state: status.turtle.state,
      plainStatusTh: status.plainStatusTh,
      d1RegimeLineTh: d1RegimeLineTh(status.macro.regime, status.macro.lastClosedClose, status.macro.ema50),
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
    const turtleState = copy.state;
    const plainStatusTh = copy.plainStatusTh;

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

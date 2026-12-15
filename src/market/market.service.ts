import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { MarketSession } from '@prisma/client';
import Decimal from 'decimal.js';
import WebSocket from 'ws';
import {
  calculateBtcThbPrice,
  classifyBangkokSession,
  PRIMARY_SYMBOL,
  SupportedInterval,
} from '../config/assets.config';
import { RedisService } from '../redis/redis.service';
import {
  CandleBar,
  computeDonchianChannel,
  computeEMA,
  computeRSI,
  LinePoint,
} from './indicators';

/** Last good USD/THB rate and the time it was fetched, kept across restarts (reviews#70). */
export const FX_CACHE_KEY = 'market:fx:usdthb';
const FX_CACHE_TTL_SEC = 7 * 24 * 3600;
const FX_REFRESH_MS = 10 * 60_000;
/** Boot waits at most this long for the first FX fetch. */
const FX_BOOT_TIMEOUT_MS = 3_000;
/** While no rate was ever fetched (fresh boot, FX API down), retry this often instead of every 10 min. */
const FX_UNKNOWN_RETRY_MS = 60_000;

export const BTC_TICK_EVENT = 'btc.tick';
export const BTC_WS_RECONNECTED_EVENT = 'btc.ws.reconnected';
export const BTC_KLINE_CLOSED_EVENT = 'btc.kline.closed';

export class KlineFetchError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'KlineFetchError';
    this.status = status;
  }
}

export interface BtcKlineClosedEvent {
  symbol: string;
  interval: '1h' | '4h';
  openTimeSec: number;
  closePrice: string;
  closedAtMs: number;
}

export interface BtcTick {
  symbol: string;
  price: string;
  bestBid: string;
  bestAsk: string;
  spreadUsd: string;
  spreadBps: string;
  /**
   * True once a real order-book quote (bookTicker) has arrived on the current connection.
   * Before that, bestBid/bestAsk are only the last trade price, so nothing may be filled on them.
   */
  hasBook: boolean;
  open24h: string;
  high24h: string;
  low24h: string;
  volume24hQuote: string;
  changePct24h: string;
  usdThb: string;
  btcThbPrice: string;
  session: MarketSession;
  updatedAt: string;
}

export interface ChartDataPayload {
  symbol: string;
  interval: SupportedInterval;
  bars: CandleBar[];
  ema20: LinePoint[];
  ema50: LinePoint[];
  donchian20Upper: LinePoint[];
  donchian20Lower: LinePoint[];
  donchian10Upper: LinePoint[];
  donchian10Lower: LinePoint[];
  rsi14: LinePoint[];
  latestRsi: number | null;
}

interface BinanceMiniTicker {
  s: string;
  c: string;
  o: string;
  h: string;
  l: string;
  q: string;
}

interface BinanceBookTicker {
  s: string;
  b: string;
  a: string;
}

interface BinanceKlinePayload {
  k?: {
    t: number; // open time ms
    i: string; // interval e.g. '1h' | '4h'
    c: string; // close price
    x: boolean; // is this kline closed?
  };
}

interface BinanceCombinedFrame {
  stream?: string;
  data?: BinanceMiniTicker | BinanceBookTicker | BinanceKlinePayload;
}

@Injectable()
export class MarketService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MarketService.name);
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private fxTimer: NodeJS.Timeout | null = null;
  private fxRetryTimer: NodeJS.Timeout | null = null;
  private wsWatchdogTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private reconnectAttempt = 0;
  private connected = false;
  private hasConnectedOnce = false;
  private lastDataAt = 0;
  private lastPongAt = 0;

  private usdThb = '33.90';
  private fxUpdatedAt: string | null = null;
  private bestBid: string | null = null;
  private bestAsk: string | null = null;
  private latestTick: BtcTick | null = null;
  private readonly klineCache = new Map<string, { expiresAt: number; payload: ChartDataPayload }>();
  private readonly rawKlineCache = new Map<string, { expiresAt: number; bars: CandleBar[] }>();

  constructor(
    private readonly config: ConfigService,
    private readonly events: EventEmitter2,
    @Optional() private readonly redis?: RedisService,
  ) {}

  async onModuleInit(): Promise<void> {
    const enabled = this.config.get<string>('MARKET_STREAM_ENABLED', 'true') !== 'false';
    if (!enabled) return;

    await this.primeUsdThb();
    this.fxTimer = setInterval(() => void this.refreshUsdThb(), FX_REFRESH_MS);
    this.wsWatchdogTimer = setInterval(() => this.checkWsHealth(), 15_000);
    this.connect();
  }

  /**
   * reviews#70: new live entries are refused while FX is stale, and a fresh process used to start with
   * no FX timestamp at all (blocked until the first 10-min fetch). Boot now waits up to
   * FX_BOOT_TIMEOUT_MS for one fresh fetch; if no rate is known at all, it keeps retrying every
   * FX_UNKNOWN_RETRY_MS until one arrives. The last good rate is restored in onApplicationBootstrap.
   */
  async primeUsdThb(): Promise<void> {
    const ok = await this.refreshUsdThb(FX_BOOT_TIMEOUT_MS);
    if (!ok) this.scheduleUnknownFxRetry();
  }

  /**
   * Restores the last good rate with the time it was really fetched (so the staleness gate stays
   * honest) when the boot fetch failed. Runs at bootstrap, not in onModuleInit: MarketModule sits
   * deeper than RedisModule (TradingModule imports it), so its onModuleInit runs before Redis has
   * connected and a read there would only see the empty in-memory fallback.
   */
  async onApplicationBootstrap(): Promise<void> {
    if (this.config.get<string>('MARKET_STREAM_ENABLED', 'true') === 'false') return;
    await this.restorePersistedUsdThb();
  }

  private scheduleUnknownFxRetry(): void {
    if (this.shuttingDown || this.fxRetryTimer || this.fxUpdatedAt) return;
    this.fxRetryTimer = setTimeout(() => void this.retryUnknownFx(), FX_UNKNOWN_RETRY_MS);
  }

  private async retryUnknownFx(): Promise<void> {
    this.fxRetryTimer = null;
    if (this.shuttingDown || this.fxUpdatedAt) return;
    await this.refreshUsdThb();
    this.scheduleUnknownFxRetry();
  }

  private async restorePersistedUsdThb(): Promise<void> {
    if (!this.redis || this.fxUpdatedAt) return;
    try {
      const saved = await this.redis.getJson<{ rate?: string; fetchedAt?: string }>(FX_CACHE_KEY);
      const rate = Number(saved?.rate);
      const ts = Date.parse(saved?.fetchedAt ?? '');
      if (!(rate > 10) || !Number.isFinite(ts) || ts > Date.now()) return;
      this.usdThb = rate.toFixed(2);
      this.fxUpdatedAt = new Date(ts).toISOString();
      this.logger.log(`Restored USD/THB ${this.usdThb} fetched at ${this.fxUpdatedAt}`);
    } catch (err) {
      this.logger.warn(`Could not restore the last USD/THB rate: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  onModuleDestroy(): void {
    this.shuttingDown = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.fxTimer) clearInterval(this.fxTimer);
    if (this.fxRetryTimer) clearTimeout(this.fxRetryTimer);
    if (this.wsWatchdogTimer) clearInterval(this.wsWatchdogTimer);
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.terminate();
      this.ws = null;
    }
    this.connected = false;
  }

  getLatest(): BtcTick | null {
    return this.latestTick;
  }

  getUsdThb(): string {
    return this.usdThb;
  }

  getFxUpdatedAt(): string | null {
    return this.fxUpdatedAt;
  }

  isFxStale(maxAgeMs = 24 * 3600_000): boolean {
    if (!this.fxUpdatedAt) return true;
    const ts = Date.parse(this.fxUpdatedAt);
    return !Number.isFinite(ts) || Date.now() - ts > maxAgeMs;
  }

  isConnected(): boolean {
    return this.connected;
  }

  isFeedHealthy(maxStaleMs = 60_000): boolean {
    return this.connected && this.lastDataAt > 0 && Date.now() - this.lastDataAt <= maxStaleMs;
  }

  getLastTickAgeSec(): number | null {
    return this.lastDataAt > 0 ? Math.floor((Date.now() - this.lastDataAt) / 1000) : null;
  }

  /**
   * Fetches 1m candles across `[startTimeMs, endTimeMs]` with pagination (`limit=1000`)
   * and bounded retries. Throws `KlineFetchError` on failure (never returns `[]` silently).
   */
  async get1mKlinesSince(
    startTimeMs: number,
    endTimeMs = Date.now(),
    maxPages = 20,
  ): Promise<CandleBar[]> {
    const start = Math.max(0, Math.floor(startTimeMs));
    const end = Math.max(start, Math.floor(endTimeMs));
    const all: CandleBar[] = [];
    let cursor = start;
    let pages = 0;

    while (cursor <= end && pages < maxPages) {
      pages++;
      const batch = await this.fetch1mKlinePageWithRetry(cursor, end);
      if (batch.length === 0) break;

      for (const bar of batch) {
        if (all.length === 0 || bar.time > all[all.length - 1].time) {
          all.push(bar);
        }
      }

      if (batch.length < 1000) break;
      const lastOpenMs = batch[batch.length - 1].time * 1000;
      const nextCursor = lastOpenMs + 60_000;
      if (nextCursor <= cursor) break;
      cursor = nextCursor;
    }

    if (pages >= maxPages && cursor <= end && all.length > 0 && all[all.length - 1].time * 1000 + 60_000 <= end) {
      throw new KlineFetchError(
        `get1mKlinesSince exceeded maxPages (${maxPages}) before reaching endTimeMs=${end}`,
      );
    }

    return all;
  }

  private async fetch1mKlinePageWithRetry(startTimeMs: number, endTimeMs: number): Promise<CandleBar[]> {
    const backoffsMs = [500, 1500];
    let lastErr: unknown;

    for (let attempt = 0; attempt <= backoffsMs.length; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      try {
        const qs = new URLSearchParams({
          symbol: PRIMARY_SYMBOL,
          interval: '1m',
          startTime: String(startTimeMs),
          endTime: String(endTimeMs),
          limit: '1000',
        });
        const res = await fetch(`https://api.binance.com/api/v3/klines?${qs.toString()}`, {
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new KlineFetchError(`get1mKlinesSince HTTP ${res.status}`, res.status);
        }
        const raw = (await res.json()) as Array<[number, string, string, string, string, string]>;
        if (!Array.isArray(raw)) {
          throw new KlineFetchError('get1mKlinesSince returned non-array payload');
        }
        return raw.map((k) => ({
          time: Math.floor(k[0] / 1000),
          open: Number(k[1]),
          high: Number(k[2]),
          low: Number(k[3]),
          close: Number(k[4]),
          volume: Number(k[5]),
        }));
      } catch (err) {
        lastErr = err;
        // Never retry deterministic 4xx client errors (except 429)
        if (
          err instanceof KlineFetchError &&
          err.status !== undefined &&
          err.status >= 400 &&
          err.status < 500 &&
          err.status !== 429
        ) {
          throw err;
        }
        if (attempt < backoffsMs.length) {
          await new Promise((r) => setTimeout(r, backoffsMs[attempt]));
        }
      } finally {
        clearTimeout(timer);
      }
    }

    const reason = lastErr instanceof Error ? lastErr.message : String(lastErr);
    this.logger.warn(`get1mKlinesSince failed: ${reason}`);
    throw lastErr instanceof KlineFetchError ? lastErr : new KlineFetchError(reason);
  }

  async getChartData(interval: SupportedInterval = '4h', limit = 160): Promise<ChartDataPayload> {
    const safeLimit = Math.min(Math.max(limit, 60), 250);
    const cacheKey = `${PRIMARY_SYMBOL}:${interval}:${safeLimit}`;
    const cached = this.klineCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.payload;
    }

    const emptyPayload: ChartDataPayload = {
      symbol: PRIMARY_SYMBOL,
      interval,
      bars: [],
      ema20: [],
      ema50: [],
      donchian20Upper: [],
      donchian20Lower: [],
      donchian10Upper: [],
      donchian10Lower: [],
      rsi14: [],
      latestRsi: null,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const url = `https://api.binance.com/api/v3/klines?symbol=${PRIMARY_SYMBOL}&interval=${interval}&limit=${safeLimit}`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) return cached?.payload ?? emptyPayload;

      const raw = (await res.json()) as Array<[number, string, string, string, string, string]>;
      const bars: CandleBar[] = raw.map((k) => ({
        time: Math.floor(k[0] / 1000),
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
        volume: Number(k[5]),
      }));

      const ema20 = computeEMA(bars, 20);
      const ema50 = computeEMA(bars, 50);
      const don20 = computeDonchianChannel(bars, 20);
      const don10 = computeDonchianChannel(bars, 10);
      const rsi14 = computeRSI(bars, 14);
      const latestRsi = rsi14.length > 0 ? rsi14[rsi14.length - 1].value : null;

      const payload: ChartDataPayload = {
        symbol: PRIMARY_SYMBOL,
        interval,
        bars,
        ema20,
        ema50,
        donchian20Upper: don20.upper,
        donchian20Lower: don20.lower,
        donchian10Upper: don10.upper,
        donchian10Lower: don10.lower,
        rsi14,
        latestRsi,
      };
      this.klineCache.set(cacheKey, { expiresAt: Date.now() + 15_000, payload });
      return payload;
    } catch {
      return cached?.payload ?? emptyPayload;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fetches raw OHLCV candles for deterministic strategy evaluation (1h/4h for Turtle, 1d for D1 EMA50 Macro).
   */
  async getRawKlines(interval: '1h' | '4h' | '1d', limit: number, bypassCache = false): Promise<CandleBar[]> {
    const safeLimit = Math.min(Math.max(limit, 20), 500);
    const cacheKey = `${PRIMARY_SYMBOL}:${interval}:${safeLimit}`;
    const cached = this.rawKlineCache.get(cacheKey);
    if (!bypassCache && cached && cached.expiresAt > Date.now()) {
      return cached.bars;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const url = `https://api.binance.com/api/v3/klines?symbol=${PRIMARY_SYMBOL}&interval=${interval}&limit=${safeLimit}`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        this.logger.warn(`getRawKlines(${interval}, ${safeLimit}) HTTP ${res.status} — using ${cached ? 'stale cache' : 'empty'}`);
        return cached?.bars ?? [];
      }

      const raw = (await res.json()) as Array<[number, string, string, string, string, string]>;
      const bars: CandleBar[] = raw.map((k) => ({
        time: Math.floor(k[0] / 1000),
        open: Number(k[1]),
        high: Number(k[2]),
        low: Number(k[3]),
        close: Number(k[4]),
        volume: Number(k[5]),
      }));

      const ttlMs = interval === '1d' ? 5 * 60_000 : 30_000;
      this.rawKlineCache.set(cacheKey, { expiresAt: Date.now() + ttlMs, bars });
      return bars;
    } catch (err) {
      this.logger.warn(
        `getRawKlines(${interval}, ${safeLimit}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return cached?.bars ?? [];
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fetches paginated historical 1H, 4H, or D1 candles for Replay Lab.
   */
  async getHistoricalBars(interval: '1h' | '4h' | '1d', days = 180): Promise<CandleBar[]> {
    const maxDays = interval === '1h' ? 180 : 450;
    const safeDays = Math.min(Math.max(days, 30), maxDays);
    const barsPerDay = interval === '1h' ? 24 : interval === '4h' ? 6 : 1;
    const warmupBars = interval === '1d' ? 70 : 40;
    const totalNeeded = safeDays * barsPerDay + warmupBars;

    const cacheKey = `${PRIMARY_SYMBOL}:hist:${interval}:${safeDays}`;
    const cached = this.rawKlineCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.bars;
    }

    const fetchChunk = async (limit: number, endTimeMs?: number): Promise<CandleBar[]> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const qs = new URLSearchParams({
          symbol: PRIMARY_SYMBOL,
          interval,
          limit: String(Math.min(limit, 1000)),
        });
        if (endTimeMs) qs.set('endTime', String(endTimeMs));
        const res = await fetch(`https://api.binance.com/api/v3/klines?${qs.toString()}`, {
          signal: controller.signal,
        });
        if (!res.ok) return [];
        const raw = (await res.json()) as Array<[number, string, string, string, string, string]>;
        return raw.map((k) => ({
          time: Math.floor(k[0] / 1000),
          open: Number(k[1]),
          high: Number(k[2]),
          low: Number(k[3]),
          close: Number(k[4]),
          volume: Number(k[5]),
        }));
      } catch {
        return [];
      } finally {
        clearTimeout(timer);
      }
    };

    let combined: CandleBar[] = [];
    let endMs: number | undefined = undefined;
    let remaining = totalNeeded;
    const maxPages = interval === '1h' ? 6 : 4;
    for (let page = 0; page < maxPages && remaining > 0; page++) {
      const chunk = await fetchChunk(Math.min(remaining, 1000), endMs);
      if (chunk.length === 0) break;
      combined = [...chunk, ...combined];
      remaining -= chunk.length;
      endMs = chunk[0].time * 1000 - 1;
      if (chunk.length < 1000) break;
    }

    const byTime = new Map<number, CandleBar>();
    for (const b of combined) byTime.set(b.time, b);
    const sorted = Array.from(byTime.values()).sort((a, b) => a.time - b.time);

    if (sorted.length > 0) {
      this.rawKlineCache.set(cacheKey, { expiresAt: Date.now() + 10 * 60_000, bars: sorted });
    }
    return sorted;
  }

  /** One USD/THB fetch; true when a valid rate was stored (and persisted for the next boot). */
  private async refreshUsdThb(timeoutMs = 5000): Promise<boolean> {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch('https://open.er-api.com/v6/latest/USD', { signal: controller.signal });
      if (!res.ok) {
        this.logger.warn(`FX rate fetch HTTP ${res.status} — keeping ${this.usdThb}`);
        return false;
      }
      const data = (await res.json()) as { rates?: { THB?: number } };
      if (data.rates?.THB && data.rates.THB > 10) {
        this.usdThb = data.rates.THB.toFixed(2);
        this.fxUpdatedAt = new Date().toISOString();
        if (this.redis) {
          // Best effort: setJson never throws (it falls back to memory and logs once).
          void this.redis.setJson(FX_CACHE_KEY, { rate: this.usdThb, fetchedAt: this.fxUpdatedAt }, FX_CACHE_TTL_SEC);
        }
        return true;
      }
      return false;
    } catch (err) {
      this.logger.warn(
        `FX rate fetch failed: ${err instanceof Error ? err.message : String(err)} — keeping ${this.usdThb}`,
      );
      return false;
    } finally {
      clearTimeout(t);
    }
  }

  handleWsPong(): void {
    this.lastPongAt = Date.now();
  }

  private checkWsHealth(): void {
    if (this.shuttingDown || !this.ws) return;
    if (this.ws.readyState === WebSocket.OPEN) {
      if (this.lastDataAt > 0 && Date.now() - this.lastDataAt > 45_000) {
        this.logger.warn('BTC WS stale >45s — terminating to reconnect');
        this.ws.terminate();
        return;
      }
      try {
        this.ws.ping();
      } catch {
        // Ignore ping errors on closing socket
      }
    }
  }

  private connect(): void {
    if (this.shuttingDown) return;
    const sym = PRIMARY_SYMBOL.toLowerCase();
    const url = `wss://stream.binance.com:9443/stream?streams=${sym}@miniTicker/${sym}@bookTicker/${sym}@kline_1h/${sym}@kline_4h`;
    this.logger.log(`Connecting BTC combined live feed (${PRIMARY_SYMBOL} miniTicker + bookTicker + kline 1h/4h)`);

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.on('open', () => {
      this.handleWsOpen();
    });

    ws.on('pong', () => {
      this.handleWsPong();
    });

    ws.on('message', (raw: WebSocket.RawData) => {
      this.handleBinanceStreamMessage(raw.toString());
    });

    ws.on('error', (err) => this.logger.warn(`BTC WS error: ${err.message}`));
    ws.on('close', () => {
      this.connected = false;
      this.bestBid = null;
      this.bestAsk = null;
      if (this.latestTick) this.latestTick = { ...this.latestTick, hasBook: false };
      if (this.shuttingDown) return;
      this.reconnectAttempt += 1;
      const delay = Math.min(30_000, 1_000 * Math.pow(2, Math.min(this.reconnectAttempt, 5)));
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });
  }

  private handleWsOpen(): void {
    const firstConnect = !this.hasConnectedOnce;
    this.hasConnectedOnce = true;
    this.connected = true;
    this.lastDataAt = Date.now();
    this.reconnectAttempt = 0;
    this.logger.log(firstConnect ? 'BTC live WebSocket connected' : 'BTC live WebSocket reconnected');
    this.events.emit(BTC_WS_RECONNECTED_EVENT);
  }

  /** Parses a Binance combined-stream frame and emits tick / closed-kline events. */
  handleBinanceStreamMessage(rawText: string): void {
    try {
      const frame = JSON.parse(rawText) as BinanceCombinedFrame;
      const stream = frame.stream ?? '';
      const payload = frame.data;
      if (!payload) return;

      if (stream.endsWith('@kline_1h') || stream.endsWith('@kline_4h')) {
        this.lastDataAt = Date.now();
        const k = (payload as BinanceKlinePayload).k;
        if (k?.x && (k.i === '1h' || k.i === '4h')) {
          const ev: BtcKlineClosedEvent = {
            symbol: PRIMARY_SYMBOL,
            interval: k.i,
            openTimeSec: Math.floor(k.t / 1000),
            closePrice: k.c,
            closedAtMs: Date.now(),
          };
          this.events.emit(BTC_KLINE_CLOSED_EVENT, ev);
        }
        return;
      }

      if (stream.endsWith('@bookTicker')) {
        const bk = payload as BinanceBookTicker;
        if (bk.b && bk.a) {
          this.lastDataAt = Date.now();
          this.bestBid = bk.b;
          this.bestAsk = bk.a;
          if (this.latestTick) {
            const bidDec = new Decimal(bk.b);
            const askDec = new Decimal(bk.a);
            const spread = Decimal.max(new Decimal(0), askDec.minus(bidDec));
            const bps = bidDec.gt(0) ? spread.div(bidDec).mul(10_000) : new Decimal(0);
            this.latestTick = {
              ...this.latestTick,
              bestBid: bk.b,
              bestAsk: bk.a,
              spreadUsd: spread.toFixed(2),
              spreadBps: bps.toFixed(2),
              hasBook: true,
            };
          }
        }
        return;
      }

      const d = payload as BinanceMiniTicker;
      if (!d?.c) return;
      this.lastDataAt = Date.now();
      const open = new Decimal(d.o || '0');
      const close = new Decimal(d.c);
      const pct = open.gt(0) ? close.minus(open).div(open).mul(100).toFixed(2) : '0.00';

      const bid = this.bestBid ?? d.c;
      const ask = this.bestAsk ?? d.c;
      const bidDec = new Decimal(bid);
      const spread = Decimal.max(new Decimal(0), new Decimal(ask).minus(bidDec));
      const bps = bidDec.gt(0) ? spread.div(bidDec).mul(10_000) : new Decimal(0);

      const tick: BtcTick = {
        symbol: PRIMARY_SYMBOL,
        price: d.c,
        bestBid: bid,
        bestAsk: ask,
        spreadUsd: spread.toFixed(2),
        spreadBps: bps.toFixed(2),
        hasBook: this.bestBid !== null && this.bestAsk !== null,
        open24h: d.o,
        high24h: d.h,
        low24h: d.l,
        volume24hQuote: d.q,
        changePct24h: pct,
        usdThb: this.usdThb,
        btcThbPrice: calculateBtcThbPrice(d.c, this.usdThb),
        session: classifyBangkokSession(new Date()),
        updatedAt: new Date().toISOString(),
      };

      this.latestTick = tick;
      this.events.emit(BTC_TICK_EVENT, tick);
    } catch {
      // Ignore malformed frame
    }
  }
}

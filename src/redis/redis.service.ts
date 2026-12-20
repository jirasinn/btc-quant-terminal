import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

/** ERROR: strict locks and the claim could not be decided (Redis down, or SET failed). Never a claim. */
export type OnceClaim = 'ACQUIRED' | 'ALREADY_CLAIMED' | 'ERROR';

/**
 * Redis is used only for coordination state that is safe to lose or rebuild:
 *  - one-time claims (daily-summary dedupe / retry back-off)
 *  - the bot's per-day R1/R3 state (which levels/slots were already used today)
 *
 * It is NOT on the money path: balances and position closes are protected by PostgreSQL row
 * locks, so a Redis outage can never block a stop-loss or corrupt a balance.
 *
 * The client reconnects on its own (ioredis retryStrategy). While it is not `ready`, commands are
 * rejected immediately (no offline queue) and each method applies its documented fallback.
 */
@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;
  /** STRICT_REDIS_LOCKS=true: one-time claims fail closed (return false) while Redis is down. */
  private readonly strictLocks: boolean;
  private readonly memoryStore = new Map<string, { value: string; expiresAt: number }>();
  private warnedFallback = false;

  constructor(private readonly config: ConfigService) {
    this.strictLocks = this.config.get<string>('STRICT_REDIS_LOCKS', 'false') === 'true';
  }

  async onModuleInit(): Promise<void> {
    const url = this.config.get<string>('REDIS_URL');
    if (!url) {
      this.logger.warn('REDIS_URL not set — coordination state is in-memory (single process only)');
      return;
    }

    const client = new Redis(url, {
      connectTimeout: 3000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      // Keep retrying forever with a capped back-off; a Redis restart heals without an app restart
      retryStrategy: (attempt) => Math.min(attempt * 500, 5000),
    });
    client.on('ready', () => {
      this.warnedFallback = false;
      this.logger.log('Redis ready');
    });
    client.on('end', () => this.logger.warn('Redis connection ended'));
    client.on('error', (err) => this.logger.debug(`Redis error: ${err.message}`));
    this.client = client;

    const ready = await this.waitUntilReady(3000);
    if (!ready) {
      this.logger.warn(
        `Redis not reachable yet — will keep reconnecting (${this.strictLocks ? 'one-time claims fail closed' : 'in-memory fallback'} meanwhile)`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }

  /** True when commands can be sent to Redis right now. */
  isReady(): boolean {
    return this.client?.status === 'ready';
  }

  getMode(): 'redis' | 'memory' {
    return this.isReady() ? 'redis' : 'memory';
  }

  /**
   * Atomic one-time claim (SET key 1 EX ttl NX). Returns true for exactly one caller per TTL.
   * Redis down: strict mode → false (fail closed); otherwise an in-process claim.
   */
  async acquireOnceKey(key: string, ttlSeconds = 129_600): Promise<boolean> {
    return (await this.claimOnce(key, ttlSeconds)) === 'ACQUIRED';
  }

  /** acquireOnceKey that tells "someone else holds it" apart from "could not ask Redis" (reviews#85). */
  async claimOnce(key: string, ttlSeconds = 129_600): Promise<OnceClaim> {
    if (this.isReady()) {
      try {
        const res = await this.client!.set(key, '1', 'EX', ttlSeconds, 'NX');
        return res === 'OK' ? 'ACQUIRED' : 'ALREADY_CLAIMED';
      } catch (err) {
        if (this.strictLocks) {
          this.logger.warn(`Redis SET failed for one-time claim ${key}: ${err instanceof Error ? err.message : String(err)}`);
          return 'ERROR';
        }
        this.noteFallback(err);
      }
    } else if (this.strictLocks) {
      return 'ERROR';
    }

    const now = Date.now();
    const item = this.memoryStore.get(key);
    if (item && item.expiresAt > now) return 'ALREADY_CLAIMED';
    this.memoryStore.set(key, { value: '1', expiresAt: now + ttlSeconds * 1000 });
    return 'ACQUIRED';
  }

  /** Whether a key is currently set (Redis, or the in-memory fallback when Redis is down). */
  async hasKey(key: string): Promise<boolean> {
    if (this.isReady()) {
      try {
        return (await this.client!.exists(key)) === 1;
      } catch (err) {
        this.noteFallback(err);
      }
    }
    const item = this.memoryStore.get(key);
    return Boolean(item && item.expiresAt > Date.now());
  }

  async releaseKey(key: string): Promise<void> {
    this.memoryStore.delete(key);
    if (!this.isReady()) return;
    try {
      await this.client!.del(key);
    } catch {
      // Best effort: the key also carries a TTL
    }
  }

  async getJson<T>(key: string): Promise<T | null> {
    if (this.isReady()) {
      try {
        const raw = await this.client!.get(key);
        if (raw) return JSON.parse(raw) as T;
        // Not in Redis (e.g. it restarted empty): fall through to this process's mirror
      } catch (err) {
        this.noteFallback(err);
      }
    }
    const item = this.memoryStore.get(key);
    if (!item || item.expiresAt <= Date.now()) {
      this.memoryStore.delete(key);
      return null;
    }
    try {
      return JSON.parse(item.value) as T;
    } catch {
      return null;
    }
  }

  /**
   * Stores JSON with a TTL. When Redis is down the value is kept in memory only, which does NOT
   * survive a process restart — this is logged once per outage so it is never silent.
   */
  async setJson(key: string, value: unknown, ttlSeconds = 129_600): Promise<void> {
    const serialized = JSON.stringify(value);
    const expiresAt = Date.now() + ttlSeconds * 1000;
    // Always mirror in memory so a later Redis blip still reads the latest value in this process
    this.memoryStore.set(key, { value: serialized, expiresAt });
    if (this.isReady()) {
      try {
        await this.client!.set(key, serialized, 'EX', ttlSeconds);
        return;
      } catch (err) {
        this.noteFallback(err);
        return;
      }
    }
    this.noteFallback(null);
  }

  private noteFallback(err: unknown): void {
    if (this.warnedFallback) return;
    this.warnedFallback = true;
    const reason = err instanceof Error ? err.message : 'not connected';
    this.logger.warn(
      `Redis unavailable (${reason}) — using in-memory state; bot day-state will not survive a restart until Redis is back`,
    );
  }

  private waitUntilReady(timeoutMs: number): Promise<boolean> {
    const client = this.client;
    if (!client) return Promise.resolve(false);
    if (client.status === 'ready') return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        client.off('ready', onReady);
        resolve(false);
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve(true);
      };
      client.once('ready', onReady);
    });
  }
}

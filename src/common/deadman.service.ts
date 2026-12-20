import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const DEADMAN_TIMEOUT_MS = 5_000;
export type DeadmanSignal = 'success' | 'fail';

/**
 * reviews#59: optional off-box dead-man switch (healthchecks.io-style push URL in DEADMAN_PING_URL).
 * The bot calls ping('success') only when it evaluated a fresh closed bar and advanced its watermark,
 * and ping('fail') once when its data goes stale; the external service alerts the owner when the
 * success pings stop (VPS down, Docker hung, loop stuck) or a fail arrives.
 *
 * - The request is a bare GET: no body, no query, no headers, so no account data leaves the box.
 * - The URL path is the credential (anyone holding it can silence the alarm): logs show the host only.
 * - Short timeout; never throws; callers must not await it on the tick path.
 */
@Injectable()
export class DeadmanService {
  private readonly logger = new Logger(DeadmanService.name);
  private readonly url: URL | null;

  constructor(@Optional() config?: ConfigService) {
    const raw = (config?.get<string>('DEADMAN_PING_URL') ?? '').trim();
    this.url = this.parse(raw);
  }

  isEnabled(): boolean {
    return this.url !== null;
  }

  /** Resolves true when the monitor answered 2xx; false when disabled or on any failure. Never rejects. */
  ping(signal: DeadmanSignal): Promise<boolean> {
    const base = this.url;
    if (!base) return Promise.resolve(false);
    const target = new URL(base.toString());
    if (signal === 'fail') target.pathname = `${target.pathname.replace(/\/+$/, '')}/fail`;
    return this.send(target, signal).catch((err: unknown) => {
      this.logger.warn(
        `Dead-man ${signal} ping to ${base.host} failed: ${err instanceof Error ? err.name : 'error'}`,
      );
      return false;
    });
  }

  private async send(target: URL, signal: DeadmanSignal): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEADMAN_TIMEOUT_MS);
    try {
      const res = await fetch(target.toString(), { method: 'GET', signal: controller.signal });
      await res.text();
      if (!res.ok) {
        this.logger.warn(`Dead-man ${signal} ping to ${target.host} answered HTTP ${res.status}`);
        return false;
      }
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  private parse(raw: string): URL | null {
    if (!raw) return null;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      this.logger.error('DEADMAN_PING_URL is not a valid URL: dead-man ping disabled');
      return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      this.logger.error(`DEADMAN_PING_URL must be http(s), got ${url.protocol}: dead-man ping disabled`);
      return null;
    }
    this.logger.log(`Dead-man ping enabled (${url.host})`);
    return url;
  }
}

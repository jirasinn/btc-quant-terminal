import { Injectable } from '@nestjs/common';
import { assessFreshness, FreshnessInput, FreshnessReport } from './freshness';

/**
 * Shared holder between the bot loop (writer) and /api/health (reader), reviews#57.
 * The bot publishes the bar times it evaluated; health ages them at request time, so a loop that
 * stopped publishing turns stale on its own (nothing has to run for health to notice).
 */
@Injectable()
export class FreshnessService {
  private readonly startedAtMs = Date.now();
  private latest: Omit<FreshnessInput, 'startedAtMs'> | null = null;

  publish(input: Omit<FreshnessInput, 'startedAtMs'>): void {
    this.latest = { ...input };
  }

  report(nowMs = Date.now()): FreshnessReport {
    const input = this.latest ?? { timeframe: '4h', tfClosedBarOpenSec: null, d1ClosedBarOpenSec: null, lastEvalAtMs: null };
    return assessFreshness({ ...input, startedAtMs: this.startedAtMs }, nowMs);
  }
}

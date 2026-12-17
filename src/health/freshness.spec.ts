import { assessFreshness, BAR_STALE_GRACE_SEC, BOOT_WARMUP_SEC, EVAL_STALL_SEC, lastClosedBarOpenSec } from './freshness';
import { FreshnessService } from './freshness.service';

const H4 = 4 * 3600;
const D1 = 86_400;
const NOW_MS = Date.UTC(2026, 11, 4, 12, 0, 0);
const NOW = NOW_MS / 1000;

/** Input whose tf/D1 bars closed `tfAge` / `d1Age` seconds before NOW. */
function input(tfAge: number | null, d1Age: number | null = 60, extra: Record<string, unknown> = {}) {
  return {
    timeframe: '4h' as const,
    tfClosedBarOpenSec: tfAge === null ? null : NOW - tfAge - H4,
    d1ClosedBarOpenSec: d1Age === null ? null : NOW - d1Age - D1,
    lastEvalAtMs: NOW_MS - 30_000,
    startedAtMs: NOW_MS - 3600_000,
    ...extra,
  };
}

describe('assessFreshness: stale when a bar closed more than interval + 15 min ago (reviews#57)', () => {
  it('4h bar exactly at interval + 15 min is fresh; one second later it is stale (boundary)', () => {
    const atLimit = assessFreshness(input(H4 + BAR_STALE_GRACE_SEC), NOW_MS);
    expect(atLimit.tfBar.maxAgeSec).toBe(H4 + 15 * 60);
    expect(atLimit.tfBar.stale).toBe(false);
    expect(atLimit.status).toBe('fresh');

    const over = assessFreshness(input(H4 + BAR_STALE_GRACE_SEC + 1), NOW_MS);
    expect(over.tfBar.stale).toBe(true);
    expect(over.stale).toBe(true);
    expect(over.status).toBe('stale');
    expect(over.reasons).toEqual(['TF_BAR_STALE']);
  });

  it('1h timeframe uses a 1h interval (stale after 1h15m, not 4h15m)', () => {
    const r = assessFreshness(input(3600 + 15 * 60 + 1, 60, { timeframe: '1h', tfClosedBarOpenSec: NOW - (3600 + 15 * 60 + 1) - 3600 }), NOW_MS);
    expect(r.tfBar.maxAgeSec).toBe(3600 + 15 * 60);
    expect(r.reasons).toContain('TF_BAR_STALE');
  });

  it('D1 macro bar older than 1 day + 15 min is stale even when the 4h bar is fresh', () => {
    const fresh = assessFreshness(input(120, D1 + BAR_STALE_GRACE_SEC), NOW_MS);
    expect(fresh.stale).toBe(false);
    const r = assessFreshness(input(120, D1 + BAR_STALE_GRACE_SEC + 1), NOW_MS);
    expect(r.d1Bar.stale).toBe(true);
    expect(r.reasons).toEqual(['D1_BAR_STALE']);
  });

  it('no bars yet: warming inside the boot window, stale (NO_BARS) after it', () => {
    const boot = assessFreshness(input(null, null, { lastEvalAtMs: null, startedAtMs: NOW_MS - (BOOT_WARMUP_SEC - 1) * 1000 }), NOW_MS);
    expect(boot.status).toBe('warming');
    expect(boot.stale).toBe(false);
    const late = assessFreshness(input(null, null, { lastEvalAtMs: null, startedAtMs: NOW_MS - (BOOT_WARMUP_SEC + 1) * 1000 }), NOW_MS);
    expect(late.status).toBe('stale');
    expect(late.reasons).toContain('NO_BARS');
  });

  it('evaluation loop stalled: last evaluation older than the stall limit is stale even with recent bars', () => {
    const ok = assessFreshness(input(120, 60, { lastEvalAtMs: NOW_MS - EVAL_STALL_SEC * 1000 }), NOW_MS);
    expect(ok.stale).toBe(false);
    const r = assessFreshness(input(120, 60, { lastEvalAtMs: NOW_MS - (EVAL_STALL_SEC + 1) * 1000 }), NOW_MS);
    expect(r.reasons).toEqual(['EVAL_STALLED']);
    expect(r.lastEvalAgeSec).toBe(EVAL_STALL_SEC + 1);
  });

  it('lastClosedBarOpenSec ignores the still-forming bar', () => {
    const bars = [0, 1, 2].map((i) => ({ time: NOW - (3 - i) * H4 + 60, open: 1, high: 1, low: 1, close: 1, volume: 1 }));
    // last element opened 4h-60s ago: still forming
    expect(lastClosedBarOpenSec(bars, H4, NOW_MS)).toBe(bars[1].time);
    expect(lastClosedBarOpenSec([], H4, NOW_MS)).toBeNull();
  });

  it('FreshnessService reports what the bot last published, aged at query time', () => {
    const svc = new FreshnessService();
    jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
    svc.publish({ timeframe: '4h', tfClosedBarOpenSec: NOW - 120 - H4, d1ClosedBarOpenSec: NOW - 60 - D1, lastEvalAtMs: NOW_MS });
    expect(svc.report().status).toBe('fresh');
    // nothing re-published for 5 hours: the same bars are now stale (the loop died or REST is down)
    expect(svc.report(NOW_MS + 5 * 3600_000).stale).toBe(true);
    jest.restoreAllMocks();
  });
});

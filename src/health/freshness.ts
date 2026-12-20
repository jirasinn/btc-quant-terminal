/**
 * reviews#57: "alive" must mean "still evaluating fresh closed bars". A process that keeps receiving
 * WebSocket ticks while REST klines are failing (stale cache) evaluates nothing new, yet looked healthy.
 *
 * Freshness is measured on the bar times the bot actually evaluated, not on fetch success, so a stale
 * cache served after a failed REST call is caught. A bar is stale once it closed more than
 * interval + 15 min ago (equivalently: opened more than 2 x interval + 15 min ago), i.e. the next bar
 * should have closed and been fetched by then.
 */
export const BAR_STALE_GRACE_SEC = 15 * 60;
/** No completed evaluation for this long (the 60 s loop stopped or hangs) is stale too. */
export const EVAL_STALL_SEC = 10 * 60;
/** Before the first evaluation after boot: "warming" (HTTP 200) for at most this long, then stale. */
export const BOOT_WARMUP_SEC = 15 * 60;

const D1_SEC = 86_400;

export type StrategyTf = '1h' | '4h';
export type FreshnessReason = 'TF_BAR_STALE' | 'D1_BAR_STALE' | 'NO_BARS' | 'EVAL_STALLED';

export interface FreshnessInput {
  timeframe: StrategyTf;
  /** Open time (sec) of the last closed strategy bar the bot evaluated; null = none yet. */
  tfClosedBarOpenSec: number | null;
  /** Open time (sec) of the last closed D1 bar behind the macro regime; null = none yet. */
  d1ClosedBarOpenSec: number | null;
  /** When the last refreshAndEvaluate computed a snapshot; null = never. */
  lastEvalAtMs: number | null;
  startedAtMs: number;
}

export interface BarFreshness {
  barOpenTime: string | null;
  /** Seconds since the bar closed (open + interval); null = no bar. */
  closedAgeSec: number | null;
  maxAgeSec: number;
  stale: boolean;
}

export interface FreshnessReport {
  status: 'fresh' | 'warming' | 'stale';
  stale: boolean;
  reasons: FreshnessReason[];
  timeframe: StrategyTf;
  tfBar: BarFreshness;
  d1Bar: BarFreshness;
  lastEvalAgeSec: number | null;
}

export function intervalSecOf(tf: StrategyTf): number {
  return tf === '1h' ? 3600 : 4 * 3600;
}

export function barMaxAgeSec(intervalSec: number): number {
  return intervalSec + BAR_STALE_GRACE_SEC;
}

function barFreshness(openSec: number | null, intervalSec: number, nowSec: number): BarFreshness {
  const maxAgeSec = barMaxAgeSec(intervalSec);
  if (openSec === null) return { barOpenTime: null, closedAgeSec: null, maxAgeSec, stale: false };
  const closedAgeSec = Math.max(0, nowSec - (openSec + intervalSec));
  return {
    barOpenTime: new Date(openSec * 1000).toISOString(),
    closedAgeSec,
    maxAgeSec,
    stale: closedAgeSec > maxAgeSec,
  };
}

export function assessFreshness(input: FreshnessInput, nowMs = Date.now()): FreshnessReport {
  const nowSec = Math.floor(nowMs / 1000);
  const tfBar = barFreshness(input.tfClosedBarOpenSec, intervalSecOf(input.timeframe), nowSec);
  const d1Bar = barFreshness(input.d1ClosedBarOpenSec, D1_SEC, nowSec);
  const lastEvalAgeSec = input.lastEvalAtMs === null ? null : Math.max(0, Math.floor((nowMs - input.lastEvalAtMs) / 1000));
  const inBootWindow = nowMs - input.startedAtMs <= BOOT_WARMUP_SEC * 1000;

  const reasons: FreshnessReason[] = [];
  if (tfBar.stale) reasons.push('TF_BAR_STALE');
  if (d1Bar.stale) reasons.push('D1_BAR_STALE');
  const missing = tfBar.closedAgeSec === null || d1Bar.closedAgeSec === null;
  if (missing && !inBootWindow) reasons.push('NO_BARS');
  if (lastEvalAgeSec !== null && lastEvalAgeSec > EVAL_STALL_SEC) reasons.push('EVAL_STALLED');

  const stale = reasons.length > 0;
  return {
    status: stale ? 'stale' : missing ? 'warming' : 'fresh',
    stale,
    reasons,
    timeframe: input.timeframe,
    tfBar,
    d1Bar,
    lastEvalAgeSec,
  };
}

/** Open time of the newest bar that has fully closed at `nowMs` (the still-forming bar is ignored). */
export function lastClosedBarOpenSec(
  bars: ReadonlyArray<{ time: number }>,
  intervalSec: number,
  nowMs = Date.now(),
): number | null {
  const nowSec = Math.floor(nowMs / 1000);
  let last: number | null = null;
  for (const b of bars) {
    if (b.time + intervalSec <= nowSec && (last === null || b.time > last)) last = b.time;
  }
  return last;
}

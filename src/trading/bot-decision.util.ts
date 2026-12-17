import { FreshnessReport } from '../health/freshness';
import type { DecisionInput, DecisionOutcome, DecisionReason } from './decision-ledger.service';
import type { TurtleH4Snapshot } from './quant.util';

/** reviews#57: Bangkok date + time ("30 พ.ย. 07:30") so a days-old bar is never read as today's. */
export function fmtBkkDateTime(sec: number): string {
  return new Date(sec * 1000).toLocaleString('th-TH', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Bangkok',
  });
}

/** reviews#64: why an evaluated bar carried no tradable signal (snapshot.signal === null). */
export function noSignalReason(s: TurtleH4Snapshot, allowShort: boolean): DecisionReason {
  if (s.blockedByMacro) return 'MACRO_BLOCK';
  if (!allowShort && s.closedBarClose !== null && s.donchianLow20 !== null && s.closedBarClose < s.donchianLow20) {
    return 'SPOT_NO_SHORT';
  }
  return 'NO_BREAKOUT';
}

/**
 * Skips that are by design (operator paused / circuit breaker / bar already claimed / boot no-chase /
 * already in a position) are recorded in the ledger but are not pushed as "missed signal" alerts (reviews#64).
 */
export const QUIET_SKIP_REASONS: ReadonlySet<DecisionReason> = new Set<DecisionReason>([
  'CIRCUIT_BREAKER',
  'BOT_PAUSED',
  'CLAIM_NOT_ACQUIRED',
  'BOOT_SYNC_NO_CHASE',
  'POSITION_GUARD', // already holding the one position the strategy allows (reviews#85)
]);

/**
 * Our own failed attempts that may have left the bar's claim set (the SET errored after it was applied,
 * or the release failed). A later "already claimed" on the same bar must not hide them (reviews#85).
 */
export const OWN_CLAIM_FAILURES: ReadonlySet<DecisionReason> = new Set<DecisionReason>([
  'REDIS_DOWN',
  'REDIS_ERROR',
  'ENTRY_ERROR',
]);

/**
 * The latest decision for the bar being evaluated; it is written to the ledger only when the bar's
 * watermark advances (retries within the 15 min window only bump `attempts`).
 */
export type PendingDecision = DecisionInput & {
  outcome: DecisionOutcome;
  reason: DecisionReason;
  ivSec: number;
};

/** reviews#57: one-line Thai description of the evaluated bar's age, with its Bangkok date. */
export function barFreshnessTh(report: FreshnessReport, tfTh: string, tfClosedBarOpenSec: number | null, ivSec: number): string {
  const last =
    tfClosedBarOpenSec !== null ? `แท่ง ${tfTh} ล่าสุดปิด ${fmtBkkDateTime(tfClosedBarOpenSec + ivSec)} น.` : `ยังไม่ได้รับแท่ง ${tfTh} ที่ปิดแล้ว`;
  if (!report.stale) return `${report.status === 'fresh' ? 'ปกติ' : 'กำลังโหลด'} · ${last}`;
  const ageH = report.tfBar.closedAgeSec !== null ? ` ${Math.floor(report.tfBar.closedAgeSec / 3600)} ชม.` : '';
  return `⚠️ ค้าง${ageH} · ${last} (${report.reasons.join(', ')})`;
}

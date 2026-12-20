import { CloseReason, CostModel, Side, StrategyRule } from '@prisma/client';

/**
 * Owner-facing words are derived state: every label below has exactly one source here,
 * and is computed from the mode/config the backend already knows (lesson reviews#45).
 */

export type VenueMode = 'PAPER' | 'BINANCE_TESTNET' | 'BINANCE_LIVE';

export interface VenueLabel {
  mode: VenueMode | 'UNKNOWN';
  /** Long label for dashboard / LINE header, e.g. "Testnet (เงินทดสอบ)". */
  labelTh: string;
  /** Short tag that prefixes every LINE / webhook title, e.g. "[TESTNET]". */
  tag: string;
  /** True only when orders move real money on Binance. */
  isRealMoney: boolean;
}

const VENUE_LABELS: Record<VenueMode, VenueLabel> = {
  PAPER: { mode: 'PAPER', labelTh: 'Paper (จำลอง)', tag: '[PAPER]', isRealMoney: false },
  BINANCE_TESTNET: {
    mode: 'BINANCE_TESTNET',
    labelTh: 'Testnet (เงินทดสอบ)',
    tag: '[TESTNET]',
    isRealMoney: false,
  },
  BINANCE_LIVE: { mode: 'BINANCE_LIVE', labelTh: '💰 เงินจริง (LIVE)', tag: '[💰 เงินจริง]', isRealMoney: true },
};

/** Unknown modes are never shown as "Paper": that would understate the risk. */
const UNKNOWN_VENUE: VenueLabel = { mode: 'UNKNOWN', labelTh: 'ไม่ทราบโหมด', tag: '[?]', isRealMoney: false };

export function getVenueLabel(mode: string | null | undefined): VenueLabel {
  const key = (mode ?? '').trim().toUpperCase();
  return key in VENUE_LABELS ? VENUE_LABELS[key as VenueMode] : UNKNOWN_VENUE;
}

/**
 * One label for an alert about positions in one or more venues (e.g. the cross-venue boot lock):
 * a single venue maps to its own label, several venues are joined so no venue is hidden.
 */
export function getVenueLabelFor(modes: string | readonly string[] | null | undefined): VenueLabel {
  if (modes == null || typeof modes === 'string') return getVenueLabel(modes);
  const labels = [...new Set(modes.map((m) => getVenueLabel(m)))];
  if (labels.length === 0) return UNKNOWN_VENUE;
  if (labels.length === 1) return labels[0];
  return {
    mode: 'UNKNOWN',
    labelTh: labels.map((l) => l.labelTh).join(' + '),
    tag: `[${labels.map((l) => l.tag.slice(1, -1)).join(' + ')}]`,
    isRealMoney: labels.some((l) => l.isRealMoney),
  };
}

/** Prefixes a LINE/webhook title with the venue tag exactly once. */
export function stampVenueTitle(title: string, venue: VenueLabel): string {
  const clean = title.trim();
  return clean.startsWith(venue.tag) ? clean : `${venue.tag} ${clean}`;
}

// ---------------------------------------------------------------------------
// Vault / profit skim (reviews#72): the vault is a ledger bucket, never a separate account.
// ---------------------------------------------------------------------------

/** Runbook step that tells the owner how to move vault money off the exchange by hand. */
export const VAULT_WITHDRAW_STEP_TH = 'LIVE-RUNBOOK หัวข้อ 9';

export interface VaultCopy {
  mode: VenueMode | 'UNKNOWN';
  /** True when the vault is only a number in the app's ledger while the money sits on one Binance account. */
  ledgerOnly: boolean;
  /** Vault name in LINE fields and summaries. */
  labelTh: string;
  /** Pill on the dashboard vault card. */
  badgeTh: string;
  /** One-sentence explanation: vault card hint, tooltip, guide-page notes. */
  noteTh: string;
  /** Hint above the vault <-> bot transfer / deposit form. */
  walletHintTh: string;
  /** Label above the hero total (vault + bot). */
  totalLabelTh: string;
}

const PAPER_VAULT_COPY: VaultCopy = {
  mode: 'PAPER',
  ledgerOnly: false,
  labelTh: 'ตู้เซฟ',
  badgeTh: 'บอทไม่ใช้',
  noteTh: 'โหมด Paper: ตู้เซฟเป็นตัวเลขจำลอง ไม่มีเงินจริง',
  walletHintTh: 'โหมด Paper: เงินทั้งหมดเป็นตัวเลขจำลอง',
  totalLabelTh: 'เงินรวมพอร์ต (ตู้เซฟ + บอท)',
};

const LEDGER_VAULT_BASE = {
  ledgerOnly: true,
  labelTh: 'ตู้เซฟในสมุดบัญชี',
  badgeTh: 'บัญชีภายใน',
  walletHintTh: 'ตัวเลขในสมุดบัญชีบอทเท่านั้น — ไม่ได้ย้ายเงินจริงบน Binance',
  totalLabelTh: 'เงินรวมในสมุดบัญชี (ตู้เซฟ + บอท)',
} as const;

const LIVE_VAULT_NOTE_TH =
  'เป็นแค่ตัวเลขในสมุดบัญชีของแอป เงินจริงยังอยู่ในบัญชี Binance เดียวกับพอร์ตบอท ' +
  `บอทไม่ถอนเงินให้ ถ้าจะเก็บให้ปลอดภัยต้องถอนออกเอง (${VAULT_WITHDRAW_STEP_TH})`;

const VAULT_COPY: Record<VenueMode, VaultCopy> = {
  PAPER: PAPER_VAULT_COPY,
  BINANCE_TESTNET: {
    mode: 'BINANCE_TESTNET',
    ...LEDGER_VAULT_BASE,
    noteTh:
      'เป็นแค่ตัวเลขในสมุดบัญชีของแอป เงินทดสอบยังอยู่ในบัญชี Binance Testnet เดียวกับพอร์ตบอท ' +
      `ตอน LIVE บอทไม่ถอนเงินให้ ต้องถอนออกเอง (${VAULT_WITHDRAW_STEP_TH})`,
  },
  BINANCE_LIVE: { mode: 'BINANCE_LIVE', ...LEDGER_VAULT_BASE, noteTh: LIVE_VAULT_NOTE_TH },
};

/** Unknown modes get the exchange wording: calling the vault "simulated" would understate the risk. */
const UNKNOWN_VAULT_COPY: VaultCopy = { mode: 'UNKNOWN', ...LEDGER_VAULT_BASE, noteTh: LIVE_VAULT_NOTE_TH };

export function getVaultCopy(mode: string | null | undefined): VaultCopy {
  const venue = getVenueLabel(mode).mode;
  return venue === 'UNKNOWN' ? UNKNOWN_VAULT_COPY : VAULT_COPY[venue];
}

/** LINE note for a profit skim on a closed trade; `mode` is the venue of the closed position. */
export function skimAlertNoteTh(amountThb: string | number, mode: string | null | undefined): string {
  const head = `ตัดกำไรเข้าตู้เซฟ ฿${fmtMoney(amountThb, 2)}`;
  const venue = getVenueLabel(mode).mode;
  if (venue === 'PAPER') return `${head} (จำลอง)`;
  if (venue === 'BINANCE_TESTNET') return `${head} (ย้ายแค่ในสมุดบัญชี เงินทดสอบยังอยู่บน Binance Testnet · ตอน LIVE ต้องถอนออกเอง: ${VAULT_WITHDRAW_STEP_TH})`;
  return `${head} (ย้ายแค่ในสมุดบัญชี เงินยังอยู่บน Binance · ถ้าจะเก็บจริงต้องถอนออกเอง: ${VAULT_WITHDRAW_STEP_TH})`;
}

const CLOSE_REASON_TH: Record<CloseReason, string> = {
  TRAILING_EXIT: 'ออกตามจุดเลื่อนกำไร',
  STOP_LOSS: 'ชนจุดตัดขาดทุน',
  MANUAL: 'ปิดด้วยมือ',
  CIRCUIT_BREAKER: 'ปิดฉุกเฉิน',
  TAKE_PROFIT: 'ถึงเป้ากำไร',
  TIME_EXIT: 'หมดเวลา',
};

export function closeReasonTh(reason: CloseReason | string | null | undefined): string {
  if (!reason) return 'ไม่ระบุ';
  return CLOSE_REASON_TH[reason as CloseReason] ?? String(reason);
}

export function sideTh(side: Side | string): string {
  return side === 'LONG' ? 'ซื้อ' : side === 'SHORT' ? 'ขาย (SHORT)' : String(side);
}

/** Who opened the position: MANUAL and bot entries must stay distinguishable on LINE. */
export function ruleTh(rule: StrategyRule | string): string {
  return rule === 'TURTLE_H4' ? 'บอท Turtle' : rule === 'MANUAL' ? 'เปิดเอง (MANUAL)' : String(rule);
}

export function openCardTitleTh(side: Side | string, rule: StrategyRule | string, simPrefix = ''): string {
  return `${simPrefix}เปิดไม้${sideTh(side)} BTC · ${ruleTh(rule)}`;
}

/** Formats money for owner copy with thousands separators, e.g. 4912.34 -> "4,912". */
export function fmtMoney(value: string | number | null | undefined, decimals = 0): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/** Description for the TRAIL_LOCKED card. Lock = stop >= entry on raw price, so fees / gaps can still lose. */
export const TRAIL_LOCKED_DESCRIPTION_TH =
  'จุดตัดขาดทุนเลื่อนพ้นราคาทุนแล้ว — ถ้าโดนจุดนี้ ส่วนใหญ่จะเสมอตัวหรือกำไรเล็กน้อย ' +
  'แต่หลังหักค่าธรรมเนียมอาจติดลบเล็กน้อย และถ้าราคากระโดดผ่าน SL อาจเสียมากกว่านี้';

// ---------------------------------------------------------------------------
// Bot state (reviews#38): what the bot WILL do, not what the formula computes.
// ---------------------------------------------------------------------------

export type BotUiState =
  | 'CIRCUIT_BREAKER'
  | 'PAUSED'
  | 'IN_POSITION'
  | 'WAITING_D1_DATA'
  | 'IDLE_SPOT_BEAR'
  // reviews#57: set by BotService (not resolveBotUiState) when the evaluated bars are stale
  | 'STALE_DATA'
  | 'WATCHING';

export interface BotStatusCopyInput {
  circuitBreakerTripped: boolean;
  circuitBreakerReason?: string | null;
  botEnabled: boolean;
  turtleEnabled: boolean;
  openLiveCount: number;
  maxConcurrent: number;
  costModel: CostModel;
  macroGuardEnabled: boolean;
  regime: 'BULL' | 'BEAR' | 'INSUFFICIENT_DATA';
  ema50: number | null;
  /** Live price used for the distance to EMA50 (falls back to last closed bar). */
  curPrice: number | null;
  hi20: number | null;
  lo20: number | null;
  tfTh: string;
  nextBkkTime: string;
  skippedStaleSignal: boolean;
  staleSignal: Side | null;
}

export interface BotStatusCopy {
  state: BotUiState;
  plainStatusTh: string;
  /** Set only when no entry is possible by design (Spot + D1 BEAR + macro guard). */
  idleReasonTh: string | null;
  /** Short one-liner for the radar note while idle (replaces the "waiting for breakout" text). */
  idleNoteTh: string | null;
  /** % the price must rise to reach D1 EMA50 (only meaningful while idle). */
  distToEma50Pct: number | null;
  /** Spot cannot open SHORT at all. */
  canShort: boolean;
}

function fmtUsd(n: number): string {
  return `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

/**
 * The bot cannot open any trade when: Spot (LONG only) AND the macro guard is on AND D1 is BEAR
 * (LONG is blocked by macro, SHORT is impossible on Spot). Mirrors the entry rules in
 * computeTurtleH4Snapshot without changing them.
 */
export function isIdleSpotBear(input: Pick<BotStatusCopyInput, 'costModel' | 'macroGuardEnabled' | 'regime'>): boolean {
  return input.costModel === 'BINANCE_SPOT' && input.macroGuardEnabled && input.regime === 'BEAR';
}

export function resolveBotUiState(input: BotStatusCopyInput): BotUiState {
  if (input.circuitBreakerTripped) return 'CIRCUIT_BREAKER';
  if (!input.botEnabled || !input.turtleEnabled) return 'PAUSED';
  if (input.openLiveCount >= input.maxConcurrent) return 'IN_POSITION';
  // Macro guard on + no D1 EMA50 yet: computeTurtleH4Snapshot blocks every entry (Spot and Futures).
  if (input.macroGuardEnabled && input.regime === 'INSUFFICIENT_DATA') return 'WAITING_D1_DATA';
  if (isIdleSpotBear(input)) return 'IDLE_SPOT_BEAR';
  return 'WATCHING';
}

export function buildBotStatusCopy(input: BotStatusCopyInput): BotStatusCopy {
  const state = resolveBotUiState(input);
  const canShort = input.costModel !== 'BINANCE_SPOT';
  const { tfTh, nextBkkTime, hi20, lo20, ema50, curPrice } = input;
  const distToEma50Pct =
    ema50 && curPrice ? Number((((ema50 - curPrice) / curPrice) * 100).toFixed(2)) : null;

  let idleReasonTh: string | null = null;
  let idleNoteTh: string | null = null;
  let plainStatusTh = 'กำลังเชื่อมต่อข้อมูลตลาด BTCUSDT...';

  if (state === 'CIRCUIT_BREAKER') {
    // CB is tripped by drawdown, Kill Switch, reconcile drift, orphan fills, cross-venue lock and SL failures:
    // never guess the cause, show only the stored circuitBreakerReason.
    const reason = input.circuitBreakerReason?.trim();
    plainStatusTh = `บอทหยุด (Circuit Breaker)${reason ? ` — สาเหตุ: ${reason}` : ''} · ตรวจพอร์ตและ Binance ก่อนกดปลดล็อก`;
  } else if (state === 'PAUSED') {
    plainStatusTh = 'บอทกำลังพักชั่วคราว (จะไม่เปิดไม้ใหม่ แต่ยังคอยเลื่อน SL/ปิดไม้ที่เปิดค้างอยู่ให้ตามปกติ)';
  } else if (state === 'IN_POSITION') {
    plainStatusTh = `โหมด ${tfTh} · กำลังถือไม้บอทอยู่ ${input.openLiveCount} ไม้ และจะเลื่อนจุดออกตามกำไรอัตโนมัติตอนปิดแท่งรอบ ${nextBkkTime} น.`;
  } else if (state === 'WAITING_D1_DATA') {
    idleNoteTh = 'รอข้อมูลกราฟรายวันให้ครบก่อน (ใช้คำนวณ EMA50) — ระหว่างนี้ไม่เข้าไม้';
    plainStatusTh = `โหมด ${tfTh} · ${idleNoteTh}`;
  } else if (state === 'IDLE_SPOT_BEAR') {
    const emaTxt = ema50 ? fmtUsd(ema50) : 'เส้น EMA50';
    const distTxt =
      distToEma50Pct !== null && distToEma50Pct > 0 ? ` (ห่างจากราคาตอนนี้อีก +${distToEma50Pct.toFixed(1)}%)` : '';
    idleReasonTh =
      `ตลาดใหญ่ยังเป็นขาลง (ราคาปิดรายวันต่ำกว่าเส้น 50 วันที่ ${emaTxt}) — บอท Spot ซื้อได้อย่างเดียว ` +
      `จึงงดเข้าไม้จนกว่าราคาปิดรายวันจะกลับขึ้นเหนือ ${emaTxt}${distTxt} · ช่วงแบบนี้อาจนานหลายเดือน และเป็นเรื่องปกติของสูตรนี้`;
    idleNoteTh = `พักรอขาขึ้น: Spot ซื้อได้อย่างเดียว และตลาดใหญ่ยังขาลง — ไม่เข้าไม้จนกว่าราคาปิดรายวันจะขึ้นเหนือ EMA50 (${emaTxt})`;
    plainStatusTh = `โหมด Spot (ซื้อได้อย่างเดียว) · พักรอขาขึ้น — ${idleReasonTh}`;
  } else if (input.skippedStaleSignal) {
    plainStatusTh = `โหมด ${tfTh} · แท่งก่อนหน้ามีสัญญาณ ${input.staleSignal} แต่เพิ่งเปิด/สลับโหมดจึงไม่ไล่ราคา — รอตรวจแท่งใหม่รอบ ${nextBkkTime} น.`;
  } else if (!input.macroGuardEnabled && hi20) {
    const hiTxt = `$${hi20.toLocaleString('en-US')}`;
    plainStatusTh =
      canShort && lo20
        ? `โหมด ${tfTh} · ปิดตัวกรองเทรนด์ใหญ่อยู่ · รอแท่ง ${tfTh} ปิดทะลุ ${hiTxt} (ซื้อ) หรือหลุด $${lo20.toLocaleString('en-US')} (ขาย SHORT) (ตรวจรอบถัดไป ${nextBkkTime} น.)`
        : `โหมด ${tfTh} · ปิดตัวกรองเทรนด์ใหญ่อยู่ · Spot ซื้อได้อย่างเดียว · รอแท่ง ${tfTh} ปิดทะลุ ${hiTxt} (ตรวจรอบถัดไป ${nextBkkTime} น.)`;
  } else if (input.regime === 'BULL' && hi20) {
    plainStatusTh = `โหมด ${tfTh} · เทรนด์ใหญ่ขาขึ้น (เน้นซื้อ LONG) · รอแท่ง ${tfTh} ปิดทะลุ $${hi20.toLocaleString('en-US')} (ตรวจรอบถัดไป ${nextBkkTime} น.)`;
  } else if (input.regime === 'BEAR' && lo20 && canShort) {
    // Futures only: Spot + BEAR is handled by IDLE_SPOT_BEAR above (or the macro-off branch).
    plainStatusTh = `โหมด ${tfTh} · เทรนด์ใหญ่ขาลง (เน้นขาย SHORT) · รอแท่ง ${tfTh} ปิดหลุด $${lo20.toLocaleString('en-US')} (ตรวจรอบถัดไป ${nextBkkTime} น.)`;
  } else {
    plainStatusTh = `โหมด ${tfTh} · บอทกำลังเฝ้าตลาด BTCUSDT 24 ชม. (ตรวจสัญญาณรอบถัดไป ${nextBkkTime} น.)`;
  }

  return { state, plainStatusTh, idleReasonTh, idleNoteTh, distToEma50Pct, canShort };
}

/** Short Thai state line used at the top of the LINE daily summary. */
export function botStateHeadlineTh(state: BotUiState, cbReason?: string | null): string {
  switch (state) {
    case 'CIRCUIT_BREAKER':
      return `🚨 บอทหยุด (Circuit Breaker)${cbReason ? `: ${cbReason}` : ''}`;
    case 'PAUSED':
      return '⏸ บอทพักอยู่ (ไม่เปิดไม้ใหม่)';
    case 'IN_POSITION':
      return '📈 กำลังถือไม้';
    case 'WAITING_D1_DATA':
      return '⏳ รอข้อมูลรายวัน (ยังไม่เข้าไม้)';
    case 'STALE_DATA':
      return '⚠️ ข้อมูลตลาดค้าง (บอทไม่ได้ประเมินแท่งใหม่)';
    case 'IDLE_SPOT_BEAR':
      return '⏸ พักรอขาขึ้น (Spot ซื้อได้อย่างเดียว)';
    default:
      return '▶️ เปิดทำงาน · เฝ้าตลาด';
  }
}

export function d1RegimeLineTh(
  regime: 'BULL' | 'BEAR' | 'INSUFFICIENT_DATA',
  d1Close: number | null,
  ema50: number | null,
): string {
  if (regime === 'INSUFFICIENT_DATA' || !ema50) return 'กำลังโหลดข้อมูลรายวัน';
  const closeTxt = d1Close ? fmtUsd(d1Close) : '—';
  return regime === 'BULL'
    ? `ขาขึ้น (ปิดรายวัน ${closeTxt} เหนือ EMA50 ${fmtUsd(ema50)})`
    : `ขาลง (ปิดรายวัน ${closeTxt} ต่ำกว่า EMA50 ${fmtUsd(ema50)})`;
}

// ---------------------------------------------------------------------------
// Expectancy confidence interval (reviews#56): p-value is secondary, show the CI of R/trade.
// ---------------------------------------------------------------------------

export interface ExpectancyCi {
  n: number;
  meanR: number | null;
  medianR: number | null;
  ci95LowR: number | null;
  ci95HighR: number | null;
  /** True when the 95% interval contains 0 (cannot rule out "no edge"). */
  includesZero: boolean | null;
  method: 't';
}

/** Two-sided 95% Student-t critical values for df = 1..30 (df > 30: see t95). */
const T95: number[] = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131,
  2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042,
];

const Z975 = 1.959963984540054;

/**
 * Two-sided 95% t critical value. df <= 30 from the table; above that the Cornish-Fisher expansion
 * (error < 1e-4 for df > 30), so N = 50 is not ~2.5% too narrow as it was with z = 1.96.
 */
export function t95(df: number): number {
  if (df < 1) return Number.NaN;
  if (df <= 30) return T95[Math.floor(df) - 1];
  const z = Z975;
  return (
    z +
    (z ** 3 + z) / (4 * df) +
    (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df ** 2) +
    (3 * z ** 7 + 19 * z ** 5 + 17 * z ** 3 - 15 * z) / (384 * df ** 3)
  );
}

function round3(n: number): number {
  return Number(n.toFixed(3));
}

/**
 * 95% t-interval of the mean R per trade (iid assumption: understates streak risk).
 * Deterministic (no RNG) so it can be pinned in tests.
 */
export function computeExpectancyCi(rList: number[]): ExpectancyCi {
  const xs = rList.filter((r) => Number.isFinite(r));
  const n = xs.length;
  if (n === 0) {
    return { n, meanR: null, medianR: null, ci95LowR: null, ci95HighR: null, includesZero: null, method: 't' };
  }
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const sorted = [...xs].sort((a, b) => a - b);
  const median = n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  if (n < 2) {
    return { n, meanR: round3(mean), medianR: round3(median), ci95LowR: null, ci95HighR: null, includesZero: null, method: 't' };
  }
  const variance = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1);
  const se = Math.sqrt(variance / n);
  const t = t95(n - 1);
  const lo = mean - t * se;
  const hi = mean + t * se;
  return {
    n,
    meanR: round3(mean),
    medianR: round3(median),
    ci95LowR: round3(lo),
    ci95HighR: round3(hi),
    includesZero: lo <= 0 && hi >= 0,
    method: 't',
  };
}

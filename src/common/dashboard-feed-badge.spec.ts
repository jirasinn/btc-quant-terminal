import { readFileSync } from 'fs';
import { join } from 'path';
import { runInNewContext } from 'vm';

// Runs the real public/terminal.js against a stub DOM (no browser test runner, no jsdom) to check what
// the owner sees in the live-price badge. reviews#85
const SOURCE = readFileSync(join(__dirname, '..', '..', 'public', 'terminal.js'), 'utf8');
const T0 = Date.UTC(2026, 11, 4, 8, 0, 0);

type StubEl = Record<string, any>;

function stubEl(): StubEl {
  return {
    textContent: '',
    className: '',
    innerHTML: '',
    value: '',
    hidden: true,
    dataset: {},
    style: {},
    classList: { add: () => undefined, remove: () => undefined, toggle: () => undefined },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    focus: () => undefined,
  };
}

/** Boots the dashboard. `server` holds what the API currently answers; `serverSkewMs` = server clock - browser clock. */
function bootDashboard(opts: { serverSkewMs?: number; turtle?: Record<string, unknown> } = {}) {
  const skew = opts.serverSkewMs ?? 0;
  const serverIso = (ageMs = 0) => new Date(Date.now() + skew - ageMs).toISOString();
  const tick = (updatedAt: string, hasBook = true) => ({
    price: '90000.00',
    bestBid: '89999.00',
    bestAsk: '90001.00',
    btcThbPrice: '3060000',
    changePct24h: '1.00',
    hasBook,
    updatedAt,
  });
  const server = { tick: tick(serverIso()) as ReturnType<typeof tick> | null, connected: true };
  const els = new Map<string, StubEl>();
  const $ = (id: string): StubEl => {
    if (!els.has(id)) els.set(id, stubEl());
    return els.get(id)!;
  };
  const answers: Record<string, () => unknown> = {
    '/api/market/overview': () => ({ connected: server.connected, serverTime: serverIso(), tick: server.tick }),
    '/api/trading/account': () => ({ account: {}, openPositions: [] }),
    '/api/trading/bot/status': () => ({
      plainStatusTh: 'x',
      macro: {},
      logs: [],
      turtle: { state: 'WATCHING', nextH4CloseAt: serverIso(-3600_000), distToLongPct: 1.2, ...opts.turtle },
    }),
  };
  const handlers: Record<string, (arg?: unknown) => void> = {};
  const storage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  const window: Record<string, unknown> = {
    io: () => ({
      on: (ev: string, fn: (arg?: unknown) => void) => {
        handlers[ev] = fn;
      },
      disconnect: () => undefined,
    }),
  };
  runInNewContext(SOURCE, {
    window,
    document: {
      title: '',
      activeElement: null,
      documentElement: { getAttribute: () => null, setAttribute: () => undefined, removeAttribute: () => undefined },
      getElementById: $,
      querySelectorAll: () => [],
      addEventListener: () => undefined,
    },
    localStorage: storage,
    sessionStorage: storage,
    console: { ...console, warn: () => undefined },
    fetch: async (path: string) => ({ ok: true, status: 200, json: async () => (answers[path.split('?')[0]] ?? (() => ({})))() }),
    Date,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  });
  return { $, server, tick, serverIso, emit: (ev: string, arg?: unknown) => handlers[ev](arg) };
}

describe('dashboard live-price badge follows the age of the tick, not the age of the poll (reviews#85)', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(T0);
  });
  afterEach(() => jest.useRealTimers());

  it('a frozen server tick turns the badge stale within 30 s although the 15 s poll keeps answering 200', async () => {
    const d = bootDashboard();
    await jest.advanceTimersByTimeAsync(0);
    expect(d.$('wsBadge').textContent).toBe('● LIVE');

    // server.tick (and its updatedAt) stays frozen from here on; hasBook is still true
    for (let sec = 0; sec < 120; sec += 1) {
      await jest.advanceTimersByTimeAsync(1_000);
      if (sec >= 30) expect(d.$('wsBadge').textContent).toContain('ราคาค้าง');
    }
    expect(d.$('wsBadge').className).not.toContain('live');
  });

  it('a tick that is already old on the first load is never shown as LIVE', async () => {
    const d = bootDashboard();
    d.server.tick = d.tick(d.serverIso(10 * 60_000));
    await jest.advanceTimersByTimeAsync(0);
    expect(d.$('wsBadge').textContent).toContain('ราคาค้าง');
  });

  it('after a socket disconnect the poll does not turn the badge back to LIVE; the next pushed tick does', async () => {
    const d = bootDashboard();
    await jest.advanceTimersByTimeAsync(0);
    d.emit('disconnect');
    expect(d.$('wsBadge').textContent).toContain('หลุดการเชื่อมต่อ');
    for (let i = 0; i < 3; i += 1) {
      d.server.tick = d.tick(d.serverIso());
      await jest.advanceTimersByTimeAsync(15_000);
      expect(d.$('wsBadge').textContent).toContain('หลุดการเชื่อมต่อ');
    }
    d.emit('btc:tick', d.tick(d.serverIso()));
    expect(d.$('wsBadge').textContent).toBe('● LIVE');
  });

  it.each([[-5 * 60_000], [5 * 60_000]])('control: fresh ticks stay LIVE with the browser clock off by %d ms', async (serverSkewMs) => {
    const d = bootDashboard({ serverSkewMs });
    await jest.advanceTimersByTimeAsync(0);
    for (let sec = 0; sec < 60; sec += 1) {
      d.server.tick = d.tick(d.serverIso());
      d.emit('btc:tick', d.server.tick);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(d.$('wsBadge').textContent).toBe('● LIVE');
    }
  });
});

describe('dashboard texts agree with STALE_DATA (reviews#85)', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(T0);
  });
  afterEach(() => jest.useRealTimers());

  const PAST = new Date(T0 - 100 * 3600_000).toISOString();

  it('stale bars: no "waiting for breakout", no green distance pill, no endless "bar is closing"', async () => {
    const d = bootDashboard({ turtle: { state: 'STALE_DATA', nextH4CloseAt: PAST } });
    await jest.advanceTimersByTimeAsync(0);
    expect(d.$('openPositionsList').innerHTML).toContain('ข้อมูลแท่งค้าง');
    expect(d.$('distLongPill').textContent).toBe('ข้อมูลแท่งค้าง');
    expect(d.$('distLongPill').className).toContain('pill-bad');
    expect(d.$('countdownBadge').textContent).toBe('ข้อมูลแท่งค้าง');
  });

  it('control: WATCHING keeps the normal texts', async () => {
    const d = bootDashboard();
    await jest.advanceTimersByTimeAsync(0);
    expect(d.$('openPositionsList').innerHTML).toContain('รอแท่งปิดทะลุกรอบ');
    expect(d.$('distLongPill').textContent).toBe('อีก +1.20%');
    expect(d.$('distLongPill').className).toContain('pill-good');
    expect(d.$('countdownBadge').textContent).toContain('รอบถัดไป');
  });
});

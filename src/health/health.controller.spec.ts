import { HealthController } from './health.controller';

// Report literals mirror FreshnessReport (src/health/freshness.ts); plain objects keep this spec
// independent of how the report is computed.
const bar = (closedAgeSec: number | null, maxAgeSec: number) => ({
  barOpenTime: closedAgeSec === null ? null : '2026-11-30T00:30:00.000Z',
  closedAgeSec,
  maxAgeSec,
  stale: closedAgeSec !== null && closedAgeSec > maxAgeSec,
});
const STALE = {
  status: 'stale',
  stale: true,
  reasons: ['TF_BAR_STALE'],
  timeframe: '4h',
  tfBar: bar(107 * 3600, 4 * 3600 + 900),
  d1Bar: bar(3600, 86_400 + 900),
  lastEvalAgeSec: 20,
};
const FRESH = { ...STALE, status: 'fresh', stale: false, reasons: [], tfBar: bar(120, 4 * 3600 + 900) };
const WARMING = { ...STALE, status: 'warming', stale: false, reasons: [], tfBar: bar(null, 4 * 3600 + 900), d1Bar: bar(null, 86_400 + 900), lastEvalAgeSec: null };

function makeRes() {
  const res = { statusCode: 0, body: null as any };
  return Object.assign(res, {
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
  });
}

function makeController(report: unknown, streamEnabled = true) {
  const config = { get: jest.fn((k: string, def?: string) => (k === 'MARKET_STREAM_ENABLED' ? String(streamEnabled) : def)) };
  const prisma = { $queryRaw: jest.fn().mockResolvedValue([{ ok: 1 }]) };
  const redis = { getMode: jest.fn(() => 'redis') };
  const market = {
    isConnected: jest.fn(() => true),
    isFeedHealthy: jest.fn(() => true),
    getLastTickAgeSec: jest.fn(() => 1),
    isFxStale: jest.fn(() => false),
  };
  const freshness = { report: jest.fn(() => report) };
  const Ctor = HealthController as unknown as new (...args: unknown[]) => HealthController;
  return new Ctor(config, prisma, redis, market, freshness);
}

async function check(report: unknown, streamEnabled = true) {
  const res = makeRes();
  await makeController(report, streamEnabled).check(res as never);
  return res;
}

describe('GET /api/health reports data freshness, not only process liveness (reviews#57)', () => {
  it('returns 503 status stale with bar ages when the last evaluated closed bar is older than interval + 15 min (reviews#57)', async () => {
    const res = await check(STALE);
    expect(res.statusCode).toBe(503);
    expect(res.body.status).toBe('stale');
    expect(res.body.bars).toEqual(
      expect.objectContaining({
        status: 'stale',
        reasons: ['TF_BAR_STALE'],
        timeframe: '4h',
        lastClosedBarAgeSec: 107 * 3600,
        maxAgeSec: 4 * 3600 + 900,
        d1LastClosedBarAgeSec: 3600,
      }),
    );
  });

  it('returns 200 ok and exposes bar freshness when the evaluated bars are fresh', async () => {
    const res = await check(FRESH);
    expect(res.statusCode).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.bars.status).toBe('fresh');
    expect(res.body.bars.lastClosedBarAgeSec).toBe(120);
  });

  it('returns 200 warming while the first evaluation after boot is pending', async () => {
    const res = await check(WARMING);
    expect(res.statusCode).toBe(200);
    expect(res.body.status).toBe('warming');
    expect(res.body.bars.status).toBe('warming');
  });

  it('MARKET_STREAM_ENABLED=false (no bot loop): bar freshness never turns health 503', async () => {
    const res = await check(STALE, false);
    expect(res.statusCode).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.bars.status).toBe('disabled');
  });
});

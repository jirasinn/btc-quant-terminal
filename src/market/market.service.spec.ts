import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import WebSocket from 'ws';
import { BTC_WS_RECONNECTED_EVENT, KlineFetchError, MarketService } from './market.service';

describe('MarketService WS staleness watchdog (E-M2)', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('does NOT treat pong frames as live market data and terminates zombie sockets stale >45s', () => {
    jest.useFakeTimers();
    const baseTime = Date.UTC(2026, 11, 7, 1, 0, 0);
    jest.setSystemTime(baseTime);

    const config = {
      get: jest.fn((_k: string, def?: string) => (def === 'true' ? 'false' : def)),
    } as unknown as ConfigService;

    const svc = new MarketService(config, new EventEmitter2());
    const terminateMock = jest.fn();
    const pingMock = jest.fn();

    const fakeWs = {
      readyState: WebSocket.OPEN,
      terminate: terminateMock,
      ping: pingMock,
    } as unknown as WebSocket;

    (svc as any).ws = fakeWs;
    (svc as any).connected = true;
    (svc as any).lastDataAt = baseTime;

    // Advance 30s and simulate pong arriving via real handler (no market data frames!)
    jest.setSystemTime(baseTime + 30_000);
    svc.handleWsPong();

    // Advance past 45s (50s since last real market frame, only 20s since pong)
    jest.setSystemTime(baseTime + 50_000);
    expect(svc.isFeedHealthy(45_000)).toBe(false);

    (svc as any).checkWsHealth();
    expect(terminateMock).toHaveBeenCalledTimes(1);
  });

  it('emits BTC_WS_RECONNECTED_EVENT on EVERY WS open including the first (P0-1)', () => {
    const config = {
      get: jest.fn((_k: string, def?: string) => (def === 'true' ? 'false' : def)),
    } as unknown as ConfigService;
    const events = new EventEmitter2();
    const emitted: string[] = [];
    events.on(BTC_WS_RECONNECTED_EVENT, () => emitted.push('open'));

    const svc = new MarketService(config, events);
    expect((svc as any).hasConnectedOnce).toBe(false);

    // Trigger ws 'open' logic directly
    (svc as any).handleWsOpen();
    expect(emitted).toEqual(['open']);
    (svc as any).handleWsOpen();
    expect(emitted).toEqual(['open', 'open']);
  });

  it('paginates get1mKlinesSince beyond 1000 bars and throws KlineFetchError on HTTP error/timeout (P0-1)', async () => {
    const config = {
      get: jest.fn((_k: string, def?: string) => (def === 'true' ? 'false' : def)),
    } as unknown as ConfigService;
    const svc = new MarketService(config, new EventEmitter2());

    const startMs = Date.UTC(2026, 11, 8, 0, 0, 0);
    const page1 = Array.from({ length: 1000 }, (_, i) => [
      startMs + i * 60_000,
      '90000',
      '90100',
      '89900',
      '90050',
      '10',
    ]);
    const page2 = [
      [startMs + 1000 * 60_000, '90050', '90200', '90000', '90150', '12'],
      [startMs + 1001 * 60_000, '90150', '90300', '90100', '90250', '15'],
    ];

    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => page1,
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => page2,
      } as unknown as Response);

    const bars = await svc.get1mKlinesSince(startMs, startMs + 1002 * 60_000);
    expect(bars).toHaveLength(1002);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // HTTP 400 -> must throw KlineFetchError immediately instead of returning []
    fetchSpy.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({}),
    } as unknown as Response);
    await expect(svc.get1mKlinesSince(startMs, startMs + 120_000)).rejects.toThrow(KlineFetchError);
  });
});

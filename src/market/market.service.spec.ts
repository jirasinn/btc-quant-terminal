import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import WebSocket from 'ws';
import { MarketService } from './market.service';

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
});

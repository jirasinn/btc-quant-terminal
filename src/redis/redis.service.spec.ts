import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from './redis.service';

/**
 * acquireOnceKey is the per-bar entry dedupe (bot.service). These tests never open a connection:
 * REDIS_URL is unset, and the "Redis is up" cases inject a fake client. reviews#77
 */
function makeService(strict: boolean, client?: Record<string, unknown>): RedisService {
  const config = {
    get: (key: string, def?: string) => (key === 'STRICT_REDIS_LOCKS' ? String(strict) : def),
  } as unknown as ConfigService;
  const svc = new RedisService(config);
  if (client) (svc as unknown as { client: unknown }).client = client;
  return svc;
}

describe('RedisService.acquireOnceKey', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('in-memory mode (no REDIS_URL): one claim per key per TTL, and a new claim after expiry', async () => {
    const svc = makeService(false);
    await svc.onModuleInit(); // REDIS_URL unset -> stays in memory, no connection attempt
    expect(svc.getMode()).toBe('memory');

    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(await svc.acquireOnceKey('bar:1', 60)).toBe(true);
    expect(await svc.acquireOnceKey('bar:1', 60)).toBe(false);
    expect(await svc.acquireOnceKey('bar:2', 60)).toBe(true);

    now.mockReturnValue(1_000_000 + 59_999);
    expect(await svc.acquireOnceKey('bar:1', 60)).toBe(false);
    now.mockReturnValue(1_000_000 + 60_001);
    expect(await svc.acquireOnceKey('bar:1', 60)).toBe(true);
  });

  it('releaseKey frees the claim', async () => {
    const svc = makeService(false);
    expect(await svc.acquireOnceKey('bar:3', 60)).toBe(true);
    await svc.releaseKey('bar:3');
    expect(await svc.acquireOnceKey('bar:3', 60)).toBe(true);
  });

  it('strict mode fails closed while Redis is not ready', async () => {
    const svc = makeService(true, { status: 'reconnecting' });
    expect(await svc.acquireOnceKey('bar:4', 60)).toBe(false);
    expect(await svc.acquireOnceKey('bar:4', 60)).toBe(false);
  });

  it('ready client: uses SET NX EX and honours its answer', async () => {
    const set = jest.fn().mockResolvedValueOnce('OK').mockResolvedValueOnce(null);
    const svc = makeService(true, { status: 'ready', set });
    expect(await svc.acquireOnceKey('bar:5', 120)).toBe(true);
    expect(await svc.acquireOnceKey('bar:5', 120)).toBe(false);
    expect(set).toHaveBeenCalledWith('bar:5', '1', 'EX', 120, 'NX');
  });

  it('a Redis error fails closed in strict mode and falls back to a one-time memory claim otherwise', async () => {
    const set = jest.fn().mockRejectedValue(new Error('ECONNRESET'));
    const strict = makeService(true, { status: 'ready', set });
    expect(await strict.acquireOnceKey('bar:6', 60)).toBe(false);

    const lenient = makeService(false, { status: 'ready', set });
    expect(await lenient.acquireOnceKey('bar:6', 60)).toBe(true);
    expect(await lenient.acquireOnceKey('bar:6', 60)).toBe(false);
  });

  it('claimOnce tells "already claimed" apart from "could not ask Redis" (reviews#85)', async () => {
    const set = jest.fn().mockResolvedValueOnce('OK').mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('OOM'));
    const svc = makeService(true, { status: 'ready', set });
    expect(await svc.claimOnce('bar:7', 60)).toBe('ACQUIRED');
    expect(await svc.claimOnce('bar:7', 60)).toBe('ALREADY_CLAIMED');
    expect(await svc.claimOnce('bar:7', 60)).toBe('ERROR');
    expect(await makeService(true, { status: 'reconnecting' }).claimOnce('bar:7', 60)).toBe('ERROR');

    const memory = makeService(false);
    expect(await memory.claimOnce('bar:7', 60)).toBe('ACQUIRED');
    expect(await memory.claimOnce('bar:7', 60)).toBe('ALREADY_CLAIMED');
  });
});

import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DEADMAN_TIMEOUT_MS, DeadmanService } from './deadman.service';

const TOKEN = '0f9a7c2e-1111-4222-8333-944455556666';
const URL_OK = `https://hc-ping.com/${TOKEN}`;

function svc(url: string | undefined) {
  const config = { get: jest.fn((k: string) => (k === 'DEADMAN_PING_URL' ? url : undefined)) } as unknown as ConfigService;
  return new DeadmanService(config);
}

function okResponse(status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => 'OK' } as unknown as Response;
}

describe('DeadmanService: optional off-box heartbeat ping (reviews#59)', () => {
  let fetchSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(okResponse());
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('DEADMAN_PING_URL unset: disabled, never calls fetch', async () => {
    const s = svc(undefined);
    expect(s.isEnabled()).toBe(false);
    await expect(s.ping('success')).resolves.toBe(false);
    await expect(s.ping('fail')).resolves.toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('success ping is a plain GET of the configured URL: no body, no query, no account data', async () => {
    await expect(svc(URL_OK).ping('success')).resolves.toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [target, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(target).toBe(URL_OK);
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    expect(init.headers).toBeUndefined();
    expect(init.signal).toBeDefined();
  });

  it('fail ping hits the healthchecks.io /fail variant (trailing slash tolerated)', async () => {
    await svc(URL_OK).ping('fail');
    await svc(`${URL_OK}/`).ping('fail');
    expect(fetchSpy.mock.calls.map((c) => c[0])).toEqual([`${URL_OK}/fail`, `${URL_OK}/fail`]);
  });

  it('an invalid or non-http(s) URL disables the ping and the log never contains the URL token', async () => {
    for (const bad of [`ftp://hc-ping.com/${TOKEN}`, `not a url ${TOKEN}`]) {
      const s = svc(bad);
      expect(s.isEnabled()).toBe(false);
      await s.ping('success');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    for (const call of errorSpy.mock.calls) expect(String(call[0])).not.toContain(TOKEN);
  });

  it('non-2xx and network errors resolve false and warn with the host only (never reject, never leak the token)', async () => {
    fetchSpy.mockResolvedValueOnce(okResponse(404));
    await expect(svc(URL_OK).ping('success')).resolves.toBe(false);
    fetchSpy.mockRejectedValueOnce(new Error(`connect ECONNREFUSED ${URL_OK}`));
    await expect(svc(URL_OK).ping('success')).resolves.toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    for (const call of warnSpy.mock.calls) {
      expect(String(call[0])).toContain('hc-ping.com');
      expect(String(call[0])).not.toContain(TOKEN);
    }
  });

  it('a hanging monitor is aborted after the short timeout and resolves false', async () => {
    jest.useFakeTimers();
    let seen: AbortSignal | undefined;
    fetchSpy.mockImplementation((_u: string, init: RequestInit) => {
      seen = init.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    const p = svc(URL_OK).ping('success');
    expect(DEADMAN_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    jest.advanceTimersByTime(DEADMAN_TIMEOUT_MS);
    await expect(p).resolves.toBe(false);
    expect(seen?.aborted).toBe(true);
  });
});

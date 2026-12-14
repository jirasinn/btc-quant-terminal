import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  ApiKeyGuard,
  extractProvidedKey,
  IS_PUBLIC_KEY,
  isAuthorized,
  productionApiKeyProblem,
} from './api-key.guard';

/** API key guard is the only gate in front of open/close/kill-switch/transfer endpoints. reviews#77 */
describe('api-key guard', () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, API_KEY: process.env.API_KEY };
  const setEnv = (nodeEnv: string | undefined, apiKey: string | undefined) => {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    if (apiKey === undefined) delete process.env.API_KEY;
    else process.env.API_KEY = apiKey;
  };
  afterEach(() => setEnv(saved.NODE_ENV, saved.API_KEY));

  const GOOD_KEY = 'k'.repeat(32);

  it('production refuses a missing or short API_KEY and accepts a long one', () => {
    setEnv('production', undefined);
    expect(productionApiKeyProblem()).toBe('API_KEY is not set');
    setEnv('production', '   ');
    expect(productionApiKeyProblem()).toBe('API_KEY is not set');
    setEnv('production', 'short-key');
    expect(productionApiKeyProblem()).toBe('API_KEY is shorter than 16 characters');
    setEnv('production', GOOD_KEY);
    expect(productionApiKeyProblem()).toBeNull();
    setEnv('development', undefined);
    expect(productionApiKeyProblem()).toBeNull();
  });

  it('without API_KEY only non-production is open; with API_KEY the exact key is required', () => {
    setEnv('production', undefined);
    expect(isAuthorized('')).toBe(false);
    expect(isAuthorized('anything')).toBe(false);

    setEnv('development', undefined);
    expect(isAuthorized('')).toBe(true);

    setEnv('production', GOOD_KEY);
    expect(isAuthorized(GOOD_KEY)).toBe(true);
    expect(isAuthorized(`${GOOD_KEY}x`)).toBe(false);
    expect(isAuthorized('k'.repeat(31) + 'j')).toBe(false);
    expect(isAuthorized('')).toBe(false);

    setEnv('development', GOOD_KEY);
    expect(isAuthorized('')).toBe(false);
  });

  it('reads the key from X-API-Key or a Bearer token', () => {
    expect(extractProvidedKey({ 'x-api-key': ` ${GOOD_KEY} ` })).toBe(GOOD_KEY);
    expect(extractProvidedKey({ 'x-api-key': [GOOD_KEY, 'other'] })).toBe(GOOD_KEY);
    expect(extractProvidedKey({ authorization: `Bearer ${GOOD_KEY}` })).toBe(GOOD_KEY);
    expect(extractProvidedKey({ authorization: `Basic ${GOOD_KEY}` })).toBe('');
    expect(extractProvidedKey(undefined)).toBe('');
  });

  describe('ApiKeyGuard.canActivate', () => {
    class Controller {
      protectedRoute() {}
      publicRoute() {}
    }
    Reflect.defineMetadata(IS_PUBLIC_KEY, true, Controller.prototype.publicRoute);

    const ctx = (handler: () => void, headers: Record<string, string> = {}) =>
      ({
        getHandler: () => handler,
        getClass: () => Controller,
        switchToHttp: () => ({ getRequest: () => ({ headers }) }),
      }) as unknown as ExecutionContext;
    const guard = new ApiKeyGuard(new Reflector());

    beforeEach(() => setEnv('production', GOOD_KEY));

    it('rejects a protected route without the key and accepts it with the key', () => {
      expect(() => guard.canActivate(ctx(Controller.prototype.protectedRoute))).toThrow(UnauthorizedException);
      expect(() =>
        guard.canActivate(ctx(Controller.prototype.protectedRoute, { 'x-api-key': 'wrong-key-wrong-key' })),
      ).toThrow(UnauthorizedException);
      expect(guard.canActivate(ctx(Controller.prototype.protectedRoute, { 'x-api-key': GOOD_KEY }))).toBe(true);
    });

    it('lets @Public() routes through without a key', () => {
      expect(guard.canActivate(ctx(Controller.prototype.publicRoute))).toBe(true);
    });
  });
});

import { INestApplication, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ServeStaticModule } from '@nestjs/serve-static';
import { readFileSync } from 'fs';
import { AddressInfo } from 'net';
import { join } from 'path';
import { applySecurityHeaders, CONTENT_SECURITY_POLICY } from './security-headers';

function directive(csp: string, name: string): string[] | null {
  const part = csp
    .split(';')
    .map((p) => p.trim())
    .find((p) => p.split(/\s+/)[0] === name);
  return part ? part.split(/\s+/).slice(1) : null;
}

@Module({
  imports: [ServeStaticModule.forRoot({ rootPath: join(__dirname, '..', '..', 'public'), exclude: ['/api/{*path}'] })],
})
class StaticOnlyModule {}

describe('Security headers on the dashboard (reviews#81)', () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    // NestFactory (as main.ts): a TestingModule resolves ServeStatic's loader before the HTTP adapter exists
    app = await NestFactory.create(StaticOnlyModule, { logger: false });
    applySecurityHeaders(app); // same call main.ts makes before listen()
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('main.ts registers the headers before it starts listening (reviews#85)', () => {
    const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8');
    const call = main.search(/^ {2}applySecurityHeaders\(app\);/m);
    expect(call).toBeGreaterThan(0);
    expect(call).toBeLessThan(main.indexOf('app.listen('));
  });

  it('CSP only allows same-origin scripts: no CDN, no inline script, no eval', () => {
    const scriptSrc = directive(CONTENT_SECURITY_POLICY, 'script-src');
    expect(scriptSrc).toEqual(["'self'"]);
    expect(directive(CONTENT_SECURITY_POLICY, 'object-src')).toEqual(["'none'"]);
    expect(directive(CONTENT_SECURITY_POLICY, 'frame-ancestors')).toEqual(["'none'"]);
    expect(directive(CONTENT_SECURITY_POLICY, 'base-uri')).toEqual(["'self'"]);
    // Exfiltration path for a stolen key: fetch/XHR/WebSocket only back to this origin
    expect(directive(CONTENT_SECURITY_POLICY, 'connect-src')).toEqual(["'self'"]);
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/unpkg|unsafe-eval|upgrade-insecure-requests/);
  });

  it('the static dashboard (index.html and terminal.js) is served with the CSP and nosniff headers', async () => {
    for (const path of ['/', '/terminal.js']) {
      const res = await fetch(`${base}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    }
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain('BTC Quant');
  });
});

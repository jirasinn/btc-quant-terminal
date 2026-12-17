import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

// Static checks on the dashboard served from public/ (there is no browser test runner).
const PUBLIC_DIR = join(__dirname, '..', '..', 'public');
const VENDORED_CHART = 'vendor/lightweight-charts/4.2.1/lightweight-charts.standalone.production.js';
// sha256 of lightweight-charts@4.2.1 dist/lightweight-charts.standalone.production.js from the npm
// tarball (tarball integrity sha512-nE2zCZ5Gp7KZbVHUJi6QhQLkYRvYyxsQTnSLEXIFmc8iHOFBT4rk/Dbyecq+CLW59FNuoCPNOYjZnS63/uHDrA==)
const VENDORED_CHART_SHA256 = '197180bdf2185bb33f3cad878d0d29d2128b4fca96ed847a0de4dc64da1c5e97';
const CRLF = /\r\n/g;

const read = (rel: string) => readFileSync(join(PUBLIC_DIR, rel), 'utf8');

describe('Dashboard assets: no third-party script, no long-lived API key (reviews#81)', () => {
  it('index.html loads every script from the same origin (no CDN script that could read the key)', () => {
    const html = read('index.html');
    const scriptTags = html.match(/<script\b[^>]*>/gi) ?? [];
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const tag of scriptTags) {
      const src = /\bsrc="([^"]+)"/i.exec(tag)?.[1];
      expect(src).toBeDefined(); // no inline <script> blocks: CSP script-src 'self' would block them
      expect(src!.startsWith('/')).toBe(true);
    }
    expect(html).not.toMatch(/unpkg\.com|jsdelivr|cdnjs/i);
  });

  it('index.html has no inline event handlers (blocked by the CSP)', () => {
    expect(read('index.html')).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
  });

  it('the vendored chart library is byte-identical to the pinned lightweight-charts 4.2.1 release and ships its license', () => {
    // LF-normalised so a Windows autocrlf checkout hashes the same (the release file is LF-only)
    const lib = read(VENDORED_CHART).replace(CRLF, '\n');
    expect(createHash('sha256').update(lib, 'utf8').digest('hex')).toBe(VENDORED_CHART_SHA256);
    expect(read('index.html')).toContain(`src="/${VENDORED_CHART}"`);
    expect(existsSync(join(PUBLIC_DIR, 'vendor/lightweight-charts/4.2.1/LICENSE'))).toBe(true);
    expect(read('vendor/lightweight-charts/4.2.1/NOTICE')).toContain('TradingView');
  });

  it('terminal.js keeps the API key only in sessionStorage and deletes any old localStorage copy', () => {
    const js = read('terminal.js');
    expect(js).not.toMatch(/localStorage\.setItem\(\s*API_KEY_STORAGE/);
    expect(js).toMatch(/sessionStorage\.setItem\(\s*API_KEY_STORAGE/);
    expect(js).toMatch(/function getApiKey\(\) \{\s*return sessionStorage\.getItem\(API_KEY_STORAGE\)/);
    expect(js).toMatch(/localStorage\.removeItem\(\s*API_KEY_STORAGE\s*\)/);
  });
});

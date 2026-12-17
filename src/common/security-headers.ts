import { INestApplication } from '@nestjs/common';

/**
 * reviews#81: the dashboard holds an API key that can trade, so no script may run on this origin
 * except the files served from public/ (the chart library is vendored, not loaded from a CDN).
 * - script-src 'self': no CDN, no inline <script>, no inline on*= handlers, no eval
 * - connect-src 'self': fetch/XHR/Socket.IO only back to this origin (a stolen key cannot be posted elsewhere)
 * - style-src keeps 'unsafe-inline': index.html uses style="" attributes and lightweight-charts injects a
 *   <style> element; CSS cannot run script. Google Fonts CSS/fonts stay allowed.
 * No upgrade-insecure-requests: the dashboard is plain http over Tailscale.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

interface HeaderSink {
  setHeader(name: string, value: string): unknown;
}

/** Express middleware: sets the headers on every response (static dashboard files and /api). */
export function securityHeadersMiddleware(_req: unknown, res: HeaderSink, next: () => void): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  next();
}

/**
 * Registers the middleware on the underlying HTTP adapter. Call before listen(): middleware added
 * here runs before the static-file handler that ServeStaticModule registers during app init.
 */
export function applySecurityHeaders(app: INestApplication): void {
  app.use(securityHeadersMiddleware);
}

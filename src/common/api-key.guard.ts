import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { timingSafeEqual } from 'crypto';

export const IS_PUBLIC_KEY = 'isPublicRoute';
/** Marks a route as reachable without an API key (only the health probe uses this). */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const MIN_PRODUCTION_API_KEY_LENGTH = 16;

export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

export function configuredApiKey(): string {
  return process.env.API_KEY?.trim() ?? '';
}

/**
 * Returns a human-readable reason why the API key configuration is unsafe for production,
 * or null when it is acceptable. Used by bootstrap to refuse to start.
 */
export function productionApiKeyProblem(): string | null {
  if (!isProduction()) return null;
  const key = configuredApiKey();
  if (!key) return 'API_KEY is not set';
  if (key.length < MIN_PRODUCTION_API_KEY_LENGTH) {
    return `API_KEY is shorter than ${MIN_PRODUCTION_API_KEY_LENGTH} characters`;
  }
  return null;
}

/** Extracts the caller key from `X-API-Key` or `Authorization: Bearer <key>`. */
export function extractProvidedKey(
  headers: Record<string, string | string[] | undefined> | undefined,
): string {
  const h = headers ?? {};
  const raw = h['x-api-key'];
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw) && raw[0]) return raw[0].trim();
  const auth = h['authorization'];
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

/** Constant-time comparison (length mismatch returns early; only the length can leak). */
export function apiKeyMatches(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Decides whether a caller may proceed.
 * - API_KEY set: the caller must present the same key.
 * - API_KEY unset outside production (local workstation): allowed, with a startup warning.
 * - API_KEY unset in production: denied (bootstrap also refuses to start in that case).
 */
export function isAuthorized(providedKey: string): boolean {
  const expected = configuredApiKey();
  if (!expected) return !isProduction();
  return apiKeyMatches(providedKey, expected);
}

/**
 * Global guard (registered as APP_GUARD) — every /api route requires the key unless it is
 * decorated with @Public(). Static dashboard files are served by the static middleware and are
 * not affected; the dashboard sends the key it stores locally with every API call.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly reflector?: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector?.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler?.(),
      context.getClass?.(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<{
      headers?: Record<string, string | string[] | undefined>;
    }>();
    if (!isAuthorized(extractProvidedKey(req?.headers))) {
      throw new UnauthorizedException('Invalid or missing X-API-Key');
    }
    return true;
  }
}

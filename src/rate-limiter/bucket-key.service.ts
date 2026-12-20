import { createHash } from 'node:crypto';

/**
 * Builds Redis keys. The only place in the codebase that knows the key layout.
 *
 *   global:{route}
 *   user:{userId}:{route}
 *
 * Security: clients never control `route` (it is a key from the server-side policy
 * registry, validated at registration) and `userId` is normalised so an attacker cannot
 * inject separators, whitespace, glob characters or megabyte-long keys.
 */

const SAFE_ROUTE = /^\/[A-Za-z0-9/_-]{0,127}$/;
const SAFE_ID = /^[A-Za-z0-9_.:@-]{1,128}$/;

export function assertValidRouteKey(route: string): void {
  if (!SAFE_ROUTE.test(route)) {
    throw new Error(`invalid route key "${route}": must match ${SAFE_ROUTE}`);
  }
}

export class BucketKeyService {
  globalKey(route: string): string {
    return `global:${route}`;
  }

  userKey(userId: string, route: string): string {
    return `user:${this.normalizeId(userId)}:${route}`;
  }

  /**
   * Safe ids pass through unchanged (so `user:123:/api/test` stays human-readable).
   * Anything else is replaced by a fixed-length digest: deterministic, so the same
   * input always maps to the same bucket, but it can never break key structure.
   * '/' is not in the safe set, so the first '/' in a key always starts the route part.
   */
  normalizeId(id: string): string {
    if (SAFE_ID.test(id)) return id;
    return `h_${createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
  }
}

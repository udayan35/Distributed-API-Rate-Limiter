import { assertValidRouteKey } from '../rate-limiter/bucket-key.service';
import type { RoutePolicy } from '../rate-limiter/rate-limiter.types';

export interface PolicyOverrides {
  global?: { capacity: number; refillRate: number } | undefined;
  user?: { capacity: number; refillRate: number } | undefined;
}

export function buildDefaultPolicy(overrides: PolicyOverrides = {}): RoutePolicy {
  const policy: RoutePolicy = {
    route: '/api/test',
    global: overrides.global ?? { capacity: 1000, refillRate: 100 },
    user: overrides.user ?? { capacity: 20, refillRate: 10 },
    defaultCost: 1,
  };
  assertValidRouteKey(policy.route);
  for (const bucket of [policy.global, policy.user]) {
    if (!(bucket.capacity > 0) || !(bucket.refillRate > 0)) {
      throw new Error('rate-limit capacity and refill rate must be greater than zero');
    }
  }
  return policy;
}

/** Parses "capacity:refillPerSecond", e.g. "1000:100". */
export function parseBucketSpec(
  name: string,
  raw: string,
): { capacity: number; refillRate: number } {
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(raw.trim());
  if (!m) throw new Error(`${name} must look like "<capacity>:<refillPerSecond>", got "${raw}"`);
  return { capacity: Number(m[1]), refillRate: Number(m[2]) };
}

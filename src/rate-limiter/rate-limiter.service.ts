import type Redis from 'ioredis';
import { registerTokenBucketScript, type TokenBucketScript } from '../redis/redis.script';
import { BucketKeyService } from './bucket-key.service';
import {
  InvalidCostError,
  type RateLimitReason,
  type RateLimitResult,
  RateLimiterUnavailableError,
  UnknownRouteError,
  type RoutePolicy,
} from './rate-limiter.types';

export interface RateLimiterOptions {
  redis: Redis;
  policy: RoutePolicy;
  /** Added to every bucket TTL on top of its time-to-full. */
  ttlMarginMs: number;
  /** Absolute ceiling for a single request's cost. */
  maxCost: number;
  keys?: BucketKeyService;
}

/**
 * HTTP-agnostic rate limiter. Knows about policies, keys and the Lua script; knows
 * nothing about Express. Usable from a worker, a queue consumer, a CLI, etc.
 */
export class RateLimiterService {
  private readonly redis: Redis;
  private readonly policy: RoutePolicy;
  private readonly keys: BucketKeyService;
  private readonly script: TokenBucketScript;
  private readonly ttlMarginMs: number;
  private readonly maxCost: number;

  constructor(opts: RateLimiterOptions) {
    this.redis = opts.redis;
    this.policy = opts.policy;
    this.keys = opts.keys ?? new BucketKeyService();
    this.ttlMarginMs = opts.ttlMarginMs;
    this.maxCost = opts.maxCost;
    this.script = registerTokenBucketScript(this.redis);
  }

  getPolicy(route: string): RoutePolicy {
    if (route !== this.policy.route) throw new UnknownRouteError(route);
    return this.policy;
  }

  /**
   * Atomically checks and (if allowed) consumes `cost` tokens from BOTH the global bucket of
   * `route` and the bucket of `userId` on `route`.
   *
   * @throws RateLimiterUnavailableError if Redis cannot be reached / errors. The caller
  *         the HTTP layer returns 503.
   * @throws UnknownRouteError / InvalidCostError for programmer errors.
   */
  async check(userId: string, route: string, cost?: number): Promise<RateLimitResult> {
    const policy = this.getPolicy(route);
    const effectiveCost = cost ?? policy.defaultCost;
    this.assertCost(effectiveCost, policy);

    const globalKey = this.keys.globalKey(route);
    const userKey = this.keys.userKey(userId, route);

    let raw: unknown;
    try {
      raw = await this.script(
        [globalKey, userKey],
        [
          policy.global.capacity,
          policy.global.refillRate,
          policy.user.capacity,
          policy.user.refillRate,
          effectiveCost,
          this.ttlMarginMs,
        ],
      );
    } catch (err) {
      throw new RateLimiterUnavailableError(err);
    }
    return this.parse(raw, policy, effectiveCost);
  }

  private assertCost(cost: number, policy: RoutePolicy): void {
    if (!Number.isInteger(cost) || cost < 1) {
      throw new InvalidCostError(`cost must be a positive integer, got ${cost}`);
    }
    if (cost > this.maxCost) {
      throw new InvalidCostError(`cost ${cost} exceeds RATE_LIMIT_MAX_COST (${this.maxCost})`);
    }
    // A cost larger than a bucket can hold could never be admitted, and would otherwise
    // produce a misleading "retry later".
    const ceiling = Math.min(policy.global.capacity, policy.user.capacity);
    if (cost > ceiling) {
      throw new InvalidCostError(`cost ${cost} exceeds bucket capacity (${ceiling}) for ${policy.route}`);
    }
  }

  private parse(raw: unknown, policy: RoutePolicy, cost: number): RateLimitResult {
    if (!Array.isArray(raw) || raw.length !== 6) {
      throw new Error(`unexpected token-bucket script reply: ${JSON.stringify(raw)}`);
    }
    const [allowed, reason, gRem, uRem, retry, reset] = raw as [number, string, number, number, number, number];
    if (reason !== 'allowed' && reason !== 'global_limit' && reason !== 'user_limit') {
      throw new Error(`unexpected rate-limit reason: ${String(reason)}`);
    }
    return {
      allowed: allowed === 1,
      reason: reason as RateLimitReason,
      globalRemaining: Number(gRem),
      userRemaining: Number(uRem),
      retryAfterSeconds: Number(retry),
      resetAfterSeconds: Number(reset),
      globalLimit: policy.global.capacity,
      userLimit: policy.user.capacity,
      cost,
    };
  }
}

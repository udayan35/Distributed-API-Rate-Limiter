export interface BucketConfig {
  /** Maximum tokens the bucket can hold (== maximum burst size). */
  capacity: number;
  /** Tokens added per second (== sustained rate). */
  refillRate: number;
}

export interface RoutePolicy {
  /** Canonical route key, e.g. "/api/test". Used in Redis keys; NEVER the raw request URL. */
  route: string;
  global: BucketConfig;
  user: BucketConfig;
  /** Tokens one request to this route consumes unless the caller overrides it. */
  defaultCost: number;
}

export type RateLimitReason = 'allowed' | 'global_limit' | 'user_limit';

export interface RateLimitResult {
  allowed: boolean;
  reason: RateLimitReason;
  /** Whole tokens left in the shared global bucket. */
  globalRemaining: number;
  /** Whole tokens left in this user's bucket. */
  userRemaining: number;
  /** Seconds the client should wait before retrying (0 when allowed). */
  retryAfterSeconds: number;
  /** Seconds until the user's bucket is completely full again. */
  resetAfterSeconds: number;
  globalLimit: number;
  userLimit: number;
  cost: number;
}

/** Redis was unreachable, timed out, or returned an error. Distinct from a 429. */
export class RateLimiterUnavailableError extends Error {
  constructor(public readonly originalError: unknown) {
    super('rate limiter backend unavailable');
    this.name = 'RateLimiterUnavailableError';
  }
}

export class UnknownRouteError extends Error {
  constructor(route: string) {
    super(`no rate-limit policy registered for route "${route}"`);
    this.name = 'UnknownRouteError';
  }
}

export class InvalidCostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidCostError';
  }
}

import type { RequestHandler, Response } from 'express';
import type { RateLimiterService } from '../rate-limiter/rate-limiter.service';
import {
  RateLimiterUnavailableError,
  type RateLimitResult,
} from '../rate-limiter/rate-limiter.types';
import { toResetSeconds, toRetryAfterSeconds } from '../utils/retry-after';

export interface RateLimitMiddlewareDeps {
  rateLimiter: RateLimiterService;
}

export interface RateLimitMiddlewareOptions {
  /** Overrides the policy's defaultCost for this handler. */
  cost?: number;
}

/**
 * POLICY enforcement. Reads the identity produced by the authentication middleware and the
 * route's policy, asks the RateLimiterService for a decision, and translates it to HTTP.
 *
 * `route` is a canonical key chosen by the developer at wiring time. It is never derived
 * from the request URL, so clients cannot influence Redis key names or cardinality.
 */
export function rateLimitMiddleware(
  deps: RateLimitMiddlewareDeps,
  route: string,
  options: RateLimitMiddlewareOptions = {},
): RequestHandler {
  deps.rateLimiter.getPolicy(route);

  return async (req, res, next) => {
    const identity = req.user;
    if (!identity) {
      return next(new Error('rateLimitMiddleware requires authentication middleware to run first'));
    }

    let result: RateLimitResult;
    try {
      result = await deps.rateLimiter.check(identity.id, route, options.cost);
    } catch (err) {
      if (!(err instanceof RateLimiterUnavailableError)) return next(err);

      res.setHeader('Retry-After', '1');
      res.status(503).json({
        error: 'service_unavailable',
        message: 'Rate limiter unavailable. Please retry shortly.',
      });
      return;
    }

    applyHeaders(res, result);
    if (result.allowed) {
      return next();
    }

    const retryAfter = toRetryAfterSeconds(result.retryAfterSeconds);
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({
      error: 'rate_limit_exceeded',
      reason: result.reason,
      message:
        result.reason === 'global_limit'
          ? 'The service is receiving too many requests. Please retry later.'
          : 'You have exceeded your request limit. Please retry later.',
      retryAfterSeconds: retryAfter,
    });
  };
}

/**
 * X-RateLimit-* describe the MORE constrained of the two buckets, since that is the one the
 * client will actually hit first. X-RateLimit-Reset is delta-seconds until the user bucket
 * is full again (not an epoch timestamp).
 */
function applyHeaders(res: Response, r: RateLimitResult): void {
  const userIsBinding = r.userRemaining <= r.globalRemaining;
  res.setHeader('X-RateLimit-Limit', String(userIsBinding ? r.userLimit : r.globalLimit));
  res.setHeader('X-RateLimit-Remaining', String(Math.min(r.userRemaining, r.globalRemaining)));
  res.setHeader('X-RateLimit-Reset', String(toResetSeconds(r.resetAfterSeconds)));
}


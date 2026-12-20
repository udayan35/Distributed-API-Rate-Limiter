import type { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { HttpError } from './error.middleware';

/**
 * IDENTITY only. This file answers "who is calling?" and nothing else.
 * It knows nothing about limits, buckets or Redis; the rate-limit middleware consumes
 * `req.user.id` and applies policy separately.
 */

export interface AuthOptions {
  jwtSecret: string;
  /** If true, requests without credentials are identified by client IP. */
  allowAnonymous: boolean;
}

const MAX_SUB_LENGTH = 128;
const ANON_PREFIX = 'anon:';

export function signToken(userId: string, secret: string, expiresInSeconds = 3600): string {
  return jwt.sign({}, secret, { algorithm: 'HS256', subject: userId, expiresIn: expiresInSeconds });
}

export function authentication(opts: AuthOptions): RequestHandler {
  return (req, _res, next) => {
    const header = req.header('authorization');

    if (!header) {
      if (opts.allowAnonymous) {
        // req.ip honours Express' `trust proxy` setting. If it is misconfigured, clients can
        // spoof X-Forwarded-For and mint unlimited anonymous buckets (see README, Security).
        req.user = { id: `${ANON_PREFIX}${req.ip ?? 'unknown'}`, kind: 'anonymous' };
        return next();
      }
      return next(
        new HttpError(401, 'unauthorized', 'Authentication required', { 'WWW-Authenticate': 'Bearer' }),
      );
    }

    const match = /^Bearer ([A-Za-z0-9._~+/=-]+)$/.exec(header);
    if (!match || !match[1]) {
      return next(
        new HttpError(401, 'unauthorized', 'Malformed Authorization header', { 'WWW-Authenticate': 'Bearer' }),
      );
    }

    try {
      // Pin the algorithm: prevents "alg: none" and RS/HS confusion attacks.
      const payload = jwt.verify(match[1], opts.jwtSecret, { algorithms: ['HS256'] });
      const sub = typeof payload === 'object' ? payload.sub : undefined;
      if (typeof sub !== 'string' || sub.length === 0 || sub.length > MAX_SUB_LENGTH || sub.startsWith(ANON_PREFIX)) {
        throw new Error('invalid subject');
      }
      req.user = { id: sub, kind: 'user' };
      return next();
    } catch {
      // A presented-but-bad token is always rejected; we never silently downgrade to anonymous.
      return next(
        new HttpError(401, 'unauthorized', 'Invalid or expired token', {
          'WWW-Authenticate': 'Bearer error="invalid_token"',
        }),
      );
    }
  };
}

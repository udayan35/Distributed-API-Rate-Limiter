import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type Redis from 'ioredis';

export const TOKEN_BUCKET_LUA = readFileSync(
  join(__dirname, '..', 'rate-limiter', 'lua', 'token-bucket.lua'),
  'utf8',
);

export type TokenBucketScript = (
  keys: [globalKey: string, userKey: string],
  args: [
    globalCapacity: number,
    globalRefillRate: number,
    userCapacity: number,
    userRefillRate: number,
    cost: number,
    ttlMarginMs: number,
  ],
) => Promise<unknown>;

/**
 * Registers the script with ioredis. ioredis computes the SHA1, sends EVALSHA, and
 * transparently falls back to EVAL (which also caches the script) on NOSCRIPT, so a
 * Redis restart or SCRIPT FLUSH does not break the limiter.
 */
export function registerTokenBucketScript(redis: Redis): TokenBucketScript {
  redis.defineCommand('tokenBucket', { numberOfKeys: 2, lua: TOKEN_BUCKET_LUA });
  const cmd = redis as unknown as {
    tokenBucket: (...args: (string | number)[]) => Promise<unknown>;
  };
  return (keys, args) => cmd.tokenBucket(...keys, ...args);
}

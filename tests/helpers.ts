import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type Redis from 'ioredis';
import { createApp } from '../src/app';
import { type AppConfig, loadConfig } from '../src/config/config';
import { signToken } from '../src/middleware/authentication.middleware';
import { RateLimiterService } from '../src/rate-limiter/rate-limiter.service';
import type { RoutePolicy } from '../src/rate-limiter/rate-limiter.types';
import { createRedisClient } from '../src/redis/redis.client';

// WARNING: the suite FLUSHES this database. Use a throwaway Redis / DB index.
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379/15';
export const JWT_SECRET = 'test-secret-test-secret-test-secret-123';
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function testConfig(env: Record<string, string> = {}): AppConfig {
  return loadConfig({
    NODE_ENV: 'test',
    JWT_SECRET,
    REDIS_URL: TEST_REDIS_URL,
    RATE_LIMIT_TTL_MARGIN_MS: '100',
    ...env,
  });
}

export async function connectRedis(url = TEST_REDIS_URL): Promise<Redis> {
  const redis = createRedisClient({ url, commandTimeoutMs: 1000 });
  await redis.connect();
  return redis;
}

/** A policy with a negligible refill by default so timing never influences results. */
export function policy(route: string, over: Partial<RoutePolicy> = {}): RoutePolicy {
  return {
    route,
    global: { capacity: 1000, refillRate: 0.001 },
    user: { capacity: 20, refillRate: 0.001 },
    defaultCost: 1,
    ...over,
  };
}

export function makeLimiter(redis: Redis, policies: RoutePolicy[], ttlMarginMs = 100) {
  if (policies.length !== 1) throw new Error('tests use one route policy');
  return { limiter: new RateLimiterService({ redis, policy: policies[0]!, ttlMarginMs, maxCost: 100 }) };
}

export interface Instance {
  url: string;
  redis: Redis;
  close: () => Promise<void>;
}

/**
 * Starts one API instance with its own Redis connection and HTTP listener.
 */
export async function startInstance(
  policies: RoutePolicy[],
  env: Record<string, string> = {},
  redisUrl = TEST_REDIS_URL,
): Promise<Instance> {
  const config = testConfig(env);
  const redis = createRedisClient({ url: redisUrl, commandTimeoutMs: 300 });
  if (redisUrl === TEST_REDIS_URL) await redis.connect();
  const { limiter } = makeLimiter(redis, policies, config.rateLimit.ttlMarginMs);
  const app = createApp({ config, redis, rateLimiter: limiter });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    redis,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      redis.disconnect();
    },
  };
}

export const tokenFor = (userId: string) => signToken(userId, JWT_SECRET);

export function get(base: string, path: string, userId: string): Promise<Response> {
  return fetch(`${base}${path}`, { headers: { authorization: `Bearer ${tokenFor(userId)}` } });
}

export async function redisNowMs(redis: Redis): Promise<number> {
  const [s, us] = await redis.time();
  return Number(s) * 1000 + Math.floor(Number(us) / 1000);
}

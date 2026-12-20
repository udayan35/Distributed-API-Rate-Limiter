import type Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectRedis, get, type Instance, policy, startInstance } from './helpers';

let redis: Redis;
beforeAll(async () => (redis = await connectRedis()));
afterAll(() => redis.disconnect());
beforeEach(() => redis.flushdb());

describe('concurrent requests', () => {
  it('admits exactly the global capacity across different users', async () => {
    const app = await startInstance([
      policy('/api/test', { global: { capacity: 50, refillRate: 0.001 }, user: { capacity: 1000, refillRate: 0.001 } }),
    ]);
    try {
      const responses = await Promise.all(
        Array.from({ length: 100 }, (_, i) => get(app.url, '/api/test', `user-${i}`)),
      );
      expect(responses.filter((response) => response.status === 200)).toHaveLength(50);
      expect(responses.filter((response) => response.status === 429)).toHaveLength(50);
    } finally {
      await app.close();
    }
  });

  it('admits exactly the user capacity for simultaneous requests', async () => {
    const app = await startInstance([
      policy('/api/test', { global: { capacity: 1000, refillRate: 0.001 }, user: { capacity: 10, refillRate: 0.001 } }),
    ]);
    try {
      const responses = await Promise.all(
        Array.from({ length: 100 }, () => get(app.url, '/api/test', 'same-user')),
      );
      expect(responses.filter((response) => response.status === 200)).toHaveLength(10);
      expect(responses.filter((response) => response.status === 429)).toHaveLength(90);
    } finally {
      await app.close();
    }
  });
});

describe('why Lua: a naive read-modify-write limiter is NOT safe', () => {
  it('lets far more than capacity through under concurrency (demonstration)', async () => {
    const key = 'naive:user';
    const capacity = 10;
    await redis.hset(key, { tokens: String(capacity) });

    // The classic bug: GET, decide in app code, SET. Many requests read before any writes.
    const naiveCheck = async () => {
      const tokens = Number(await redis.hget(key, 'tokens'));
      if (tokens >= 1) {
        await redis.hset(key, 'tokens', String(tokens - 1));
        return true;
      }
      return false;
    };
    const results = await Promise.all(Array.from({ length: 100 }, naiveCheck));
    const admitted = results.filter(Boolean).length;
    expect(admitted).toBeGreaterThan(capacity); // the race: this is what the Lua script prevents
  });
});

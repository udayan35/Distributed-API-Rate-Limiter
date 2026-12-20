import type Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectRedis, makeLimiter, policy, redisNowMs } from './helpers';

let redis: Redis;
beforeAll(async () => (redis = await connectRedis()));
afterAll(() => redis.disconnect());
beforeEach(() => redis.flushdb());

const R = '/api/test';
const tokens = async (key: string) => Number(await redis.hget(key, 'tokens'));

describe('atomic two-bucket decision: a rejection consumes nothing', () => {
  it('spec example: global=999, user=0 -> REJECTED, global stays 999', async () => {
    const { limiter } = makeLimiter(redis, [policy(R, { global: { capacity: 1000, refillRate: 0.001 }, user: { capacity: 20, refillRate: 0.001 } })]);
    const now = await redisNowMs(redis);
    await redis.hset('global:' + R, { tokens: '999', lastRefill: String(now) });
    await redis.hset('user:123:' + R, { tokens: '0', lastRefill: String(now) });

    const r = await limiter.check('123', R);
    expect(r).toMatchObject({ allowed: false, reason: 'user_limit', globalRemaining: 999, userRemaining: 0 });
    expect(await tokens('global:' + R)).toBeCloseTo(999, 1);
    expect(await tokens('user:123:' + R)).toBeCloseTo(0, 1);
  });

  it('spec example: global=0, user=19 -> REJECTED, user stays 19', async () => {
    const { limiter } = makeLimiter(redis, [policy(R)]);
    const now = await redisNowMs(redis);
    await redis.hset('global:' + R, { tokens: '0', lastRefill: String(now) });
    await redis.hset('user:123:' + R, { tokens: '19', lastRefill: String(now) });

    const r = await limiter.check('123', R);
    expect(r).toMatchObject({ allowed: false, reason: 'global_limit', globalRemaining: 0, userRemaining: 19 });
    expect(await tokens('user:123:' + R)).toBeCloseTo(19, 1);
    expect(await tokens('global:' + R)).toBeCloseTo(0, 1);
  });

  it('allowed requests consume exactly one token from BOTH buckets', async () => {
    const { limiter } = makeLimiter(redis, [policy(R)]);
    await limiter.check('u', R);
    await limiter.check('u', R);
    expect(await tokens('global:' + R)).toBeCloseTo(998, 1);
    expect(await tokens('user:u:' + R)).toBeCloseTo(18, 1);
  });

  it('repeated user-limit rejections never drain the global bucket', async () => {
    const { limiter } = makeLimiter(redis, [policy(R, { user: { capacity: 2, refillRate: 0.001 } })]);
    await limiter.check('u', R);
    await limiter.check('u', R); // global now 998
    for (let i = 0; i < 50; i++) expect((await limiter.check('u', R)).reason).toBe('user_limit');
    expect(await tokens('global:' + R)).toBeCloseTo(998, 1);
  });

  it('repeated global rejections never drain a user bucket (and create none for new users)', async () => {
    const { limiter } = makeLimiter(redis, [policy(R, { global: { capacity: 3, refillRate: 0.001 }, user: { capacity: 100, refillRate: 0.001 } })]);
    for (let i = 0; i < 3; i++) await limiter.check('A', R); // drains global; A at 97
    for (let i = 0; i < 50; i++) expect((await limiter.check('A', R)).reason).toBe('global_limit');
    expect(await tokens('user:A:' + R)).toBeCloseTo(97, 1);

    expect((await limiter.check('brand-new', R)).reason).toBe('global_limit');
    expect(await redis.exists('user:brand-new:' + R)).toBe(0);
  });

  it('a rejected multi-token request leaves both buckets unchanged', async () => {
    const { limiter } = makeLimiter(redis, [policy(R, { global: { capacity: 10, refillRate: 0.001 }, user: { capacity: 4, refillRate: 0.001 } })]);
    const r = await limiter.check('u', R, 4);
    expect(r.allowed).toBe(true); // user 0, global 6
    const rej = await limiter.check('u', R, 2);
    expect(rej).toMatchObject({ allowed: false, reason: 'user_limit', globalRemaining: 6, userRemaining: 0 });
    expect(await tokens('global:' + R)).toBeCloseTo(6, 1);
  });
});

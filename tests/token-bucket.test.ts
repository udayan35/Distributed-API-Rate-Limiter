import type Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BucketKeyService } from '../src/rate-limiter/bucket-key.service';
import { InvalidCostError, UnknownRouteError } from '../src/rate-limiter/rate-limiter.types';
import { connectRedis, makeLimiter, policy, sleep } from './helpers';

let redis: Redis;
beforeAll(async () => (redis = await connectRedis()));
afterAll(() => redis.disconnect());
beforeEach(() => redis.flushdb());

const R = '/api/test';

describe('token bucket (no HTTP)', () => {
  it('allows requests while tokens remain and reports remaining counts', async () => {
    const { limiter } = makeLimiter(redis, [policy(R, { user: { capacity: 5, refillRate: 0.001 } })]);
    const r = await limiter.check('u1', R);
    expect(r).toMatchObject({ allowed: true, reason: 'allowed', globalRemaining: 999, userRemaining: 4, retryAfterSeconds: 0 });
  });

  it('refills over time (Redis clock) and never beyond capacity', async () => {
    const { limiter } = makeLimiter(redis, [policy(R, { user: { capacity: 5, refillRate: 10 } })]);
    for (let i = 0; i < 5; i++) expect((await limiter.check('u', R)).allowed).toBe(true);
    expect((await limiter.check('u', R)).allowed).toBe(false);

    await sleep(300); // ~3 tokens at 10/s
    let admitted = 0;
    while ((await limiter.check('u', R)).allowed) admitted++;
    expect(admitted).toBeGreaterThanOrEqual(2);
    expect(admitted).toBeLessThanOrEqual(4);
  });

  it('capacity is a hard ceiling no matter how long the bucket idles', async () => {
    const { limiter } = makeLimiter(redis, [policy(R, { user: { capacity: 5, refillRate: 50 } })]);
    await limiter.check('u', R);
    await sleep(1000); // would refill 50 tokens if uncapped
    let admitted = 0;
    while ((await limiter.check('u', R)).allowed) admitted++;
    expect(admitted).toBe(5);
    const tokens = Number(await redis.hget('user:u:' + R, 'tokens'));
    expect(tokens).toBeLessThanOrEqual(5);
  });

  it('reports a sensible retryAfter', async () => {
    const { limiter } = makeLimiter(redis, [policy(R, { user: { capacity: 1, refillRate: 0.5 } })]);
    await limiter.check('u', R);
    const r = await limiter.check('u', R);
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe('user_limit');
    expect(r.retryAfterSeconds).toBe(2);
  });

  it('supports request cost > 1 and checks availability before consuming', async () => {
    const { limiter } = makeLimiter(redis, [policy(R, { user: { capacity: 10, refillRate: 0.001 } })]);
    expect((await limiter.check('u', R, 4)).userRemaining).toBe(6);
    expect((await limiter.check('u', R, 6)).userRemaining).toBe(0);
    expect((await limiter.check('u', R, 1)).allowed).toBe(false);

    // cost 3 against 2 remaining: rejected and nothing consumed anywhere
    const { limiter: l2 } = makeLimiter(redis, [policy('/api/c', { user: { capacity: 5, refillRate: 0.001 } })]);
    await l2.check('v', '/api/c', 3);
    const rej = await l2.check('v', '/api/c', 3);
    expect(rej).toMatchObject({ allowed: false, reason: 'user_limit', userRemaining: 2, globalRemaining: 997 });
    expect((await l2.check('v', '/api/c', 2)).allowed).toBe(true);
  });

  it('rejects invalid costs and unknown routes before touching Redis', async () => {
    const { limiter } = makeLimiter(redis, [policy(R, { user: { capacity: 5, refillRate: 1 } })]);
    await expect(limiter.check('u', R, 0)).rejects.toBeInstanceOf(InvalidCostError);
    await expect(limiter.check('u', R, 1.5)).rejects.toBeInstanceOf(InvalidCostError);
    await expect(limiter.check('u', R, 6)).rejects.toBeInstanceOf(InvalidCostError); // > capacity
    await expect(limiter.check('u', '/nope')).rejects.toBeInstanceOf(UnknownRouteError);
    expect(await redis.dbsize()).toBe(0);
  });

  it('inactive buckets expire (TTL = time-to-full + margin)', async () => {
    // capacity 2 @ 10/s: full again in 200ms; margin 100ms => key lives ~300ms after use.
    const { limiter } = makeLimiter(redis, [policy(R, { global: { capacity: 2, refillRate: 10 }, user: { capacity: 2, refillRate: 10 } })], 100);
    await limiter.check('u', R);
    const ttl = await redis.pttl('user:u:' + R);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(400);
    await sleep(600);
    expect(await redis.exists('user:u:' + R, 'global:' + R)).toBe(0);
    // And an expired bucket behaves as a full one.
    expect((await limiter.check('u', R)).userRemaining).toBe(1);
  });

  it('survives SCRIPT FLUSH (EVALSHA -> EVAL fallback)', async () => {
    const { limiter } = makeLimiter(redis, [policy(R)]);
    expect((await limiter.check('u', R)).allowed).toBe(true);
    await redis.script('FLUSH');
    expect((await limiter.check('u', R)).userRemaining).toBe(18);
  });

  it('stores buckets as hashes with tokens + lastRefill', async () => {
    const { limiter } = makeLimiter(redis, [policy(R)]);
    await limiter.check('123', R);
    const h = await redis.hgetall('user:123:' + R);
    expect(Number(h.tokens)).toBeCloseTo(19, 1);
    expect(Number(h.lastRefill)).toBeGreaterThan(1_600_000_000_000);
    expect(await redis.type('global:' + R)).toBe('hash');
  });
});

describe('BucketKeyService (key explosion / injection)', () => {
  const keys = new BucketKeyService();
  it('keeps safe ids readable', () => {
    expect(keys.userKey('123', '/api/test')).toBe('user:123:/api/test');
    expect(keys.globalKey('/api/test')).toBe('global:/api/test');
  });
  it('hashes hostile or oversized ids to a fixed-length, deterministic token', () => {
    const evil = ['a b', 'x/../global:/api/test', 'user:1\r\nFLUSHALL', '*', 'é', 'a'.repeat(5000)];
    for (const id of evil) {
      const k = keys.userKey(id, '/api/test');
      expect(k).toMatch(/^user:h_[0-9a-f]{32}:\/api\/test$/);
      expect(k).toBe(keys.userKey(id, '/api/test'));
    }
  });
});

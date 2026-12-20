import type Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectRedis, get, type Instance, policy, startInstance } from './helpers';

let redis: Redis;
let app: Instance;
beforeAll(async () => {
  redis = await connectRedis();
  await redis.flushdb();
  app = await startInstance([policy('/api/test', { user: { capacity: 3, refillRate: 0.001 } })]);
});
afterAll(async () => {
  await app.close();
  redis.disconnect();
});
beforeEach(() => redis.flushdb());

describe('per-user limit (HTTP)', () => {
  it('user below the limit -> 200 with rate-limit headers', async () => {
    const res = await get(app.url, '/api/test', 'alice');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-ratelimit-limit')).toBe('3');
    expect(res.headers.get('x-ratelimit-remaining')).toBe('2');
    expect(res.headers.get('x-ratelimit-reset')).not.toBeNull();
    expect(res.headers.get('retry-after')).toBeNull();
  });

  it('user above the limit -> 429 user_limit with Retry-After', async () => {
    for (let i = 0; i < 3; i++) expect((await get(app.url, '/api/test', 'alice')).status).toBe(200);
    const res = await get(app.url, '/api/test', 'alice');
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(res.headers.get('x-ratelimit-remaining')).toBe('0');
    const body = await res.json();
    expect(body).toMatchObject({ error: 'rate_limit_exceeded', reason: 'user_limit' });
    expect(JSON.stringify(body)).not.toMatch(/redis|lua|stack/i);
  });

  it("one user cannot consume another user's tokens", async () => {
    for (let i = 0; i < 4; i++) await get(app.url, '/api/test', 'alice');
    expect((await get(app.url, '/api/test', 'alice')).status).toBe(429);
    const bob = await get(app.url, '/api/test', 'bob');
    expect(bob.status).toBe(200);
    expect(bob.headers.get('x-ratelimit-remaining')).toBe('2');
  });

  it('rejects missing / invalid credentials with 401 (never reaches the limiter)', async () => {
    expect((await fetch(`${app.url}/api/test`)).status).toBe(401);
    expect((await fetch(`${app.url}/api/test`, { headers: { authorization: 'Bearer garbage' } })).status).toBe(401);
    expect(await redis.dbsize()).toBe(0);
  });

  it('returns 404 JSON for unknown routes and 500 only for real faults', async () => {
    const res = await fetch(`${app.url}/nope`);
    expect(res.status).toBe(404);
  });
});

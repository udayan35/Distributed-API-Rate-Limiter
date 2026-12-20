import type Redis from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectRedis, get, type Instance, policy, startInstance } from './helpers';

let redis: Redis;
let app: Instance;
beforeAll(async () => {
  redis = await connectRedis();
  await redis.flushdb();
  app = await startInstance([
    policy('/api/test', {
      global: { capacity: 5, refillRate: 0.001 },
      user: { capacity: 100, refillRate: 0.001 },
    }),
  ]);
});
afterAll(async () => {
  await app.close();
  redis.disconnect();
});
beforeEach(() => redis.flushdb());

describe('global limit (HTTP)', () => {
  it('global limit exceeded -> 429 global_limit', async () => {
    for (let i = 0; i < 5; i++) expect((await get(app.url, '/api/test', 'alice')).status).toBe(200);
    const res = await get(app.url, '/api/test', 'alice');
    expect(res.status).toBe(429);
    expect(((await res.json()) as { reason: string }).reason).toBe('global_limit');
  });

  it('many users collectively cannot exceed the global limit', async () => {
    const statuses: number[] = [];
    for (const u of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
      statuses.push((await get(app.url, '/api/test', u)).status);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(3);
    // each user individually was far below its own limit: the global bucket is the bottleneck
  });

  it('a user with a full personal bucket is still rejected when the global bucket is empty', async () => {
    for (const u of ['a', 'b', 'c', 'd', 'e']) await get(app.url, '/api/test', u);
    const res = await get(app.url, '/api/test', 'fresh-user');
    expect(res.status).toBe(429);
    expect(((await res.json()) as { reason: string }).reason).toBe('global_limit');
  });
});

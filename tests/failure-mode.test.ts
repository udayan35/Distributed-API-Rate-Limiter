import { afterEach, describe, expect, it } from 'vitest';
import { get, type Instance, policy, startInstance } from './helpers';

// Port 1 refuses connections: Redis is "down" for these instances.
const DEAD_REDIS = 'redis://127.0.0.1:1';
let app: Instance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('Redis failure behaviour', () => {
  it('returns 503 with Retry-After when Redis is unavailable', async () => {
    app = await startInstance([policy('/api/test')], {}, DEAD_REDIS);
    const res = await get(app.url, '/api/test', 'alice');
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('1');
    const text = await res.text();
    expect(text).not.toMatch(/redis|ECONNREFUSED|127\.0\.0\.1|stack/i);
    expect(JSON.parse(text).error).toBe('service_unavailable');
  });

  it('/ready reports redis_unavailable while /health stays up', async () => {
    app = await startInstance([policy('/api/test')], {}, DEAD_REDIS);
    expect((await fetch(`${app.url}/health`)).status).toBe(200);
    expect((await fetch(`${app.url}/ready`)).status).toBe(503);
  });
});

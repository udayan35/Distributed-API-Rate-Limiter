/**
 * Micro-benchmark of the limiter itself (no HTTP): decision latency + throughput against a
 * real Redis. Run: `REDIS_URL=redis://127.0.0.1:6379/15 npx tsx scripts/bench.ts`
 * Numbers depend entirely on your machine, network and Redis; record your own.
 */
import { buildDefaultPolicy } from '../src/config/rate-limit.config';
import { RateLimiterService } from '../src/rate-limiter/rate-limiter.service';
import { createRedisClient } from '../src/redis/redis.client';

async function main() {
  const redis = createRedisClient({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379/15', commandTimeoutMs: 2000 });
  await redis.connect();
  await redis.flushdb();
  const policy = buildDefaultPolicy({
    global: { capacity: 1e9, refillRate: 1e9 },
    user: { capacity: 1e9, refillRate: 1e9 },
  });
  const limiter = new RateLimiterService({ redis, policy, ttlMarginMs: 60_000, maxCost: 100 });

  const pct = (a: number[], p: number) => a[Math.min(a.length - 1, Math.floor(a.length * p))]!;
  for (const concurrency of [1, 16, 64]) {
    const total = 20_000;
    const lat: number[] = [];
    let next = 0;
    const t0 = process.hrtime.bigint();
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < total) {
          const i = next++;
          const s = process.hrtime.bigint();
          await limiter.check(`user-${i % 1000}`, '/api/test');
          lat.push(Number(process.hrtime.bigint() - s) / 1e6);
        }
      }),
    );
    const secs = Number(process.hrtime.bigint() - t0) / 1e9;
    lat.sort((a, b) => a - b);
    console.log(
      `concurrency=${String(concurrency).padStart(3)}  ${(total / secs).toFixed(0).padStart(7)} checks/s  ` +
        `p50=${pct(lat, 0.5).toFixed(2)}ms p95=${pct(lat, 0.95).toFixed(2)}ms p99=${pct(lat, 0.99).toFixed(2)}ms`,
    );
  }
  await redis.flushdb();
  redis.disconnect();
}
void main();

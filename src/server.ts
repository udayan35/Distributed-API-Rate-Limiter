import { createApp } from './app';
import { loadConfig } from './config/config';
import { buildDefaultPolicy } from './config/rate-limit.config';
import { RateLimiterService } from './rate-limiter/rate-limiter.service';
import { createRedisClient } from './redis/redis.client';

async function main(): Promise<void> {
  const config = loadConfig();
  const redis = createRedisClient(config.redis);
  try {
    await redis.connect();
  } catch (err) {
    console.error('Cannot connect to Redis:', err instanceof Error ? err.message : err);
    process.exit(1);
  }

  const policy = buildDefaultPolicy(config.rateLimit.policyOverrides);
  const rateLimiter = new RateLimiterService({
    redis,
    policy,
    ttlMarginMs: config.rateLimit.ttlMarginMs,
    maxCost: config.rateLimit.maxCost,
  });
  const app = createApp({ config, redis, rateLimiter });
  app.listen(config.port, () => console.log(`Server listening on port ${config.port}`));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('fatal startup error:', err instanceof Error ? err.message : err);
  process.exit(1);
});

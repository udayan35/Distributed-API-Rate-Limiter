import { z } from 'zod';
import { type PolicyOverrides, parseBucketSpec } from './rate-limit.config';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),

  REDIS_URL: z.string().default('redis://127.0.0.1:6379'),
  REDIS_PASSWORD: z.string().optional(),
  REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().min(10).default(200),

  GLOBAL_RATE_LIMIT: z.string().optional(),
  USER_RATE_LIMIT: z.string().optional(),
  RATE_LIMIT_TTL_MARGIN_MS: z.coerce.number().int().min(0).default(60_000),
  RATE_LIMIT_MAX_COST: z.coerce.number().int().min(1).default(100),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  ALLOW_ANONYMOUS: bool.default(false),
  ENABLE_DEV_TOKEN_ENDPOINT: bool.default(false),
});

export interface AppConfig {
  env: 'development' | 'test' | 'production';
  port: number;
  redis: { url: string; password: string | undefined; commandTimeoutMs: number };
  rateLimit: {
    ttlMarginMs: number;
    maxCost: number;
    policyOverrides: PolicyOverrides;
  };
  auth: {
    jwtSecret: string;
    allowAnonymous: boolean;
    enableDevTokenEndpoint: boolean;
  };
}

/** Pure: takes an env-like object so tests can build configs without touching process.env. */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  // Treat empty strings (common with docker-compose `${VAR:-}`) as unset.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`invalid configuration: ${msg}`);
  }
  const e = parsed.data;

  if (e.NODE_ENV === 'production' && e.ENABLE_DEV_TOKEN_ENDPOINT) {
    throw new Error('ENABLE_DEV_TOKEN_ENDPOINT must not be enabled when NODE_ENV=production');
  }

  return {
    env: e.NODE_ENV,
    port: e.PORT,
    redis: {
      url: e.REDIS_URL,
      password: e.REDIS_PASSWORD,
      commandTimeoutMs: e.REDIS_COMMAND_TIMEOUT_MS,
    },
    rateLimit: {
      ttlMarginMs: e.RATE_LIMIT_TTL_MARGIN_MS,
      maxCost: e.RATE_LIMIT_MAX_COST,
      policyOverrides: {
        global: e.GLOBAL_RATE_LIMIT ? parseBucketSpec('GLOBAL_RATE_LIMIT', e.GLOBAL_RATE_LIMIT) : undefined,
        user: e.USER_RATE_LIMIT ? parseBucketSpec('USER_RATE_LIMIT', e.USER_RATE_LIMIT) : undefined,
      },
    },
    auth: {
      jwtSecret: e.JWT_SECRET,
      allowAnonymous: e.ALLOW_ANONYMOUS,
      enableDevTokenEndpoint: e.ENABLE_DEV_TOKEN_ENDPOINT,
    },
  };
}

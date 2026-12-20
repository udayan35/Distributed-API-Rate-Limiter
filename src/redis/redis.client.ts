import Redis from 'ioredis';

export interface RedisOptions {
  url: string;
  password?: string | undefined;
  commandTimeoutMs: number;
}

/**
 * Creates a Redis client tuned for a latency-sensitive hot path:
 *  - enableOfflineQueue=false: when Redis is down, commands fail immediately instead of
 *    piling up in memory and answering seconds later.
 *  - commandTimeout: bounds the latency a slow Redis can add to a request.
 *  - maxRetriesPerRequest=1: no hidden per-command retry loops.
 *  - lazyConnect: connection is established explicitly via `connect()` at startup.
 */
export function createRedisClient(opts: RedisOptions): Redis {
  const client = new Redis(opts.url, {
    ...(opts.password ? { password: opts.password } : {}),
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    commandTimeout: opts.commandTimeoutMs,
    connectTimeout: 2_000,
    retryStrategy: (attempt) => Math.min(attempt * 100, 2_000),
  });

  // Without a listener, ioredis 'error' events would crash the process.
  client.on('error', (err) => console.error('Redis error:', err.message));
  return client;
}

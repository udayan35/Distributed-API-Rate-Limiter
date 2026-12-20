# Rate Limiter

A learning project that limits requests with Redis and a token-bucket algorithm. It has one protected endpoint and one API server. Redis stores a global bucket and a separate bucket for each user.

The two buckets are checked together by one Lua script. That makes the decision atomic: a request is either allowed and consumes one token from each bucket, or rejected without changing either bucket.

## Run It

Start the API and Redis with Docker:

```bash
docker compose up --build
```

In another terminal, get a demo token and make a request:

```bash
TOKEN=$(curl -s "http://localhost:8080/dev/token?userId=alice" | jq -r .token)
curl -i -H "Authorization: Bearer $TOKEN" http://localhost:8080/api/test
```

The demo token endpoint is enabled only by the local Compose configuration. Do not enable it in a public or production environment.

## Request Flow

1. Authentication verifies the JWT and sets the caller's user ID.
2. The rate-limit middleware calls `RateLimiterService` for `/api/test`.
3. The service sends the global and user bucket keys to Redis.
4. The Lua script refills both buckets, checks both, and consumes tokens only if both have enough.
5. The API returns `200` when allowed, `429` when a limit is reached, or `503` when Redis is unavailable.

## Token Bucket

Each bucket has a capacity and refill rate. Capacity controls the maximum burst; refill rate controls how quickly tokens return. A missing Redis key represents a full bucket, and idle bucket keys expire after they would have refilled.

The global bucket limits total traffic to the endpoint. The per-user bucket prevents one user from taking all of that capacity. The implementation is in [src/rate-limiter/lua/token-bucket.lua](src/rate-limiter/lua/token-bucket.lua); the TypeScript service that calls it is [src/rate-limiter/rate-limiter.service.ts](src/rate-limiter/rate-limiter.service.ts).

## Configuration

Copy `.env.example` to `.env` for local development, then set a JWT secret with at least 32 characters. Docker Compose has a local demo secret and enables the demo token endpoint for convenience.

| Setting | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | API port inside the container |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Redis connection |
| `GLOBAL_RATE_LIMIT` | `1000:100` | Global bucket capacity and refill per second |
| `USER_RATE_LIMIT` | `20:10` | Per-user bucket capacity and refill per second |
| `JWT_SECRET` | Required | HS256 signing secret |
| `ENABLE_DEV_TOKEN_ENDPOINT` | `false` | Enable local demo token creation |

Both rate-limit values use the format `capacity:refillPerSecond`.

## Tests

The tests use Redis database 15 by default and flush it, so point `TEST_REDIS_URL` at a disposable Redis database:

```bash
docker compose up -d redis
npm test
npm run typecheck
```

Tests cover token refill, global and per-user limits, atomic rejection, simultaneous requests, Redis failure, and bucket expiration.

## Project Scope

The basic version intentionally uses one API instance, one protected route, one fixed policy, and a single Redis failure response. Metrics, detailed request logging, graceful shutdown, Nginx, multiple API instances, and k6 load tests are left out to keep the project focused.

Possible extensions are adding another route policy, running multiple API instances against the same Redis, or measuring traffic with a load-testing tool.
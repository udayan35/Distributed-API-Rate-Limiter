# Rate Limiter: Low-Level Design and Interview Guide

## Purpose and Scope

This guide describes the current, simplified project. It is a TypeScript and Express API that uses Redis to limit requests with a token-bucket algorithm. The basic deployment has one API process, one protected route (`GET /api/test`), and one Redis service.

The API maintains two logical buckets for the route:

- A **global bucket**, shared by all callers, which caps total traffic.
- A **per-user bucket**, keyed by the authenticated user ID, which stops one caller from using the entire global allowance.

A request needs enough tokens in both buckets. One Redis Lua script checks both buckets atomically. If admitted, it consumes one token from each; if rejected, neither bucket is written.

This is a learning project, not a production-ready API gateway. The current version intentionally omits Nginx, multiple API containers, metrics, detailed request logging, graceful shutdown, and k6 load tests. Those are possible extensions, not part of the current design.

## A Quick Mental Model

Think of each bucket as a jar of tokens:

- `capacity` is the jar's maximum size and therefore its maximum burst.
- `refillRate` is how many tokens flow back into the jar each second.
- Every successful request costs one token by default.
- A caller must have a token in both the global jar and their own jar.

The Node application identifies the caller and asks the limiter to check the request. Redis performs the shared-state decision. Express turns the result into an HTTP response.

## Architecture and Responsibilities

### Startup path

1. `src/server.ts` loads and validates environment configuration.
2. It creates an ioredis client and connects. Startup exits if Redis cannot be reached.
3. `src/config/rate-limit.config.ts` builds one policy for `/api/test`, using environment overrides when supplied.
4. `RateLimiterService` receives the Redis client and policy. It registers the Lua script with ioredis.
5. `src/app.ts` builds the Express application and mounts health, readiness, optional demo-token, and protected API routes.
6. The server listens on the configured port.

### Request path

1. A client sends `GET /api/test` with a Bearer JWT.
2. `authentication.middleware.ts` verifies the token using HS256 and sets `req.user.id` from its subject.
3. `routes/test.routes.ts` attaches the rate-limit middleware to `/api/test`.
4. `rate-limit.middleware.ts` calls `RateLimiterService.check(userId, route, cost)`.
5. The service validates the cost and constructs the global and per-user Redis keys.
6. `redis.script.ts` invokes the registered Lua command. Redis executes the script without interleaving another command in the middle of it.
7. The service parses the script result. The middleware returns `429` if limited, `503` if Redis is unavailable, or calls the endpoint handler if allowed.
8. The endpoint returns a small JSON body with `200`.

### Main modules

- `src/server.ts`: process startup, Redis connection, and HTTP listener.
- `src/app.ts`: Express app factory and route/middleware composition.
- `src/config/config.ts`: validates environment variables with Zod.
- `src/config/rate-limit.config.ts`: creates the one fixed route policy and parses bucket overrides.
- `src/middleware/authentication.middleware.ts`: verifies JWT identity; does not make rate-limit decisions.
- `src/middleware/rate-limit.middleware.ts`: translates limiter outcomes into HTTP status codes and headers.
- `src/routes/test.routes.ts`: declares the protected demo endpoint.
- `src/rate-limiter/rate-limiter.service.ts`: validates inputs, builds keys, calls Redis, and parses results.
- `src/rate-limiter/bucket-key.service.ts`: centralizes Redis key formats and normalizes user IDs.
- `src/redis/redis.script.ts`: loads the Lua asset and registers the command with ioredis.
- `src/rate-limiter/lua/token-bucket.lua`: refills, checks, and updates both buckets atomically.
- `src/middleware/error.middleware.ts`: returns simple 404, 4xx, and generic 500 responses.
- `tests/`: behavior tests using a real Redis instance.

## Low-Level Design

### Configuration and policy

The default route is `/api/test`. Its default policy is:

- Global bucket: capacity `1000`, refill `100` tokens per second.
- Per-user bucket: capacity `20`, refill `10` tokens per second.
- Default request cost: `1` token.

`GLOBAL_RATE_LIMIT` and `USER_RATE_LIMIT` can override the corresponding capacity and refill rate using `capacity:refillPerSecond`, for example `1000:100`. The policy is fixed to one route; there is no registry of per-route policies in this simplified version.

`RATE_LIMIT_TTL_MARGIN_MS` adds a small safety margin to Redis key expiration. `RATE_LIMIT_MAX_COST` is a guardrail for the limiter service even though the demo endpoint currently uses cost one.

### Identity and authentication

The user bucket must be tied to a stable caller identity. The middleware verifies the token signature and pins the accepted algorithm to HS256. It uses the JWT `sub` claim as the user ID. Invalid or missing credentials return `401` unless anonymous mode is enabled.

The demo token endpoint is a convenience for local development. It lets a caller choose an ID, so it must not be enabled on a public or production deployment.

### Redis key model

`BucketKeyService` creates two keys for a route:

- Global: `global:/api/test`
- User: `user:alice:/api/test`

Each key stores a Redis hash with `tokens` and `lastRefill` fields. The first is a fractional token count; the second is the last refill time in milliseconds.

Route names are chosen by application code rather than copied from an arbitrary request URL. Safe user IDs remain readable. IDs containing unsupported characters or excessive length are mapped to a fixed-size SHA-256-derived value so they cannot change the key structure.

A missing bucket key means the bucket is full. That makes first-time callers simple: no initialization command is needed, and an expired full bucket can be treated as new.

### Token refill calculation

The script obtains the current time from Redis with `TIME`, then calculates elapsed milliseconds from the bucket's previous `lastRefill` value. The refilled token count is:

`min(capacity, previousTokens + elapsedMilliseconds * refillRate / 1000)`

Using Redis time means all application processes would use the same clock if the design were later scaled to multiple API instances. The calculation is lazy: tokens are refilled only when a request checks the bucket; there is no timer or background refill job.

Token counts remain fractional internally. This matters when the refill rate is fractional or requests arrive between whole-second boundaries. The API reports floored remaining counts to clients.

### Atomic two-bucket decision

The limiter sends both Redis keys and the bucket settings as arguments to one Lua script. Redis runs that script as one indivisible operation relative to other Redis commands.

The script:

1. Reads Redis server time.
2. Loads and refills both bucket states. Missing state means full capacity.
3. Checks whether both buckets have at least the request cost.
4. If both pass, subtracts the cost from both, writes both hashes, and sets their TTLs.
5. If either fails, it does not write either bucket.

This avoids a race that can occur with separate `GET`/compute/`SET` steps. For example, if a bucket has one token and two requests read it concurrently, both could decide they are allowed before either writes. A single Lua operation serializes those decisions at Redis.

It also avoids partial consumption. If the user's bucket is empty, the request must not consume a token from the global bucket. If the global bucket is empty, it must not consume from the user's bucket.

### Retry time and response headers

For a rejected request, the script calculates the wait for each insufficient bucket. The request can succeed only when both have refilled enough, so the retry time is the larger of the two waits, rounded up to whole seconds. The script reports `global_limit` when the global bucket is insufficient; otherwise it reports `user_limit`.

When allowed, the middleware calls the route handler and returns rate-limit headers. When rejected, it returns `429`, a `Retry-After` header, and a small JSON explanation. When Redis is unavailable, it returns `503` with `Retry-After: 1`; Redis failure is not the same as a caller exceeding a quota.

### TTL and memory control

After an allowed request, each bucket receives an expiration time based on how long it would take to refill from its current token count, plus the configured margin:

`TTL = time until full + TTL margin`

If an idle bucket expires after it would have become full, expiration changes no future decision: a missing key is interpreted as full. TTL prevents inactive user buckets from remaining in Redis forever.

### Redis client behavior

`redis.client.ts` uses a command timeout, disables the offline queue, and limits per-request retries. This prevents a Redis outage from creating an unbounded queue of delayed rate-limit checks. The app connects to Redis during startup and exits if that initial connection fails. If Redis fails during a request, the limiter wraps the underlying error and the HTTP middleware returns `503`.

`redis.script.ts` registers a custom ioredis command. ioredis normally calls `EVALSHA` and can fall back to `EVAL` when Redis reports that the script is not cached (`NOSCRIPT`). The script asset is copied into the build output by `scripts/copy-assets.js`.

## HTTP Contract

- `GET /health`: liveness check; returns `200` while the process is running.
- `GET /ready`: pings Redis; returns `200` when Redis responds, otherwise `503`.
- `GET /dev/token?userId=alice`: optional development-only token helper.
- `GET /api/test`: protected and rate limited.

Expected responses:

- `200`: request allowed; body includes `ok`, route, and user ID.
- `401`: JWT missing or invalid.
- `429`: a global or per-user bucket lacks tokens; includes `Retry-After`.
- `503`: Redis is unavailable, so the rate-limit decision could not be made.
- `500`: unexpected application error; response body is generic.

The middleware reports the smaller remaining-token count in `X-RateLimit-Remaining`. Its `X-RateLimit-Limit` corresponds to the bucket that currently has fewer remaining tokens. `X-RateLimit-Reset` is a relative number of seconds, not a Unix timestamp.

## Tests and How to Read Them

The tests use Redis database 15 by default (`TEST_REDIS_URL=redis://127.0.0.1:6379/15`) and flush it. Point the test URL at a disposable database; do not use a database containing data you need.

- `tests/token-bucket.test.ts`: initial capacity, refill, maximum capacity, retry time, costs, expiration, key normalization, and script reload behavior.
- `tests/atomicity.test.ts`: allowed requests decrement both buckets; rejected requests leave both unchanged.
- `tests/global-limit.test.ts`: many users together cannot exceed the global capacity.
- `tests/user-limit.test.ts`: one user's limit, headers, and user isolation.
- `tests/concurrency.test.ts`: simultaneous HTTP requests admit exactly the bucket capacity; also demonstrates why naive read-modify-write is unsafe.
- `tests/failure-mode.test.ts`: the simplified Redis-unavailable response and health/readiness checks.
- `tests/helpers.ts`: creates a real Redis client, signs test tokens, and starts an in-process Express server.

Run `docker compose up -d redis` before `npm test`. The Docker Redis service is published on localhost port 6379. The project’s test suite calls `FLUSHDB` on the selected test database.

## Design Tradeoffs and Limitations

- **One script instead of multiple Redis commands:** adds a small Lua component, but makes the two-bucket decision atomic and uses one network round trip.
- **Global plus user buckets:** provides both an overall service cap and per-user fairness. It requires checking and updating two keys together.
- **Fail closed on Redis errors:** returns `503` rather than allowing unchecked traffic. This protects downstream capacity but makes Redis availability part of API availability.
- **Ephemeral Redis state:** a Redis restart resets buckets to full. The demo uses no persistence.
- **Single API instance:** the default Compose stack does not include a load balancer or demonstrate deployment-level horizontal scaling. The global Redis bucket is shared across users within the application, but multi-process consistency is an extension to test separately.
- **Redis Cluster:** the two keys may hash to different cluster slots. A multi-key Lua script requires keys to be colocated, so Cluster support needs an explicit key-tagging or sharding design.
- **No observability stack:** detailed request logs and Prometheus metrics were removed to keep the learning scope small. Basic console errors and health endpoints remain.
- **Demo authentication:** the dev token endpoint is insecure by design and must remain limited to local use.

## Interview Questions and Model Answers

### 1. What problem does this project solve?

It limits requests using shared Redis state. One bucket limits total endpoint traffic, while a per-user bucket prevents a single caller from monopolizing that total.

### 2. How does a token bucket work?

A bucket stores a token count up to a capacity. Tokens refill at a configured rate. A request is admitted when enough tokens exist, and admission subtracts the request cost.

### 3. What is the difference between capacity and refill rate?

Capacity controls the largest burst the bucket can hold. Refill rate controls the sustainable rate over time. A bucket with capacity 20 and refill 10 per second can admit a burst of up to 20, then replenishes at 10 tokens per second.

### 4. Why use both a global and a per-user bucket?

A per-user bucket alone cannot stop a large number of users from overwhelming the service together. A global bucket alone allows one user to consume the whole budget. The two constraints solve different fairness and capacity problems.

### 5. Why is the decision implemented in Lua?

If the API made separate Redis reads and writes, concurrent requests could observe the same token and both be admitted. Lua executes the read-check-write operation atomically on Redis, and lets both buckets be decided in one round trip.

### 6. What happens when one bucket passes and the other fails?

The request is rejected and the script writes neither bucket. This prevents rejected requests from consuming capacity in the bucket that passed.

### 7. Why does the script use Redis time instead of the Node server clock?

Redis is the shared state authority. Using its clock avoids disagreement between application clocks if more than one process runs. It also keeps the time source next to the state transition.

### 8. Why can token counts be fractional?

A fractional refill rate or short interval between requests may produce a fraction of a token. Keeping fractions avoids losing refill progress due to rounding each update. The response can still display whole remaining tokens.

### 9. How is `Retry-After` calculated?

For every insufficient bucket, the script computes time until that bucket has enough tokens. Since both buckets must pass, the request waits for the slower one: the maximum wait, rounded up to seconds.

### 10. Why does a missing Redis key mean a full bucket?

A new caller should start with full capacity. Treating a missing key as full avoids an initialization write. It also makes expiration safe after a bucket could already have refilled.

### 11. Why do bucket keys expire?

There may be many users, and inactive users should not occupy Redis memory forever. A key expires after its bucket would have refilled plus a small margin. When it is missing later, it behaves exactly like a full bucket.

### 12. How are Redis keys protected from user-controlled input?

The route is a fixed server-side value. User IDs are accepted unchanged only if they match a restricted character set and length; otherwise they become a deterministic fixed-length digest. This prevents IDs from altering the key format or creating extremely large keys.

### 13. How does authentication connect to rate limiting?

Authentication verifies the JWT and stores its subject as `req.user.id`. The limiter uses that stable identity for the per-user key. Authentication answers who the caller is; the rate limiter decides whether that caller can proceed.

### 14. Why return `503` for Redis failure instead of `429`?

`429` means the caller exceeded a known quota. A Redis outage means the server could not determine whether the quota was exceeded. `503` correctly communicates a temporary service-side failure.

### 15. What does fail closed mean in this implementation?

There is one failure behavior: if the Redis decision cannot be made, the request is rejected with `503`. This avoids allowing traffic without enforcement, but it means Redis availability affects API availability.

### 16. How would you support multiple API instances?

Run multiple stateless API processes that all connect to the same Redis service and use identical route settings. Because the bucket state is in Redis and the script is atomic, requests can be handled by different processes without separate in-memory counters. Then add a load balancer and integration tests across instances.

### 17. What would need to change for Redis Cluster?

Both keys passed to one script need to be in the same hash slot. The current key names do not guarantee that. One option is to add a shared hash tag to both keys; another is a more involved sharding design for the global bucket.

### 18. How do the tests demonstrate concurrency safety?

They send many requests concurrently and assert that the number admitted equals bucket capacity. The naive read-modify-write demonstration shows the contrasting race: concurrent requests can all read the same available count and over-admit.

### 19. What does the service validate before calling Redis?

It checks that request cost is a positive integer, does not exceed the configured maximum, and can fit in both buckets. A cost that can never fit is a programming/configuration error, not a normal quota rejection.

### 20. What are the main limitations of this version?

It supports one route and one API instance by default, has no metrics or detailed request logs, and fails closed if Redis is unavailable. Redis data is ephemeral, and the multi-key script is not directly compatible with Redis Cluster without key-placement changes.

### 21. How would you extend the project next?

A practical next step is a second route with a distinct policy and focused tests. After that, run two API instances against the same Redis and add a load balancer to test shared state. Metrics or k6 load tests can be added once the core behavior is understood.

## A Short Interview Walkthrough

A clear explanation can follow this sequence:

1. Start with the goal: enforce both a service-wide limit and a per-user limit.
2. Explain the token bucket: capacity allows bursts; refill rate controls sustained usage.
3. Follow one request: JWT subject becomes identity, middleware calls the limiter, and the service sends both keys to Redis.
4. Explain the key design: one global key and one user key, each containing tokens and last-refill time.
5. Explain the Lua script: refill both from Redis time, check both, then either consume both or write nothing.
6. Explain outcomes: `200` allowed, `429` quota exceeded, `503` Redis unavailable.
7. Mention tests and tradeoffs: concurrency and atomicity coverage, Redis dependency, fail-closed choice, and current single-instance scope.

The most important point to defend is atomicity: without one Redis-side operation, concurrent requests can bypass the intended limit or consume only one of the two buckets.

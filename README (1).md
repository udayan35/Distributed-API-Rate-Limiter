# Distributed Rate Limiter (Global + Per-User Token Buckets)

A small production-style service that enforces **two token buckets atomically** on every request, a **global bucket** shared by all users and a **per-user bucket**, using **Redis + a single Lua script**, behind any number of stateless Express instances.

```bash
docker compose up --build        # redis + api-1..3 + nginx on :8080
TOKEN=$(curl -s "localhost:8080/dev/token?userId=alice" | jq -r .token)
curl -i -H "Authorization: Bearer $TOKEN" localhost:8080/api/test
```

**Stack:** TypeScript, Node 22, Express 4, ioredis, Redis 7 Lua, Pino, prom-client, Vitest, k6, Docker Compose.
No rate-limiting library is used; the algorithm is in [`src/rate-limiter/lua/token-bucket.lua`](src/rate-limiter/lua/token-bucket.lua).

## What was verified (and what was not)

| Item | Status |
|---|---|
| `tsc --noEmit` and production build | Passed |
| 35 Vitest tests against a real Redis 7.0 (3 consecutive clean runs) | Passed |
| Compiled server run, curl against it, SIGTERM graceful shutdown | Verified manually |
| `docker compose up`, nginx, Dockerfile, k6 scripts | **Written but not executed**; the build environment had no Docker or k6. Treat as unverified until you run them. |
| Load-test results (Scenarios A/B/C) | **Not measured**; see [Load testing](#20-load-testing) for how to produce them |

---

## 1. Problem statement

An API serves many clients from several server instances. We must guarantee, regardless of which instance a request lands on:

1. No single user exceeds *their* rate (fairness / noisy-neighbour protection).
2. All users together never exceed the *system* rate (protecting shared downstream capacity).
3. Both rules are evaluated as **one atomic decision**: a request that is rejected must not consume anything.

## 2. Why rate limiting is required

Protects availability (a runaway client cannot starve others), cost (expensive endpoints), downstream dependencies (databases, third-party APIs), and security (credential stuffing, scraping, enumeration). It also gives clients a clear, machine-readable contract (`429` + `Retry-After`).

## 3. Fixed window vs sliding window vs token bucket

| | Fixed window | Sliding window (log / counter) | Token bucket |
|---|---|---|---|
| State per key | 1 counter | log of timestamps, or 2 counters | 2 numbers (`tokens`, `lastRefill`) |
| Boundary burst | **Up to 2x limit** across a window edge | Smooth | Bounded by `capacity` |
| Allows controlled bursts | No | No | **Yes** (`capacity`) |
| Sustained rate | Per window | Per window | `refillRate` |
| Variable request cost | Awkward | Awkward / costly | **Natural** (take N tokens) |
| Memory / CPU | Lowest | Highest (log) / medium | Low, O(1) |

## 4. Why token bucket

It has two intuitive knobs (`capacity` = burst, `refillRate` = sustained rate), O(1) state, no boundary spikes, and supports weighted requests (`cost`) with no changes. Refill is computed lazily on access, so there is no background job and an idle bucket costs nothing.

## 5. Why server-side enforcement

Anything enforced by the client (SDK throttles, UI debouncing) is advisory: a hostile or buggy client simply ignores it. Only the server sees all traffic and can be trusted. Client-side backoff is a courtesy that reduces wasted requests; it is never the control.

## 6. Why Redis

Rate-limit state must be **shared** between instances and **fast** on every request. Redis gives a single source of truth, sub-millisecond operations, native TTL, and server-side scripting. A relational database would add latency and row contention on the hottest path of the system; it is deliberately **not** used for runtime state.

> **Runtime state → Redis. Configuration → env vars / config service (could later be a DB).** The two are separate concerns; see [`rate-limit.config.ts`](src/config/rate-limit.config.ts).

## 7. Why Lua

Redis runs a script as one uninterruptible unit. The script reads both buckets, decides, and writes both, with no other client able to interleave. It also reads `TIME` itself, so the whole check is one network round trip.

## 8. The race condition without Lua

Naive read-modify-write (`GET`, compute in Node, `SET`):

```
Instance A: HMGET user → tokens=1
Instance B: HMGET user → tokens=1      ← sees the same value
Instance A: HSET tokens=0, allowed
Instance B: HSET tokens=0, allowed     ← both admitted; limit of 1 was exceeded
```

With two buckets it gets worse (global decremented but user check fails later → leaked token). `tests/concurrency.test.ts` contains a deliberate demonstration: 100 concurrent naive checks against a capacity of 10 admit far more than 10, while the Lua path admits exactly 10 (and exactly 50 for the global test).

## 9. Global vs per-user limiting

* **Global** (`global:{route}`): total admitted traffic across everyone. Protects the system.
* **Per-user** (`user:{id}:{route}`): fairness. Stops one client from consuming the whole global budget.

A request needs a token from **both**. Neither alone is sufficient: global-only lets one user starve everyone; user-only lets 10,000 well-behaved users overwhelm the backend together.

## 10. Redis data model

Two hashes per (route, user); a third kind of key does not exist.

```
global:/api/test          { tokens: "999",  lastRefill: "1727000000000" }
user:123:/api/test        { tokens: "19",   lastRefill: "1727000000000" }
```

* `tokens`: fractional, so 0.5 tokens/sec refills accurately between requests.
* `lastRefill`: Redis server time in ms, **not** the app's clock.
* **Missing key == full bucket.** That is what makes TTL safe.
* **TTL** on every write: `time-to-full + RATE_LIMIT_TTL_MARGIN_MS`. A bucket idle for that long would have refilled completely anyway, so expiring it changes nothing observable and bounds memory. (Tested: `inactive buckets expire`.)
* Redis in compose uses `maxmemory-policy volatile-ttl`; under memory pressure the nearly-full buckets (closest to expiry) are evicted first, which errs on the permissive side by the smallest amount.
* **Rejections write nothing**, so a rejection in one bucket cannot leak a token from the other.

## 11. Request lifecycle

1. `requestContext`: request id, child logger, access-log hook.
2. `authentication`: verify the JWT, set `req.user.id` (or `anon:<ip>` if allowed). **Identity only.**
3. `rateLimitMiddleware(route)`: **policy**. Resolve the route's policy, call `RateLimiterService.check(userId, route, cost)`.
4. `RateLimiterService`: validate cost, build keys, `EVALSHA` the script, parse the reply.
5. Allowed → headers + `next()` → handler → `200`. Rejected → `429` + `Retry-After`. Redis failure → fail-open (`200`, degraded) or fail-closed (`503`).
6. Access log line with decision, reason, remaining tokens and latency.

## 12. Architecture

```mermaid
flowchart TD
    Internet --> LB[Load balancer / nginx]
    LB --> A1[API-1]
    LB --> A2[API-2]
    LB --> A3[API-3]
    A1 --> RLS[RateLimiterService]
    A2 --> RLS
    A3 --> RLS
    RLS -->|EVALSHA, 1 round trip| R[(Redis)]
    R --> L{{Lua script, atomic}}
    L --> GB["Global bucket<br/>global:/route"]
    L --> UB["User bucket<br/>user:id:/route"]
    L --> D{Both buckets<br/>have tokens?}
    D -- yes --> ALLOW[Consume both → ALLOW]
    D -- no --> DENY[Consume nothing → DENY]
    ALLOW --> H[Application handler → 200]
    DENY --> R429[HTTP 429 + Retry-After]
```

Source layout (matches the spec; `RateLimiterService` has no Express dependency):

```
src/
  app.ts  server.ts
  config/        config.ts (env, zod)   rate-limit.config.ts (route policies + registry)
  middleware/    authentication · rate-limit · error · request-context
  rate-limiter/  rate-limiter.service.ts  rate-limiter.types.ts  bucket-key.service.ts  lua/token-bucket.lua
  redis/         redis.client.ts  redis.script.ts
  routes/        test.routes.ts  dev-auth.routes.ts
  utils/         retry-after.ts  logger.ts  metrics.ts
tests/           token-bucket · global-limit · user-limit · atomicity · concurrency · failure-mode
load/k6/         scenario-a/b/c + common
```

## 13. Sequence diagram

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant API as API instance
    participant RL as RateLimiterService
    participant R as Redis
    participant L as Lua script
    participant App as Application handler

    C->>API: GET /api/test (Bearer JWT)
    API->>API: verify JWT → req.user.id
    API->>RL: check(userId, "/api/test", cost)
    RL->>RL: build keys global:/api/test, user:{id}:/api/test
    RL->>R: EVALSHA (2 keys, config args)
    R->>L: run atomically
    L->>L: TIME → now (Redis clock)
    L->>L: refill + evaluate global bucket
    L->>L: refill + evaluate user bucket
    alt both have >= cost
        L->>L: HSET both buckets, PEXPIRE both
        L-->>RL: [1,"allowed",gRem,uRem,0,reset]
        RL-->>API: allowed
        API->>App: next()
        App-->>C: 200 + X-RateLimit-* headers
    else either lacks tokens
        L-->>RL: [0,"global_limit"|"user_limit",gRem,uRem,retryAfter,reset]
        Note over L: no writes performed
        RL-->>API: rejected
        API-->>C: 429 + Retry-After
    end
```

## 14. Failure scenarios

| Scenario | Behaviour |
|---|---|
| Redis unreachable / times out | Per-route **fail mode** (below). Fast failure: `enableOfflineQueue=false` and a 200 ms command timeout, so requests never hang. |
| Redis restarts / `SCRIPT FLUSH` | ioredis falls back from `EVALSHA` to `EVAL` automatically. Buckets reset to full (state is intentionally ephemeral). |
| Redis down at boot | Process exits non-zero; the orchestrator restarts it (`restart: unless-stopped`). After boot, ioredis reconnects in the background. |
| Bad JWT | `401`, never reaches the limiter, never anonymous-fallback. |
| Cost larger than a bucket | Programmer error → `InvalidCostError` → `500`; refused before touching Redis. |
| Unexpected exception | `500`, generic body + request id. Details only in server logs. |
| Instance receives SIGTERM | `/ready` → 503, `Connection: close`, drain in-flight, then close Redis. |

### Fail-open vs fail-closed (`RATE_LIMIT_FAIL_MODE`)

| | **open** | **closed** (default) |
|---|---|---|
| On Redis failure | Admit request, header `X-RateLimit-Status: degraded`, metric `rate_limit_fail_open_total` | `503` + `Retry-After: 1`, metric `rate_limit_fail_closed_total` |
| Protects | Availability | Downstream systems, security |
| Risk | During the outage the limiter is off: abuse/overload goes through | A Redis outage becomes an API outage |
| Choose for | Public read APIs where availability dominates | Expensive, costly or security-sensitive endpoints |

The default is **closed** because the safer failure for an unknown endpoint is to protect it. It is overridable per route: `/api/expensive` is pinned to `closed` in code; `/api/test` inherits the env value. A Redis outage returns **503**, deliberately distinct from **429** (client over limit) and **500** (bug).

## 15. Horizontal scaling

API instances are stateless; scale them freely, as every instance consults the same Redis. The shared Redis is the limit: each check is one `EVALSHA` (a few O(1) hash ops). On this sandbox a single Redis served ~30k checks/s from one Node process (see [Performance](#21-performance-considerations)), but measure your own.

**If Redis becomes the bottleneck**, in order of effort: (1) check network RTT and pipelining/connection reuse; (2) add a **local pre-filter** (cheap in-process token cache that only refuses obviously exhausted users; never *grants*); (3) batch/lease tokens to instances (trades exactness for load); (4) **Redis Cluster**.

**Redis Cluster and key placement.** A multi-key script needs all keys in **one hash slot**. `global:/api/test` and `user:123:/api/test` hash to different slots, so this script would fail with `CROSSSLOT` on Cluster. Options: wrap a shared tag, e.g. `{/api/test}global` and `{/api/test}user:123`, which puts a whole route in one slot (correct, but one hot shard per route); or shard the *global* bucket into N sub-buckets and check one per request (approximate global limit, scales out). The key layout is isolated in `BucketKeyService` so this change is local. This is a known limitation of the shipped design (single Redis / primary-replica with failover).

## 16. Configuration

All environment variables are validated at startup with zod (see [`.env.example`](.env.example)).

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `REDIS_URL` / `REDIS_PASSWORD` | `redis://127.0.0.1:6379` / none | Shared Redis |
| `REDIS_COMMAND_TIMEOUT_MS` | 200 | Hard cap on limiter latency |
| `RATE_LIMIT_FAIL_MODE` | `closed` | `open` or `closed` |
| `GLOBAL_RATE_LIMIT` | `1000:100` | `capacity:refillPerSec` override for `/api/test` global bucket |
| `USER_RATE_LIMIT` | `20:10` | Same, per-user bucket of `/api/test` |
| `RATE_LIMIT_TTL_MARGIN_MS` | 60000 | Extra TTL beyond time-to-full |
| `RATE_LIMIT_MAX_COST` | 100 | Ceiling on a single request's cost |
| `JWT_SECRET` | **required**, ≥32 chars | HS256 signing key |
| `ALLOW_ANONYMOUS` | false | Rate limit unauthenticated callers by IP |
| `TRUST_PROXY` | 0 | Trusted proxy hops (use 1 behind nginx) |
| `ENABLE_DEV_TOKEN_ENDPOINT` | false | Demo token minting; **refused when `NODE_ENV=production`** |
| `LOG_LEVEL`, `INSTANCE_ID`, `SHUTDOWN_TIMEOUT_MS` | info, hostname, 10000 | Operational |

**Route policies** live in [`src/config/rate-limit.config.ts`](src/config/rate-limit.config.ts):

| Route | Global (cap / per s) | User (cap / per s) | Cost | Fail mode |
|---|---|---|---|---|
| `/api/test` | 1000 / 100 | 20 / 10 | 1 | inherit |
| `/api/search` | 1000 / 100 | 20 / 10 | **2** | inherit |
| `/api/expensive` | 100 / 10 | 5 / 1 | 1 | **closed** |

**Request cost.** `check(userId, route, cost?)` takes any integer cost; the script requires `tokens >= cost` in **both** buckets before consuming `cost` from both. `/api/search` costs 2 by default.

## 17. Local setup

```bash
npm install
docker compose up -d redis                         # Redis on 127.0.0.1:6379 (loopback only)
cp .env.example .env                               # edit JWT_SECRET
export $(grep -v '^#' .env | xargs) && npm run dev
```

## 18. Docker setup

```bash
docker compose up --build        # redis, api-1..3 (127.0.0.1:3001-3003), nginx (:8080)
```

* All three API containers share the one `redis` service; there is no per-container Redis.
* The compose file runs with `NODE_ENV=development` and the dev token endpoint on, for demos only. Set `JWT_SECRET`, `REDIS_PASSWORD` and `ENABLE_DEV_TOKEN_ENDPOINT=false` for anything shared.
* nginx hides `/metrics`; scrape the instances directly on the internal network.
* The image is multi-stage, runs as the non-root `node` user, and uses exec-form `CMD` so Node is PID 1 and receives SIGTERM.

## 19. Testing

```bash
docker compose up -d redis      # or any Redis 7
npm test
```

> ⚠️ The suite **flushes `TEST_REDIS_URL`** (default `redis://127.0.0.1:6379/15`). Point it at a throwaway database.

| # | Required behaviour | Where |
|---|---|---|
| 1 | Below limit → allowed | `user-limit`, `token-bucket` |
| 2 | User exceeds limit → 429 | `user-limit` |
| 3 | Global exceeded → 429 | `global-limit` |
| 4 | Many users collectively exceed global | `global-limit`, `concurrency` (mixed load) |
| 5 | User can't use another's tokens | `user-limit` |
| 6 | Refill works | `token-bucket` |
| 7 | Capacity never exceeded | `token-bucket` |
| 8 | Failed requests don't consume | `atomicity` |
| 9 | Global rejection leaves user tokens | `atomicity` (incl. spec's 0 / 19 example) |
| 10 | User rejection leaves global tokens | `atomicity` (incl. spec's 999 / 0 example) |
| 11 | Concurrent requests can't bypass limit | `concurrency` |
| 12 | Multiple instances share state | `concurrency` (3 in-process instances, separate Redis connections) |
| 13 | Redis failure → configured mode | `failure-mode` |
| 14 | Inactive keys expire | `token-bucket` |

Also covered: cost semantics, key sanitisation, 401 handling, metrics, a naive non-atomic limiter that **does** over-admit.

**Concurrency test results (as run):** 100 concurrent requests over 3 instances with global capacity 50 → exactly **50 allowed / 50 rejected**; 100 concurrent requests from one user with capacity 10 → exactly **10 allowed / 90 rejected**. Tests use a negligible refill rate so the result is deterministic rather than timing-dependent. The "multiple instances" are in-process (own HTTP server, own Redis client, no shared memory), which is equivalent for correctness because the only shared thing is Redis; the Compose stack exercises the same thing across real processes.

Timing tests (refill, TTL) use real Redis time with generous bounds; they passed on three consecutive runs but are inherently sensitive to a heavily loaded CI machine.

## 20. Load testing

k6 scenarios in [`load/k6`](load/k6). Each prints a summary of 200s vs 429s and the expected figure.

| Scenario | Stack config | Command | Expected |
|---|---|---|---|
| **A** 10 users × 10 rps, global 50 rps | `GLOBAL_RATE_LIMIT=50:50 USER_RATE_LIMIT=100:100` | `…run /scripts/scenario-a-global.js` | ≈ 50/s + burst admitted; 429s are `global_limit` |
| **B** 1 user × 100 rps, user 10 rps | `GLOBAL_RATE_LIMIT=1000:1000 USER_RATE_LIMIT=10:10` | `…run /scripts/scenario-b-user.js` | ≈ 10/s + burst admitted; 429s are `user_limit` |
| **C** same as B, spread over api-1/2/3 directly | same as B | `…run /scripts/scenario-c-multi-instance.js` | Same total as B, **not 3×** |

```bash
GLOBAL_RATE_LIMIT=50:50 USER_RATE_LIMIT=100:100 docker compose up -d --build
docker compose --profile loadtest run --rm k6 run /scripts/scenario-a-global.js
```

**Results: not yet measured.** I could not run Docker/k6 where this was built, so I am not publishing numbers I did not observe. Record yours here:

| Scenario | Instances | Offered rps | Admitted rps | 429 % | http p95 | Errors |
|---|---|---|---|---|---|---|
| A | 3 | 100 | _run it_ | | | |
| B | 3 | 100 | _run it_ | | | |
| C | 3 | 100 | _run it_ | | | |

To compare **single vs multiple instances**, run B against `http://api-1:3000` only (`BASE_URL`) versus the load balancer or Scenario C; the admitted total should be the same.

## 21. Performance considerations

Measured with `scripts/bench.ts` (limiter only, no HTTP), **one Node process, Redis 7.0.15 on loopback, in a sandbox VM**:

| Client concurrency | Checks/s | p50 | p95 | p99 |
|---|---|---|---|---|
| 1 | ~10,300 | 0.06 ms | 0.17 ms | 0.38 ms |
| 16 | ~24,700 | 0.54 ms | 1.05 ms | 2.31 ms |
| 64 | ~30,700 | 1.90 ms | 3.10 ms | 4.44 ms |

These are a **ceiling on one Node client against a local Redis**, not a service SLA. Real deployments add network RTT (typically the dominant cost, so keep Redis in the same AZ) and HTTP overhead. Design choices that matter: one round trip per request; O(1) script (no `KEYS`/`SCAN`); no DB on the hot path; bounded command timeout; Prometheus histogram `rate_limit_check_duration_seconds` to watch it in production; Redis is single-threaded for command execution, so aggregate throughput is bounded by one core per shard.

## 22. Limitations

* **Single Redis primary.** No Cluster support as shipped (CROSSSLOT, see §15). With async replication, a failover can lose a few recent writes, so buckets may briefly appear fuller than they should; the limiter is accurate to the single primary's view.
* Buckets are **ephemeral**; a Redis restart resets everyone to full.
* **Limit changes** take effect on the next request: capacity and rate are passed on every call, and stored tokens above a lowered capacity are clamped when the bucket is next read. Raising a limit does not top buckets up instantly; they refill at the new rate.
* Global and user buckets share one `cost` and one refill clock per call.
* When both buckets are empty, `reason` reports `global_limit`; the client cannot tell the user bucket is also empty.
* `X-RateLimit-Reset` is **delta seconds**, not an epoch timestamp (documented choice; some APIs differ).
* The script reports and stores millisecond-resolution time; refill granularity is 1 ms.
* HS256 JWT with a shared secret is a demo-grade identity setup; use an IdP + asymmetric keys in production.

## 23. Future improvements

Redis Cluster support (hash tags or sharded global bucket); config from a DB/config service with hot reload; per-tenant / per-plan policies; a local pre-filter to cut Redis load; Redis Sentinel/replica-aware client; `RateLimit-*` IETF header names; sliding-log "penalty" for repeated offenders; OpenTelemetry tracing; a Grafana dashboard.

---

# Security notes

* **Trusted identity.** The per-user bucket key comes from the *verified* JWT `sub`, never from a request header or body. Algorithm pinned to HS256 (no `alg:none`/confusion). A presented-but-invalid token is a 401, never an anonymous downgrade. Subjects starting with `anon:` are refused so a user cannot collide with an IP bucket.
* **IP spoofing.** Anonymous buckets use `req.ip`. If `TRUST_PROXY` is wrong, clients can forge `X-Forwarded-For` and mint unlimited buckets (each new "IP" gets a fresh full bucket). Set it to the exact number of proxy hops. nginx appends the real peer address and the app trusts exactly one hop. Anonymous mode is off by default.
* **No attacker-controlled keys.** The `route` in a key is a developer-chosen constant validated against `^/[A-Za-z0-9/_-]{0,127}$`, never the request URL. `userId` is regex-validated; anything else is replaced by a SHA-256 digest (tested with CRLF, glob, slash and 5 KB inputs).
* **Bounded cardinality.** Keys ≤ routes × identities, every key has a TTL, and Prometheus labels use only the route (no user/IP labels).
* **Max cost.** `RATE_LIMIT_MAX_COST` plus a check against bucket capacity; costs come from server-side policy, not from the client.
* **Redis.** `REDIS_PASSWORD` is supported; in compose Redis is on a private network and published on loopback only. Use TLS/ACLs and no public exposure in real deployments. Persistence is off.
* **Secrets in logs.** Pino redacts `authorization`; tokens are never logged.
* **Errors.** Clients see generic bodies and a request id; Redis errors and stacks stay in server logs.
* **Dev token endpoint** can mint a token for anyone. It is off by default and the process refuses to start with it in production.

# API reference

| Endpoint | Auth | Limited | Notes |
|---|---|---|---|
| `GET /api/test` | Bearer JWT | yes (cost 1) | Main demo endpoint |
| `GET /api/search` | Bearer JWT | yes (cost 2) | Weighted request |
| `GET /api/expensive` | Bearer JWT | yes (cost 1), fail-closed | Tight limits |
| `GET /health` | none | no | Liveness |
| `GET /ready` | none | no | `503` if Redis is down or draining |
| `GET /metrics` | none (restrict at edge) | no | Prometheus |
| `GET /dev/token?userId=` | none | no | Demo only (flag) |

**Success `200`:** `{ "ok": true, "route": "/api/test", "userId": "alice", "instance": "api-2" }`
Headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (describing the more constrained bucket), `X-Request-Id`, `X-Instance-Id`.

**Rejected `429`:**
```json
{ "error": "rate_limit_exceeded", "reason": "user_limit", "message": "…", "retryAfterSeconds": 1, "requestId": "…" }
```
plus `Retry-After: <seconds>`. `reason` is `user_limit` or `global_limit`.

| Status | Meaning |
|---|---|
| 401 | Missing/invalid token (`WWW-Authenticate: Bearer`) |
| 429 | Over the user or global limit |
| 503 | Redis unavailable and policy is fail-closed (`Retry-After: 1`) |
| 500 | Unexpected application error (generic body) |

**Prometheus metrics:** `rate_limit_allowed_total`, `rate_limit_rejected_total`, `rate_limit_global_rejected_total`, `rate_limit_user_rejected_total`, `rate_limit_check_duration_seconds`, plus `rate_limit_backend_errors_total`, `rate_limit_fail_open_total`, `rate_limit_fail_closed_total`, and default Node process metrics.

**Log line (one per request):** `requestId, userId, route, method, statusCode, durationMs, rateLimit{decision, reason, globalRemaining, userRemaining}`.

# Design decisions (summary)

* **Why Redis TIME, not `Date.now()`:** instances' clocks differ by milliseconds to seconds; refill is `elapsed × rate`, so skew would hand some instances free tokens. Using the one Redis clock makes every instance agree by construction.
* **Why separate global and user buckets:** they enforce different guarantees (system capacity vs fairness) with different parameters; collapsing them loses one of the two.
* **Why both are checked before either is consumed:** otherwise a request that ends up rejected would still have drained a bucket, so rejected traffic would erode capacity of well-behaved users.
* **Why failed requests don't consume tokens (and write nothing):** it makes a rejection side-effect-free, which also makes retries and probing harmless.
* **Why TTL:** without it, every user ever seen would live in Redis forever (unbounded memory). TTL = time-to-full + margin is lossless because a missing bucket is defined as full.
* **Why in-memory counters fail when scaled out:** N instances × per-instance limit = N× the intended limit, and a user's effective limit depends on load-balancer luck.
* **Why identity and policy are separate middleware:** authentication can change (API keys, mTLS) without touching limiting, and policies can change without touching authentication.
* **Route-specific policies:** a registry keyed by route; add a route + `rateLimitMiddleware(deps, '/api/new')` and it gets its own buckets, limits, cost and fail mode.

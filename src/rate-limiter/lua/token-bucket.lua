-- Atomic two-bucket token-bucket check (global bucket + per-user bucket).
--
-- Redis executes a script as a single uninterruptible unit, so no other client can
-- observe or modify either bucket between the read and the write below.
--
-- KEYS[1]  global bucket key   (hash: tokens, lastRefill)
-- KEYS[2]  user bucket key     (hash: tokens, lastRefill)
--
-- ARGV[1]  global capacity           (tokens)
-- ARGV[2]  global refill rate        (tokens / second, > 0)
-- ARGV[3]  user capacity             (tokens)
-- ARGV[4]  user refill rate          (tokens / second, > 0)
-- ARGV[5]  cost                      (tokens requested, > 0)
-- ARGV[6]  ttl margin                (ms added on top of the time needed to fully refill)
--
-- Returns a 6-element array:
--   [1] allowed          1 | 0
--   [2] reason           "allowed" | "global_limit" | "user_limit"
--   [3] globalRemaining  whole tokens left in the global bucket (floor)
--   [4] userRemaining    whole tokens left in the user bucket (floor)
--   [5] retryAfter       seconds until the request could succeed (0 when allowed)
--   [6] resetAfter       seconds until the user bucket is completely full again
--
-- Design notes
--  * Time comes from redis TIME, never from the caller, so API-server clock skew is irrelevant.
--  * A rejected request performs NO writes: neither bucket is touched, so a rejection by
--    one bucket can never leak a token out of the other one.
--  * Missing key == full bucket (a never-seen bucket, or one that expired after fully refilling).
--  * Tokens are fractional internally; only the reported values are floored.

local gCap  = tonumber(ARGV[1])
local gRate = tonumber(ARGV[2])
local uCap  = tonumber(ARGV[3])
local uRate = tonumber(ARGV[4])
local cost  = tonumber(ARGV[5])
local ttlMarginMs = tonumber(ARGV[6])

if gCap == nil or gRate == nil or uCap == nil or uRate == nil or cost == nil or ttlMarginMs == nil then
  return redis.error_reply('ERR token-bucket: non-numeric argument')
end
if gCap <= 0 or uCap <= 0 or gRate <= 0 or uRate <= 0 or cost <= 0 then
  return redis.error_reply('ERR token-bucket: capacity, refill rate and cost must be > 0')
end

-- Authoritative clock: Redis server time in milliseconds.
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

-- Returns the bucket's token count after applying refill up to `now`.
local function refilled(key, cap, rate)
  local state = redis.call('HMGET', key, 'tokens', 'lastRefill')
  local tokens = tonumber(state[1])
  local last = tonumber(state[2])
  if tokens == nil or last == nil then
    return cap
  end
  local elapsedMs = now - last
  if elapsedMs < 0 then elapsedMs = 0 end -- guard against the clock stepping backwards
  local v = tokens + (elapsedMs * rate) / 1000
  if v > cap then v = cap end
  return v
end

local EPS = 1e-9 -- absorb float error such as 0.9999999999 when 1.0 was intended

local gTokens = refilled(KEYS[1], gCap, gRate)
local uTokens = refilled(KEYS[2], uCap, uRate)

local gOk = (gTokens + EPS) >= cost
local uOk = (uTokens + EPS) >= cost

if gOk and uOk then
  gTokens = gTokens - cost
  uTokens = uTokens - cost

  redis.call('HSET', KEYS[1], 'tokens', gTokens, 'lastRefill', now)
  redis.call('HSET', KEYS[2], 'tokens', uTokens, 'lastRefill', now)

  -- A bucket that sits idle long enough to refill completely is indistinguishable from a
  -- missing one, so it can safely expire after (time-to-full + margin).
  local gTtl = math.ceil(((gCap - gTokens) / gRate) * 1000) + ttlMarginMs
  local uTtl = math.ceil(((uCap - uTokens) / uRate) * 1000) + ttlMarginMs
  redis.call('PEXPIRE', KEYS[1], gTtl)
  redis.call('PEXPIRE', KEYS[2], uTtl)

  local resetAfter = math.ceil((uCap - uTokens) / uRate)
  return { 1, 'allowed', math.floor(gTokens + EPS), math.floor(uTokens + EPS), 0, resetAfter }
end

-- Rejected: compute how long until BOTH buckets could satisfy the request.
local gWait = 0
if not gOk then gWait = (cost - gTokens) / gRate end
local uWait = 0
if not uOk then uWait = (cost - uTokens) / uRate end
local retryAfter = math.ceil(math.max(gWait, uWait))
if retryAfter < 1 then retryAfter = 1 end

-- If both are exhausted the global bucket is reported: it is the system-wide condition.
local reason = 'user_limit'
if not gOk then reason = 'global_limit' end

local resetAfter = math.ceil((uCap - uTokens) / uRate)
return { 0, reason, math.floor(gTokens + EPS), math.floor(uTokens + EPS), retryAfter, resetAfter }

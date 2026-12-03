/* ==================== IN-MEMORY SLIDING-WINDOW AUTH RATE LIMITER ==================== */
// Zero-dependency bounded Map rate limiter for /api/auth/* & x-web-pin header brute-force protection.

const BUCKET_RULES = {
  pin: { maxAttempts: 5, windowMs: 15 * 60 * 1000 }, // 5 failed PIN attempts / 15 min per IP
  login: { maxAttempts: 8, windowMs: 15 * 60 * 1000 }, // 8 failed logins / 15 min per IP
  register: { maxAttempts: 5, windowMs: 30 * 60 * 1000 }, // 5 registration attempts / 30 min per IP
};

const MAX_TRACKED_KEYS = 5000;
const store = new Map();

export function getClientIp(req) {
  const raw = String(req?.ip || req?.socket?.remoteAddress || 'unknown').trim();
  return raw.replace(/^::ffff:/i, '') || 'unknown';
}

function getRule(bucket) {
  return BUCKET_RULES[bucket] || BUCKET_RULES.login;
}

function pruneTimestamps(list, cutoff) {
  let i = 0;
  while (i < list.length && list[i] <= cutoff) i += 1;
  return i > 0 ? list.slice(i) : list;
}

function pruneStoreIfNeeded(now) {
  if (store.size < MAX_TRACKED_KEYS) return;
  for (const [k, entry] of store.entries()) {
    const valid = pruneTimestamps(entry.hits, now - entry.windowMs);
    if (!valid.length) store.delete(k);
    else entry.hits = valid;
  }
  // If still above cap (e.g. distributed flood), evict oldest entries
  while (store.size >= MAX_TRACKED_KEYS) {
    const oldestKey = store.keys().next().value;
    if (!oldestKey) break;
    store.delete(oldestKey);
  }
}

export function checkRateLimit(bucket, ip, now = Date.now()) {
  const rule = getRule(bucket);
  const key = `${bucket}:${ip || 'unknown'}`;
  const entry = store.get(key);
  if (!entry) {
    return {
      allowed: true,
      count: 0,
      remaining: rule.maxAttempts,
      retryAfterSec: 0,
      maxAttempts: rule.maxAttempts,
    };
  }

  const valid = pruneTimestamps(entry.hits, now - rule.windowMs);
  if (!valid.length) {
    store.delete(key);
    return {
      allowed: true,
      count: 0,
      remaining: rule.maxAttempts,
      retryAfterSec: 0,
      maxAttempts: rule.maxAttempts,
    };
  }

  entry.hits = valid;
  const remaining = Math.max(0, rule.maxAttempts - valid.length);
  if (valid.length >= rule.maxAttempts) {
    const retryAfterMs = Math.max(1000, valid[0] + rule.windowMs - now);
    return {
      allowed: false,
      count: valid.length,
      remaining: 0,
      retryAfterSec: Math.ceil(retryAfterMs / 1000),
      maxAttempts: rule.maxAttempts,
    };
  }

  return {
    allowed: true,
    count: valid.length,
    remaining,
    retryAfterSec: 0,
    maxAttempts: rule.maxAttempts,
  };
}

export function recordRateLimitHit(bucket, ip, now = Date.now()) {
  const rule = getRule(bucket);
  const key = `${bucket}:${ip || 'unknown'}`;
  pruneStoreIfNeeded(now);

  const existing = store.get(key);
  const valid = existing ? pruneTimestamps(existing.hits, now - rule.windowMs) : [];
  valid.push(now);
  store.set(key, { hits: valid, windowMs: rule.windowMs });

  const remaining = Math.max(0, rule.maxAttempts - valid.length);
  const blocked = valid.length >= rule.maxAttempts;
  const retryAfterSec = blocked ? Math.ceil(Math.max(1000, valid[0] + rule.windowMs - now) / 1000) : 0;

  return {
    allowed: !blocked,
    count: valid.length,
    remaining,
    retryAfterSec,
    maxAttempts: rule.maxAttempts,
  };
}

export function clearRateLimit(bucket, ip) {
  store.delete(`${bucket}:${ip || 'unknown'}`);
}

export function resetAllRateLimits() {
  store.clear();
}

export function formatRetryWait(retryAfterSec) {
  const sec = Math.max(1, Math.ceil(Number(retryAfterSec) || 60));
  if (sec < 60) return `${sec} detik`;
  const mins = Math.ceil(sec / 60);
  return `${mins} menit`;
}

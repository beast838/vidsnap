const { spawn } = require("child_process");
const { PROXY_CONFIG, PROXY_HEALTH } = require("./config.js");

// ─── Storage Layer ────────────────────────────────────────────────────────────

const proxyHealth = new Map();
const proxyMetrics = new Map();
const proxyUsageCount = new Map(); // Track usage for fairness
const metricsBuffer = [];
let redisClient = null;
let redisAvailable = false;

async function initRedis() {
  if (!PROXY_CONFIG.useRedis) return;
  try {
    const redis = require('redis');
    redisClient = redis.createClient({ url: PROXY_CONFIG.redisUrl });
    await redisClient.connect();
    redisAvailable = true;
    console.log('[proxy] Redis connected');
    flushMetricsBuffer();
  } catch (err) {
    console.log('[proxy] Redis unavailable, using in-memory only');
  }
}

initRedis().catch(() => {});

// ─── Usage Tracking (for fairness) ───────────────────────────────────────────

async function incrementUsage(proxy) {
  const count = (proxyUsageCount.get(proxy) || 0) + 1;
  proxyUsageCount.set(proxy, count);
  
  if (redisAvailable) {
    await redisClient.hIncrBy(`proxy:metrics:${proxy}`, 'usageCount', 1).catch(() => {});
  }
}

async function getUsageCount(proxy) {
  if (redisAvailable) {
    const count = await redisClient.hGet(`proxy:metrics:${proxy}`, 'usageCount');
    return parseInt(count) || 0;
  }
  return proxyUsageCount.get(proxy) || 0;
}

// ─── Metrics Buffer ───────────────────────────────────────────────────────────

function bufferMetric(operation) {
  metricsBuffer.push(operation);
  if (metricsBuffer.length >= 10) {
    flushMetricsBuffer();
  }
}

async function flushMetricsBuffer() {
  if (metricsBuffer.length === 0) return;
  
  const batch = metricsBuffer.splice(0, metricsBuffer.length);
  
  if (redisAvailable) {
    try {
      const pipeline = redisClient.multi();
      for (const op of batch) {
        pipeline.hIncrBy(op.key, op.field, op.amount);
      }
      await pipeline.exec();
    } catch (err) {
      metricsBuffer.unshift(...batch.slice(0, 100));
    }
  } else {
    for (const op of batch) {
      const m = proxyMetrics.get(op.proxy) || { successCount: 0, failureCount: 0, totalLatency: 0, blockCount: 0, platformStats: {} };
      if (op.field === 'successCount') m.successCount += op.amount;
      else if (op.field === 'failureCount') m.failureCount += op.amount;
      else if (op.field === 'totalLatency') m.totalLatency += op.amount;
      else if (op.field === 'blockCount') m.blockCount += op.amount;
      else if (op.field.startsWith('platform:')) {
        const platform = op.field.split(':')[1];
        m.platformStats[platform] = (m.platformStats[platform] || 0) + op.amount;
      }
      proxyMetrics.set(op.proxy, m);
    }
  }
}

setInterval(flushMetricsBuffer, 5000);

// ─── Health Cache ─────────────────────────────────────────────────────────────

const healthCache = new Map();

async function getHealthCached(proxy) {
  const cached = healthCache.get(proxy);
  if (cached) return cached.data;
  
  const data = await getHealth(proxy);
  healthCache.set(proxy, { data, version: Date.now() });
  return data;
}

function invalidateHealthCache(proxy) {
  healthCache.delete(proxy);
}

// ─── Health Storage ───────────────────────────────────────────────────────────

async function getHealth(proxy) {
  if (redisAvailable) {
    const data = await redisClient.hGetAll(`proxy:health:${proxy}`);
    if (Object.keys(data).length > 0) {
      return {
        failures: parseInt(data.failures) || 0,
        lastFailure: parseInt(data.lastFailure) || 0,
        latency: parseFloat(data.latency) || Infinity,
        lastUsed: parseInt(data.lastUsed) || 0,
      };
    }
  }
  
  if (!proxyHealth.has(proxy)) {
    proxyHealth.set(proxy, { failures: 0, lastFailure: 0, latency: Infinity, lastUsed: 0 });
  }
  return proxyHealth.get(proxy);
}

async function setHealth(proxy, health) {
  if (redisAvailable) {
    await redisClient.hSet(`proxy:health:${proxy}`, {
      failures: health.failures,
      lastFailure: health.lastFailure,
      latency: health.latency,
      lastUsed: health.lastUsed,
    });
    await redisClient.expire(`proxy:health:${proxy}`, 3600);
  }
  proxyHealth.set(proxy, health);
  invalidateHealthCache(proxy);
}

// ─── Locking System ───────────────────────────────────────────────────────────

async function acquireLock(proxy, jobId) {
  const lockKey = `proxy:lock:${proxy}`;
  const lockUntil = Date.now() + PROXY_CONFIG.lockDurationMs;
  
  if (redisAvailable) {
    const result = await redisClient.set(lockKey, JSON.stringify({ until: lockUntil, jobId }), {
      NX: true,
      PX: PROXY_CONFIG.lockDurationMs,
    });
    return result === 'OK';
  }
  
  const existing = proxyLocks.get(proxy);
  if (existing && existing.until > Date.now()) return false;
  proxyLocks.set(proxy, { until: lockUntil, jobId });
  setTimeout(() => releaseLock(proxy, jobId), PROXY_CONFIG.lockDurationMs + 1000);
  return true;
}

async function releaseLock(proxy, jobId) {
  const lockKey = `proxy:lock:${proxy}`;
  
  if (redisAvailable) {
    const existing = await redisClient.get(lockKey);
    if (existing) {
      try {
        const { jobId: storedJobId } = JSON.parse(existing);
        if (storedJobId === jobId) await redisClient.del(lockKey);
      } catch (e) {}
    }
    return;
  }
  
  const existing = proxyLocks.get(proxy);
  if (existing && existing.jobId === jobId) proxyLocks.delete(proxy);
}

async function isLocked(proxy) {
  if (redisAvailable) {
    const lockKey = `proxy:lock:${proxy}`;
    const data = await redisClient.get(lockKey);
    if (data) {
      try {
        const { until } = JSON.parse(data);
        return until > Date.now();
      } catch (e) {}
    }
    return false;
  }
  
  const existing = proxyLocks.get(proxy);
  return existing && existing.until > Date.now();
}

// ─── Metrics ──────────────────────────────────────────────────────────────────

async function recordSuccess(proxy, latencyMs, platform = 'generic') {
  const h = await getHealth(proxy);
  h.failures = 0;
  h.latency = latencyMs;
  h.lastUsed = Date.now();
  await setHealth(proxy, h);
  
  const metricsKey = `proxy:metrics:${proxy}`;
  bufferMetric({ proxy, key: metricsKey, field: 'successCount', amount: 1 });
  bufferMetric({ proxy, key: metricsKey, field: 'totalLatency', amount: latencyMs });
  bufferMetric({ proxy, key: metricsKey, field: `platform:${platform}:success`, amount: 1 });
}

async function recordFailure(proxy, isBlock = false, platform = 'generic') {
  const h = await getHealth(proxy);
  h.failures += 1;
  h.lastFailure = Date.now();
  await setHealth(proxy, h);
  
  const metricsKey = `proxy:metrics:${proxy}`;
  bufferMetric({ proxy, key: metricsKey, field: 'failureCount', amount: 1 });
  if (isBlock) bufferMetric({ proxy, key: metricsKey, field: 'blockCount', amount: 1 });
  bufferMetric({ proxy, key: metricsKey, field: `platform:${platform}:failure`, amount: 1 });
}

// ─── Scoring (with usage fairness) ───────────────────────────────────────────

async function calculateScore(proxy) {
  const h = await getHealthCached(proxy);
  const w = PROXY_HEALTH.scoreWeights;
  
  const failurePenalty = h.failures * w.failurePenalty;
  const latencyScore = h.latency === Infinity ? PROXY_HEALTH.latencyThresholdMs : h.latency;
  const timeSinceLastUsed = (Date.now() - h.lastUsed) * w.timeSinceLastUsedWeight;
  const usageCount = await getUsageCount(proxy);
  const usagePenalty = usageCount * w.usagePenalty;
  
  return failurePenalty + latencyScore + timeSinceLastUsed + usagePenalty;
}

// ─── Platform Detection ───────────────────────────────────────────────────────

function getPlatformFromUrl(url) {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();
    
    if (hostname.includes('youtube.com') || hostname.includes('youtu.be')) return 'youtube';
    if (hostname.includes('instagram.com')) return 'instagram';
    if (hostname.includes('tiktok.com')) return 'tiktok';
    if (hostname.includes('facebook.com') || hostname.includes('fb.watch')) return 'facebook';
    if (hostname.includes('twitter.com') || hostname.includes('x.com')) return 'twitter';
  } catch (e) {}
  return 'generic';
}

function getProxiesForPlatform(platform) {
  const group = PROXY_CONFIG.platformGroups[platform];
  if (group && group.length > 0) {
    return group.map(url => ({ url, type: 'residential', platform }));
  }
  return null;
}

// ─── Proxy Selection (with atomic reservation) ────────────────────────────────

let lastResetTime = Date.now();
const proxyLocks = new Map();
const proxyReservations = new Map();

async function maybeResetFailures() {
  const now = Date.now();
  if (now - lastResetTime > PROXY_HEALTH.resetIntervalMs) {
    console.log("[proxy] Resetting failure counts");
    proxyHealth.clear();
    healthCache.clear();
    lastResetTime = now;
  }
}

async function reserveProxy(proxy, ttl = 5000) {
  const reservationKey = `proxy:reservation:${proxy}`;
  
  if (redisAvailable) {
    const result = await redisClient.set(reservationKey, Date.now().toString(), {
      NX: true,
      PX: ttl,
    });
    return result === 'OK';
  }
  
  if (!proxyReservations.has(proxy)) {
    proxyReservations.set(proxy, Date.now());
    setTimeout(() => proxyReservations.delete(proxy), ttl);
    return true;
  }
  return false;
}

function releaseReservation(proxy) {
  const reservationKey = `proxy:reservation:${proxy}`;
  
  if (redisAvailable) {
    redisClient.del(reservationKey).catch(() => {});
  }
  
  proxyReservations.delete(proxy);
}

async function selectBestProxy(excludeSet = new Set(), platform = 'generic') {
  maybeResetFailures();
  
  const platformProxies = getProxiesForPlatform(platform);
  const candidates = platformProxies || buildProxyList();
  
  if (candidates.length === 0) return null;
  
  const available = [];
  for (const candidate of candidates) {
    const url = candidate.url;
    if (excludeSet.has(url)) continue;
    if (await isLocked(url)) continue;
    
    const h = await getHealthCached(url);
    if (h.failures >= PROXY_HEALTH.failureThreshold) {
      const timeSinceFailure = Date.now() - h.lastFailure;
      if (timeSinceFailure < PROXY_HEALTH.cooldownMs) continue;
      h.failures = 0;
      await setHealth(url, h);
    }
    
    available.push({ url, type: candidate.type, platform: candidate.platform || platform });
  }
  
  if (available.length === 0) {
    console.log(`[proxy] No ${platform} proxies available`);
    return null;
  }
  
  const scored = await Promise.all(
    available.map(async (candidate) => {
      const score = await calculateScore(candidate.url);
      return { url: candidate.url, type: candidate.type, score, platform: candidate.platform };
    })
  );
  
  scored.sort((a, b) => a.score - b.score);
  
  for (const candidate of scored.slice(0, Math.min(3, scored.length))) {
    const reserved = await reserveProxy(candidate.url);
    if (reserved) {
      console.log(`[proxy] Reserved ${candidate.platform} proxy: ${maskProxy(candidate.url)} (score: ${candidate.score.toFixed(2)})`);
      return candidate.url;
    }
  }
  
  console.log(`[proxy] Could not reserve any ${platform} proxy (all busy)`);
  return null;
}

function buildProxyList() {
  const list = [];
  if (PROXY_CONFIG.residential) {
    for (const p of PROXY_CONFIG.residential) {
      list.push({ url: p, type: 'residential' });
    }
  }
  return list;
}

function maskProxy(proxy) {
  if (!proxy) return 'direct';
  return proxy.replace(/\/\/[^@]+@/, '//***:***@');
}

// ─── Public API ───────────────────────────────────────────────────────────────

async function getProxy(platform = 'generic') {
  if (!PROXY_CONFIG.enabled) return undefined;
  return selectBestProxy(new Set(), platform);
}

async function runYtDlp(url, extraArgs = [], label = '', ytDlpPath = 'yt-dlp') {
  const logPrefix = label ? `[proxy:${label}]` : '[proxy]';
  const platform = getPlatformFromUrl(url);

  if (!PROXY_CONFIG.enabled || buildProxyList().length === 0) {
    console.log(`${logPrefix} Proxy not configured — using direct connection (no proxy needed)`);
    return runDirect(url, extraArgs, logPrefix, ytDlpPath);
  }

  const excluded = new Set();
  let attempts = 0;
  const jobId = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

  async function tryNextProxy() {
    attempts++;

    if (attempts > PROXY_HEALTH.maxRetries) {
      console.log(`${logPrefix} All ${PROXY_HEALTH.maxRetries} attempts failed. Falling back to DIRECT...`);
      return runDirect(url, extraArgs, logPrefix, ytDlpPath);
    }

    const proxy = await selectBestProxy(excluded, platform);
    if (!proxy) {
      console.log(`${logPrefix} No proxies available. Falling back to DIRECT...`);
      return runDirect(url, extraArgs, logPrefix, ytDlpPath);
    }

    excluded.add(proxy);
    
    const locked = await acquireLock(proxy, jobId);
    if (!locked) {
      console.log(`${logPrefix} Proxy ${maskProxy(proxy)} is locked, trying next...`);
      return tryNextProxy();
    }

    console.log(`${logPrefix} Attempt ${attempts}/${PROXY_HEALTH.maxRetries} with ${platform} proxy: ${maskProxy(proxy)}`);

    const startTime = Date.now();

    try {
      const output = await runWithProxy(url, extraArgs, proxy, logPrefix, ytDlpPath);
      const latency = Date.now() - startTime;
      await recordSuccess(proxy, latency, platform);
      await incrementUsage(proxy);
      console.log(`${logPrefix} Success with ${maskProxy(proxy)} (${latency}ms)`);
      return output;
    } catch (err) {
      const latency = Date.now() - startTime;
      const isBlock = String(err).includes('blocked') || String(err).includes('403') || String(err).includes('429');
      await recordFailure(proxy, isBlock, platform);
      await incrementUsage(proxy);
      console.error(`${logPrefix} Failed with ${maskProxy(proxy)} after ${latency}ms: ${String(err).substring(0, 150)}`);
      return tryNextProxy();
    } finally {
      setTimeout(() => {
        releaseLock(proxy, jobId);
        releaseReservation(proxy);
      }, 100);
    }
  }

  return tryNextProxy();
}

function runWithProxy(url, extraArgs, proxy, logPrefix, ytDlpPath = 'yt-dlp') {
  return new Promise((resolve, reject) => {
    const args = ['--proxy', proxy, ...extraArgs, url];
    const p = spawn(ytDlpPath, args);

    let output = '';
    let error = '';

    p.stdout.on('data', (d) => (output += d.toString()));
    p.stderr.on('data', (d) => (error += d.toString()));

    p.on('close', (code) => {
      if (code === 0) resolve(output);
      else reject(error || `yt-dlp exited with code ${code}`);
    });

    p.on('error', (err) => reject(err.message));
  });
}

function runDirect(url, extraArgs, logPrefix, ytDlpPath = 'yt-dlp') {
  return new Promise((resolve, reject) => {
    const args = [...extraArgs, url];
    console.log(`${logPrefix} Running directly (no proxy)`);
    const p = spawn(ytDlpPath, args);

    let output = '';
    let error = '';

    p.stdout.on('data', (d) => (output += d.toString()));
    p.stderr.on('data', (d) => (error += d.toString()));

    p.on('close', (code) => {
      if (code === 0) resolve(output);
      else reject(error || `yt-dlp exited with code ${code}`);
    });

    p.on('error', (err) => reject(err.message));
  });
}

async function getProxyStatus() {
  const allProxies = buildProxyList();
  const status = [];
  
  for (const { url } of allProxies) {
    const h = await getHealthCached(url);
    const locked = await isLocked(url);
    
    status.push({
      proxy: maskProxy(url),
      failures: h.failures,
      isDead: h.failures >= PROXY_HEALTH.failureThreshold,
      latency: h.latency === Infinity ? null : h.latency,
      inCooldown: h.failures >= PROXY_HEALTH.failureThreshold && (Date.now() - h.lastFailure) < PROXY_HEALTH.cooldownMs,
      locked,
      lastUsed: h.lastUsed,
    });
  }
  
  return status;
}

module.exports = { getProxy, runYtDlp, getProxyStatus };
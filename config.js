// Proxy configuration with mixed types
// Format for each proxy: "http://user:pass@ip:port"

const PROXY_CONFIG = {
  enabled: false,

  // Residential proxies only (best stability, lowest ban risk)
  residential: [
    // "http://user:pass@residential-ip1:port",
    // "http://user:pass@residential-ip2:port",
  ],

  // Platform-specific proxy groups (optional - for advanced routing)
  platformGroups: {
    // youtube: [], // Dedicated proxies for YouTube
    // instagram: [], // Dedicated proxies for Instagram
    // tiktok: [], // Dedicated proxies for TikTok
  },

  // Lock duration per job (ms) - prevents concurrent use of same proxy
  lockDurationMs: 30 * 1000, // 30 seconds

  // Enable Redis for distributed proxy tracking (falls back to Map if not available)
  useRedis: false,
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
};

// Proxy health management
const PROXY_HEALTH = {
  // How many consecutive failures before marking proxy as dead
  failureThreshold: 3,

  // Cooldown period (ms) after a proxy fails — don't reuse it during this window
  cooldownMs: 5 * 60 * 1000, // 5 minutes

  // Maximum number of retries with different proxies before falling back to direct
  maxRetries: 3,

  // Latency threshold (ms) — proxies slower than this are deprioritized
  latencyThresholdMs: 10000, // 10 seconds

  // How often (ms) to reset failure counts for proxies (give them a second chance)
  resetIntervalMs: 30 * 60 * 1000, // 30 minutes

  // Scoring weights
  scoreWeights: {
    failurePenalty: 1000, // failures * 1000
    latencyWeight: 1, // latency * 1
    timeSinceLastUsedWeight: 0.1, // (Date.now() - lastUsed) * 0.1
    usagePenalty: 500, // usageCount * 500 (ensures rotation fairness)
  },
};

module.exports = { PROXY_CONFIG, PROXY_HEALTH };
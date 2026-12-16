import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_GEMINI_PRIMARY_MODEL,
  DEFAULT_GEMINI_FALLBACK_MODEL,
} from './constants.js';
import { VALID_FB_AUTH_MODES } from '../crawler/fb-auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '../..');

/**
 * Lightweight zero-dependency .env parser.
 * Does not override environment variables already set in process.env.
 */
export function loadDotEnv(envFilePath = path.join(ROOT_DIR, '.env')) {
  if (!fs.existsSync(envFilePath)) return {};
  const loaded = {};
  const raw = fs.readFileSync(envFilePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    loaded[key] = value;
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
  return loaded;
}

/**
 * Returns normalized runtime configuration from environment variables.
 */
export function getConfig(env = process.env) {
  const r2AccountId = (env.R2_ACCOUNT_ID || '').trim();
  const r2AccessKeyId = (env.R2_ACCESS_KEY_ID || '').trim();
  const r2SecretAccessKey = (env.R2_SECRET_ACCESS_KEY || '').trim();
  const r2Bucket = (env.R2_BUCKET || '').trim();
  const r2PublicUrl = (env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');

  const r2Enabled = Boolean(
    r2AccountId && r2AccessKeyId && r2SecretAccessKey && r2Bucket && r2PublicUrl,
  );

  const rawFbStoragePath = (env.FB_STORAGE_STATE_PATH || '').trim();
  const fbStorageStatePath = rawFbStoragePath
    ? path.isAbsolute(rawFbStoragePath)
      ? rawFbStoragePath
      : path.resolve(ROOT_DIR, rawFbStoragePath)
    : path.join(ROOT_DIR, '.cache', 'fb-storage-state.json');

  const fbAuthModeRaw = (env.FB_AUTH_MODE || 'gated_only').trim().toLowerCase();
  const fbAuthMode = VALID_FB_AUTH_MODES.includes(fbAuthModeRaw) ? fbAuthModeRaw : 'gated_only';

  const parsedConcurrency = Number.parseInt(String(env.CRAWLER_CONCURRENCY ?? ''), 10);
  const crawlerConcurrency = Number.isFinite(parsedConcurrency)
    ? Math.min(3, Math.max(1, parsedConcurrency))
    : 2;

  const parsedDormantHours = Number.parseFloat(String(env.CRAWLER_DORMANT_INTERVAL_HOURS ?? ''));
  const dormantIntervalHours =
    Number.isFinite(parsedDormantHours) && parsedDormantHours >= 0 ? parsedDormantHours : 24;

  const parsedDrainMaxLoops = Number.parseInt(String(env.GEMINI_DRAIN_MAX_LOOPS ?? ''), 10);
  const drainMaxLoops =
    Number.isFinite(parsedDrainMaxLoops) && parsedDrainMaxLoops > 0 ? parsedDrainMaxLoops : 15;

  const parsedQuotaCooldownMs = Number.parseInt(String(env.GEMINI_QUOTA_COOLDOWN_MS ?? ''), 10);
  const quotaCooldownMs =
    Number.isFinite(parsedQuotaCooldownMs) && parsedQuotaCooldownMs >= 0
      ? parsedQuotaCooldownMs
      : 65000;

  return {
    rootDir: ROOT_DIR,
    paths: {
      dataDir: path.join(ROOT_DIR, 'data'),
      seedsDir: path.join(ROOT_DIR, 'data', 'seeds'),
      pagesFile: path.join(ROOT_DIR, 'data', 'pages.json'),
      pendingFile: path.join(ROOT_DIR, 'data', 'pending.json'),
      rejectedAdsFile: path.join(ROOT_DIR, 'data', 'rejected-ads.json'),
      discoveryStateFile: path.join(ROOT_DIR, 'data', 'discovery-state.json'),
      cacheMediaDir: path.join(ROOT_DIR, '.cache', 'media'),
      fbStorageStateFile: fbStorageStatePath,
      webDir: path.join(ROOT_DIR, 'web'),
      webDataDir: path.join(ROOT_DIR, 'web', 'data'),
      webAdsFile: path.join(ROOT_DIR, 'web', 'data', 'ads.json'),
      webMetaFile: path.join(ROOT_DIR, 'web', 'data', 'meta.json'),
      webMediaDir: path.join(ROOT_DIR, 'web', 'media'),
    },
    gemini: (() => {
      const apiKeys = parseGeminiApiKeys(env);
      return {
        apiKey: apiKeys[0] || '',
        apiKeys,
        primaryModel: (env.GEMINI_PRIMARY_MODEL || DEFAULT_GEMINI_PRIMARY_MODEL).trim(),
        fallbackModel: (env.GEMINI_FALLBACK_MODEL || DEFAULT_GEMINI_FALLBACK_MODEL).trim(),
        maxPerRun: Number.parseInt(env.GEMINI_MAX_PER_RUN || '200', 10) || 200,
        delayMs: Number.parseInt(env.GEMINI_DELAY_MS || '1200', 10) || 1200,
        drainAllOnSchedule:
          (env.GEMINI_DRAIN_ALL_ON_SCHEDULE || 'true').trim().toLowerCase() !== 'false',
        drainMaxLoops,
        quotaCooldownMs,
      };
    })(),
    r2: {
      enabled: r2Enabled,
      accountId: r2AccountId,
      accessKeyId: r2AccessKeyId,
      secretAccessKey: r2SecretAccessKey,
      bucket: r2Bucket,
      publicUrl: r2PublicUrl,
      endpoint: r2AccountId ? `https://${r2AccountId}.r2.cloudflarestorage.com` : '',
    },
    crawler: {
      headless: (env.PLAYWRIGHT_HEADLESS || 'true').toLowerCase() !== 'false',
      pageCountry: (env.CRAWLER_PAGE_COUNTRY || 'ALL').trim().toUpperCase() || 'ALL',
      maxScrolls: Number.parseInt(env.CRAWLER_MAX_SCROLLS || '80', 10) || 80,
      scrollWaitMs: Number.parseInt(env.CRAWLER_SCROLL_WAIT_MS || '1800', 10) || 1800,
      blockHeavyAssets: (env.CRAWLER_BLOCK_HEAVY_ASSETS || 'true').toLowerCase() !== 'false',
      rateLimitCooldownMs:
        Number.parseInt(env.CRAWLER_RATE_LIMIT_COOLDOWN_MS || '15000', 10) || 15000,
      concurrency: crawlerConcurrency,
      dormantIntervalHours,
      fbAuth: {
        mode: fbAuthMode,
        storageStatePath: fbStorageStatePath,
        authDelayMs: Number.parseInt(env.FB_AUTH_DELAY_MS || '3000', 10) || 3000,
        probeZeroAdPages: (env.FB_AUTH_PROBE_ZERO_AD_PAGES || 'true').toLowerCase() !== 'false',
      },
    },
    discovery: {
      trackABatch: Number.parseInt(env.DISCOVERY_TRACK_A_BATCH || '15', 10) || 15,
      trackBBatch: Number.parseInt(env.DISCOVERY_TRACK_B_BATCH || '24', 10) || 24,
      trackCBatch: Number.parseInt(env.DISCOVERY_TRACK_C_BATCH || '24', 10) || 24,
      authProbeMoi: (env.DISCOVERY_AUTH_PROBE_MOI || 'true').trim().toLowerCase() !== 'false',
    },
  };
}

export function parseGeminiApiKeys(env = process.env) {
  const raw = [env?.GEMINI_API_KEYS, env?.GEMINI_API_KEY]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(',');
  const seen = new Set();
  const keys = [];
  for (const part of raw.split(',')) {
    const k = part.trim();
    if (k && !seen.has(k)) {
      seen.add(k);
      keys.push(k);
    }
  }
  return keys;
}

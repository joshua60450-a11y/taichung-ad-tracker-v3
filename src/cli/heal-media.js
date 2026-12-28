#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getConfig, loadDotEnv } from '../config/env.js';
import { inspectStorageStateFile } from '../crawler/fb-auth.js';
import { StateStore } from '../pipeline/state-store.js';
import { MediaStore } from '../storage/media-store.js';
import { readJsonSafe, writeJsonAtomic } from '../utils/fs-atomic.js';
import { formatTaipeiISO } from '../utils/time.js';

export function getAdMissingMediaFlags(ad) {
  if (!ad || typeof ad !== 'object' || ad.status !== 'active') {
    return { missingImages: false, missingVideo: false, missingPoster: false };
  }
  const hasImages = Array.isArray(ad.images) && ad.images.length > 0;
  const hasVideoUrl = Boolean(ad.video_url);
  const hasPosterUrl = Boolean(ad.video_poster_url);
  const isVideo = ad.media_type === 'video';

  const missingImages = !isVideo && !hasImages;
  const missingVideo = (isVideo || Boolean(hasPosterUrl && !hasImages)) && !hasVideoUrl;
  const missingPoster = (isVideo || hasVideoUrl) && !hasPosterUrl;

  return { missingImages, missingVideo, missingPoster };
}

export function isAdMissingMedia(ad) {
  const { missingImages, missingVideo, missingPoster } = getAdMissingMediaFlags(ad);
  return missingImages || missingVideo || missingPoster;
}

/**
 * Selectively downloads and publishes ONLY missing media fields for an active ad,
 * merging recovered URLs onto `stored` without clobbering existing valid assets.
 */
export async function healSingleAdMedia(stored, fresh, mediaStore) {
  if (!stored || !fresh || !mediaStore) {
    return { healed: false, filledFields: [] };
  }
  const flags = getAdMissingMediaFlags(stored);
  if (!flags.missingImages && !flags.missingVideo && !flags.missingPoster) {
    return { healed: false, filledFields: [] };
  }

  const adId = String(stored.ad_archive_id);
  try {
    const cachedMedia = await mediaStore.cacheAdMedia(fresh, {
      includeImages: flags.missingImages,
      includeVideo: flags.missingVideo,
      includePoster: flags.missingPoster,
    });
    const hasCachedAssets =
      (flags.missingImages && (cachedMedia?.images?.length || 0) > 0) ||
      (flags.missingPoster && Boolean(cachedMedia?.videoPoster)) ||
      (flags.missingVideo && Boolean(cachedMedia?.video));
    if (!hasCachedAssets) {
      return { healed: false, filledFields: [] };
    }

    const published = await mediaStore.publishAdMedia(adId, cachedMedia);
    const filledFields = [];

    if (
      flags.missingImages &&
      !(Array.isArray(stored.images) && stored.images.length > 0) &&
      Array.isArray(published.images) &&
      published.images.length > 0
    ) {
      stored.images = published.images;
      filledFields.push('images');
    }
    if (flags.missingVideo && !stored.video_url && published.video_url) {
      stored.video_url = published.video_url;
      filledFields.push('video_url');
    }
    if (flags.missingPoster && !stored.video_poster_url && published.video_poster_url) {
      stored.video_poster_url = published.video_poster_url;
      filledFields.push('video_poster_url');
    }

    if (filledFields.length === 0) {
      return { healed: false, filledFields: [] };
    }

    if (published.storage_mode) {
      stored.media_storage = published.storage_mode;
    }
    stored.media_type =
      stored.video_url || stored.video_poster_url || stored.media_type === 'video'
        ? 'video'
        : (stored.images?.length || 0) > 1
          ? 'carousel'
          : 'image';

    return { healed: true, filledFields };
  } finally {
    mediaStore.cleanupAdCache(adId);
  }
}

export function getPageCooldownHours(consecutiveMisses, baseCooldownHours = 6) {
  const misses = Number(consecutiveMisses);
  const base = Number(baseCooldownHours);
  if (!Number.isFinite(misses) || misses <= 0 || !Number.isFinite(base) || base <= 0) {
    return 0;
  }
  return Math.min(48, base * 2 ** Math.min(3, Math.floor(misses) - 1));
}

export function groupMissingMediaAdsByPage(
  ads,
  {
    limitPages = 25,
    state = null,
    cooldownHours = 6,
    now = new Date(),
    onlyPageIds = null,
    force = false,
  } = {},
) {
  const allowedPages =
    onlyPageIds && (onlyPageIds.size > 0 || onlyPageIds.length > 0)
      ? new Set(Array.from(onlyPageIds).map((id) => String(id).trim()).filter(Boolean))
      : null;

  const byPage = new Map();
  for (const ad of Array.isArray(ads) ? ads : []) {
    if (!isAdMissingMedia(ad)) continue;
    const pageId = String(ad.page_id || '').trim();
    if (!pageId) continue;
    if (allowedPages && !allowedPages.has(pageId)) continue;
    if (!byPage.has(pageId)) {
      byPage.set(pageId, {
        pageId,
        pageName: ad.page_name || ad.project_name || pageId,
        ads: [],
      });
    }
    byPage.get(pageId).ads.push(ad);
  }

  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  const statePages = state?.pages && typeof state.pages === 'object' ? state.pages : {};
  const eligible = [];

  for (const group of byPage.values()) {
    const entry = statePages[group.pageId] || null;
    const misses = Number(entry?.consecutive_misses) || 0;
    const parsedAttemptMs = entry?.last_attempted_at ? Date.parse(entry.last_attempted_at) : NaN;
    const lastAttemptedAtMs = Number.isFinite(parsedAttemptMs) ? parsedAttemptMs : -1;

    if (!force && cooldownHours > 0 && lastAttemptedAtMs >= 0) {
      const waitHours = getPageCooldownHours(misses, cooldownHours);
      if (waitHours > 0) {
        const elapsedHours = (nowMs - lastAttemptedAtMs) / 3_600_000;
        if (elapsedHours < waitHours) {
          continue;
        }
      }
    }

    eligible.push({
      ...group,
      lastAttemptedAtMs,
    });
  }

  eligible.sort((a, b) => {
    const aNever = a.lastAttemptedAtMs < 0;
    const bNever = b.lastAttemptedAtMs < 0;
    if (aNever !== bNever) return aNever ? -1 : 1;
    if (a.lastAttemptedAtMs !== b.lastAttemptedAtMs) {
      return a.lastAttemptedAtMs - b.lastAttemptedAtMs;
    }
    return b.ads.length - a.ads.length;
  });

  const sliced = limitPages > 0 ? eligible.slice(0, limitPages) : eligible;
  return sliced.map(({ lastAttemptedAtMs: _ignore, ...rest }) => rest);
}

export function parseHealCliArgs(argv) {
  let limitPages = 25;
  let cooldownHours = 6;
  const pageIds = [];
  let force = false;
  let dryRun = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--limit' && argv[i + 1]) {
      const n = Number.parseInt(argv[i + 1], 10);
      if (Number.isFinite(n) && n > 0) limitPages = n;
      i += 1;
    } else if (arg.startsWith('--limit=')) {
      const n = Number.parseInt(arg.slice('--limit='.length), 10);
      if (Number.isFinite(n) && n > 0) limitPages = n;
    } else if (arg === '--cooldown-hours' && argv[i + 1]) {
      const h = Number.parseFloat(argv[i + 1]);
      if (Number.isFinite(h) && h >= 0) cooldownHours = h;
      i += 1;
    } else if (arg.startsWith('--cooldown-hours=')) {
      const h = Number.parseFloat(arg.slice('--cooldown-hours='.length));
      if (Number.isFinite(h) && h >= 0) cooldownHours = h;
    } else if (arg === '--page' && argv[i + 1]) {
      const pid = argv[i + 1].trim();
      if (pid) pageIds.push(pid);
      i += 1;
    } else if (arg.startsWith('--page=')) {
      const pid = arg.slice('--page='.length).trim();
      if (pid) pageIds.push(pid);
    }
  }

  return {
    limitPages,
    cooldownHours,
    onlyPageIds: pageIds.length > 0 ? pageIds : null,
    force,
    dryRun,
    help,
  };
}

export async function healMissingMedia({
  config,
  limitPages = 25,
  cooldownHours = 6,
  onlyPageIds = null,
  force = false,
  dryRun = false,
  mediaStoreOverride = null,
  crawlPageImpl = null,
  logger = console,
  now = new Date(),
} = {}) {
  const stateStore = new StateStore(config.paths);
  if (!fs.existsSync(config.paths.webAdsFile)) {
    logger.log('[heal-media] web/data/ads.json not found; nothing to heal.');
    return {
      totalMissing: 0,
      eligiblePages: 0,
      patrolledPages: 0,
      healedCount: 0,
      rateLimited: false,
    };
  }

  const ads = stateStore.loadPublishedAds();
  const pagesState = stateStore.loadPages();
  const pagesMap = pagesState?.pages || {};
  const stateFile = path.join(path.dirname(config.paths.cacheMediaDir), 'heal-media-state.json');
  const healerState = readJsonSafe(stateFile, { version: 1, updated_at: null, pages: {} });
  if (!healerState.pages || typeof healerState.pages !== 'object') {
    healerState.pages = {};
  }

  const totalMissing = ads.filter(isAdMissingMedia).length;
  const groups = groupMissingMediaAdsByPage(ads, {
    limitPages,
    state: healerState,
    cooldownHours,
    now,
    onlyPageIds,
    force,
  });

  logger.log(
    `[heal-media] Found ${totalMissing} active ad(s) missing media; patrolling ${groups.length} eligible page(s) (limit=${limitPages}, cooldown=${cooldownHours}h)...`,
  );

  if (groups.length === 0 || dryRun) {
    return {
      totalMissing,
      eligiblePages: groups.length,
      patrolledPages: 0,
      healedCount: 0,
      rateLimited: false,
    };
  }

  const mediaStore = mediaStoreOverride || new MediaStore(config);
  const adById = new Map(ads.map((a) => [String(a.ad_archive_id), a]));

  const maxScrolls = Math.min(config.crawler?.maxScrolls || 80, 20);
  const scrollWaitMs = config.crawler?.scrollWaitMs || 1800;
  const country = config.crawler?.pageCountry || 'ALL';
  const fbAuthCfg = config.crawler?.fbAuth || { mode: 'gated_only' };
  const fbAuthReady =
    fbAuthCfg.mode !== 'off' &&
    Boolean(fbAuthCfg.storageStatePath && inspectStorageStateFile(fbAuthCfg.storageStatePath).valid);

  let anonSession = null;
  let authSession = null;
  let anonTargetsSinceRecycle = 0;
  let authTargetsSinceRecycle = 0;
  const RECYCLE_EVERY = 15;
  let crawlLib = null;

  const ensureBrowserCrawl = async (group, expectAuth) => {
    if (!crawlLib) {
      crawlLib = await import('../crawler/meta-ad-library.js');
    }
    if (expectAuth) {
      if (!authSession || authTargetsSinceRecycle >= RECYCLE_EVERY) {
        if (authSession?.browser) {
          await authSession.browser.close().catch(() => {});
        }
        authSession = await crawlLib.launchCrawlerBrowser({
          headless: config.crawler?.headless ?? true,
          blockHeavyAssets: config.crawler?.blockHeavyAssets ?? true,
          storageStatePath: fbAuthCfg.storageStatePath,
        });
        authTargetsSinceRecycle = 0;
      }
      authTargetsSinceRecycle += 1;
      return crawlLib.crawlAdLibraryTarget(authSession.context, {
        pageId: group.pageId,
        country,
        activeStatus: 'active',
        maxScrolls,
        scrollWaitMs: Math.max(scrollWaitMs, fbAuthCfg.authDelayMs || 3000),
        expectAuth: true,
      });
    }

    if (!anonSession || anonTargetsSinceRecycle >= RECYCLE_EVERY) {
      if (anonSession?.browser) {
        await anonSession.browser.close().catch(() => {});
      }
      anonSession = await crawlLib.launchCrawlerBrowser({
        headless: config.crawler?.headless ?? true,
        blockHeavyAssets: config.crawler?.blockHeavyAssets ?? true,
      });
      anonTargetsSinceRecycle = 0;
    }
    anonTargetsSinceRecycle += 1;
    return crawlLib.crawlAdLibraryTarget(anonSession.context, {
      pageId: group.pageId,
      country,
      activeStatus: 'active',
      maxScrolls,
      scrollWaitMs,
      expectAuth: false,
    });
  };

  let patrolledPages = 0;
  let healedCount = 0;
  let rateLimited = false;
  let consecutiveNetworkErrors = 0;

  try {
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i];
      const pageMeta = pagesMap[group.pageId] || {};
      const expectAuth =
        fbAuthReady &&
        (fbAuthCfg.mode === 'all' || Boolean(pageMeta.requires_auth));

      logger.log(
        `[heal-media] (${i + 1}/${groups.length}) Patrolling ${group.pageName} (${group.pageId}) for ${group.ads.length} missing ad(s)...`,
      );

      let result;
      try {
        result = crawlPageImpl
          ? await crawlPageImpl({
              group,
              pageId: group.pageId,
              country,
              activeStatus: 'active',
              maxScrolls,
              scrollWaitMs,
              expectAuth,
            })
          : await ensureBrowserCrawl(group, expectAuth);
      } catch (err) {
        logger.warn(`[heal-media] Failed page ${group.pageId}: ${err.message}`);
        const prevEntry = healerState.pages[group.pageId] || {};
        healerState.pages[group.pageId] = {
          ...prevEntry,
          last_attempted_at: formatTaipeiISO(now),
          consecutive_misses: (Number(prevEntry.consecutive_misses) || 0) + 1,
          last_healed_count: 0,
        };
        patrolledPages += 1;
        continue;
      }

      if (
        result?.rateLimitCode ||
        result?.endReason === 'rate_limited' ||
        result?.endReason === 'hard_blocked'
      ) {
        logger.warn(
          `[heal-media] Rate limit / block signal (${result.endReason || result.rateLimitCode}) on page ${group.pageId}; stopping patrol early.`,
        );
        rateLimited = true;
        break;
      }

      if (
        (result?.endReason === 'navigation_error' || result?.endReason === 'browser_closed') &&
        (result?.ads || []).length === 0
      ) {
        consecutiveNetworkErrors += 1;
        logger.warn(
          `[heal-media] Transient ${result.endReason} on page ${group.pageId} (${result.error || 'unknown'}); preserving eligibility for next run.`,
        );
        if (consecutiveNetworkErrors >= 2) {
          logger.warn(
            `[heal-media] ${consecutiveNetworkErrors} consecutive network/browser errors; stopping patrol early without cooling down remaining pages.`,
          );
          break;
        }
        continue;
      }
      consecutiveNetworkErrors = 0;

      const freshById = new Map(
        (result?.ads || []).map((fa) => [String(fa.ad_archive_id), fa]),
      );

      let pageHealed = 0;
      for (const targetAd of group.ads) {
        const adId = String(targetAd.ad_archive_id);
        const fresh = freshById.get(adId);
        if (!fresh) continue;

        const stored = adById.get(adId);
        if (!stored) continue;

        const healRes = await healSingleAdMedia(stored, fresh, mediaStore);
        if (healRes.healed) {
          healedCount += 1;
          pageHealed += 1;
        }
      }

      patrolledPages += 1;
      const nowIso = formatTaipeiISO(now);
      const prevEntry = healerState.pages[group.pageId] || {};
      healerState.pages[group.pageId] =
        pageHealed > 0
          ? {
              ...prevEntry,
              last_attempted_at: nowIso,
              last_healed_at: nowIso,
              consecutive_misses: 0,
              last_healed_count: pageHealed,
            }
          : {
              ...prevEntry,
              last_attempted_at: nowIso,
              consecutive_misses: (Number(prevEntry.consecutive_misses) || 0) + 1,
              last_healed_count: 0,
            };
    }
  } finally {
    if (anonSession?.browser) {
      await anonSession.browser.close().catch(() => {});
    }
    if (authSession?.browser) {
      await authSession.browser.close().catch(() => {});
    }
  }

  if (patrolledPages > 0) {
    healerState.updated_at = formatTaipeiISO(now);
    writeJsonAtomic(stateFile, healerState);
  }

  if (healedCount > 0) {
    stateStore.savePublishedAds(ads);
    logger.log(
      `[heal-media] ✓ Healed media for ${healedCount} ad(s) and updated ${path.basename(config.paths.webAdsFile)}.`,
    );
  } else {
    logger.log('[heal-media] No additional media could be recovered in this patrol.');
  }

  return {
    totalMissing,
    eligiblePages: groups.length,
    patrolledPages,
    healedCount,
    rateLimited,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseHealCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: node src/cli/heal-media.js [options]

Options:
  --limit <N>            Max pages to patrol per run (default: 25)
  --cooldown-hours <H>   Base cooldown hours for misses with exponential backoff up to 48h (default: 6)
  --page <PAGE_ID>       Restrict patrol to specific page ID (repeatable)
  --force                Ignore per-page cooldown and patrol eligible pages now
  --dry-run              Report missing media pages without launching Chromium
  -h, --help             Show this help message`);
  } else {
    loadDotEnv();
    healMissingMedia({
      config: getConfig(),
      limitPages: opts.limitPages,
      cooldownHours: opts.cooldownHours,
      onlyPageIds: opts.onlyPageIds,
      force: opts.force,
      dryRun: opts.dryRun,
    }).catch((err) => {
      console.error('[heal-media] Fatal error:', err);
      process.exit(1);
    });
  }
}

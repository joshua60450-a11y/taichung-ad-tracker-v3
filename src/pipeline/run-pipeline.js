import { buildTrackAQueries, loadMoiTaichungProjects } from '../discovery/track-a-moi.js';
import {
  buildTrackBQueries,
  deriveDeveloperSearchQuery,
  loadDeveloperRoster,
} from '../discovery/track-b-developers.js';
import {
  buildFullTrackCPool,
  buildRadarQueries,
  buildTrackCQueries,
} from '../discovery/track-c-geo.js';
import {
  getAdMissingMediaFlags,
  healSingleAdMedia,
  isAdMissingMedia,
} from '../cli/heal-media.js';
import { inspectStorageStateFile, shouldProbeWithAuth } from '../crawler/fb-auth.js';
import { KNOWN_REJECTED_PAGE_IDS } from '../filters/district-integrity.js';
import {
  ALLOWED_SALES_AGENCIES_RE,
  PAGE_NAME_BROKER_RE,
  STRONG_HOUSING_SIGNAL_RE,
  isMultiCityDeveloperPage,
  prefilterAd,
} from '../filters/prefilter.js';
import { MediaStore } from '../storage/media-store.js';
import { formatTaipeiISO } from '../utils/time.js';
import { drainPendingQueueUntilEmpty, processPendingQueue } from './audit-queue.js';
import { reconcilePageAdLifecycle } from './lifecycle.js';
import { StateStore } from './state-store.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Returns true if a Layer 1 tracked page had 0 active ads confirmed at end-of-results
 * within `dormantIntervalHours`, so routine crawls can skip it safely.
 */
export function isDormantPageEligibleForSkip(
  pageRec,
  { now = new Date(), dormantIntervalHours = 24, allPages = false, targetPageIds = null } = {},
) {
  if (!pageRec || allPages) return false;
  if (Array.isArray(targetPageIds) && targetPageIds.length > 0) return false;
  const intervalHours = Number(dormantIntervalHours);
  if (!(intervalHours > 0)) return false;
  if (pageRec.last_active_ad_count !== 0 || pageRec.last_reached_end !== true) {
    return false;
  }
  if (!pageRec.last_crawled_at) return false;
  const lastCrawledMs = Date.parse(pageRec.last_crawled_at);
  if (Number.isNaN(lastCrawledMs)) return false;
  const elapsedMs = now.getTime() - lastCrawledMs;
  if (elapsedMs < 0) return true;
  return elapsedMs < intervalHours * 3600 * 1000;
}

/**
 * Sorts Layer 1 active pages so never-crawled pages (`!p.last_crawled_at`) crawl FIRST,
 * followed by previously crawled pages ordered oldest `last_crawled_at` first.
 */
export function sortLayer1Pages(pages) {
  return [...(pages || [])].sort((a, b) => {
    const aNever = !a?.last_crawled_at;
    const bNever = !b?.last_crawled_at;
    if (aNever !== bNever) return aNever ? -1 : 1;
    if (aNever && bNever) return 0;

    const aMs = Date.parse(a.last_crawled_at);
    const bMs = Date.parse(b.last_crawled_at);
    const aValid = !Number.isNaN(aMs);
    const bValid = !Number.isNaN(bMs);
    if (aValid !== bValid) return aValid ? 1 : -1;
    if (aValid && bValid && aMs !== bMs) return aMs - bMs;
    return 0;
  });
}

/**
 * Runs Layer 1 page crawls across `concurrency` (clamped 1..3) workers with stagger/jitter,
 * automatically downgrading active concurrency to 1 upon any `rate_limited` response,
 * and calling `onPageDone` synchronously on the main JS event loop per completed page.
 */
export async function runLayer1PagePool({
  pages = [],
  concurrency = 2,
  crawlPage,
  onPageDone,
  onCleanupWorker = null,
  sleepFn = sleep,
  randomFn = Math.random,
  logger = console,
} = {}) {
  if (!Array.isArray(pages) || pages.length === 0) {
    return { initialConcurrency: 1, finalConcurrency: 1, downgradedToOne: false };
  }

  const parsedConc = Number.parseInt(String(concurrency ?? ''), 10);
  const clampedConc = Number.isFinite(parsedConc) ? Math.min(3, Math.max(1, parsedConc)) : 2;
  const initialConcurrency = Math.min(clampedConc, pages.length);

  let activeLimit = initialConcurrency;
  let downgradedToOne = false;
  let nextIndex = 0;

  const downgradeToOne = (reason = 'rate_limited') => {
    if (activeLimit > 1) {
      logger.warn?.(
        `  [Layer 1 Pool] ${reason} detected — downgrading Layer 1 concurrency from ${activeLimit} to 1`,
      );
      activeLimit = 1;
      downgradedToOne = true;
    }
  };

  const workerLoop = async (workerId) => {
    let didAnonCrawl = false;
    try {
      if (workerId > 0) {
        const staggerMs = workerId * (350 + Math.floor(randomFn() * 450));
        if (staggerMs > 0) await sleepFn(staggerMs);
      }

      while (true) {
        if (workerId >= activeLimit) break;

        if (didAnonCrawl) {
          const jitterMs = 250 + Math.floor(randomFn() * 550);
          if (jitterMs > 0) await sleepFn(jitterMs);
          if (workerId >= activeLimit) break;
        }

        const idx = nextIndex;
        if (idx >= pages.length) break;
        nextIndex += 1;

        const pageRec = pages[idx];
        const outcome = await crawlPage(pageRec, {
          workerId,
          onRateLimit: () => downgradeToOne('rate_limited'),
        });

        didAnonCrawl = Boolean(outcome?.usedAnon);
        if (outcome?.rateLimited) {
          downgradeToOne('rate_limited');
        }

        onPageDone(pageRec, outcome);
      }
    } finally {
      if (onCleanupWorker) {
        await onCleanupWorker(workerId);
      }
    }
  };

  await Promise.all(Array.from({ length: initialConcurrency }, (_, workerId) => workerLoop(workerId)));

  return {
    initialConcurrency,
    finalConcurrency: activeLimit,
    downgradedToOne,
  };
}

/**
 * Automatically upgrades known nationwide corporate developer/agency/portal pages (e.g. "遠雄房地產",
 * "樂居Daniel") from `taichung_project` to `multi_city_developer`, and downgrades individual
 * resale broker pages (`PAGE_NAME_BROKER_RE` without allowed agency exemption) to `rejected`.
 * Never overrides `rejected` or `manual_watchlist`.
 */
export function reclassifyKnownMultiCityPages(stateStore, logger = console) {
  const pagesState = stateStore.loadPages();
  let changed = 0;
  for (const pageRec of Object.values(pagesState.pages || {})) {
    if (pageRec.category === 'multi_city_developer') {
      if (pageRec.project_name || pageRec.district || pageRec.zone) {
        pageRec.project_name = '';
        pageRec.district = '';
        pageRec.zone = '';
        pageRec.updated_at = formatTaipeiISO();
        changed += 1;
        logger.log?.(
          `  [Auto-Classify] Cleared stale single-project fields on multi_city_developer "${pageRec.page_name}" (${pageRec.page_id})`,
        );
      }
      continue;
    }
    if (pageRec.category !== 'taichung_project') continue;
    if (KNOWN_REJECTED_PAGE_IDS.has(String(pageRec.page_id || ''))) {
      pageRec.category = 'rejected';
      pageRec.updated_at = formatTaipeiISO();
      changed += 1;
      logger.log?.(
        `  [Auto-Classify] Downgraded known rejected page "${pageRec.page_name}" (${pageRec.page_id}) -> rejected`,
      );
    } else if (isMultiCityDeveloperPage(pageRec.page_name)) {
      pageRec.category = 'multi_city_developer';
      pageRec.project_name = '';
      pageRec.district = '';
      pageRec.zone = '';
      pageRec.updated_at = formatTaipeiISO();
      changed += 1;
      logger.log?.(
        `  [Auto-Classify] Reclassified "${pageRec.page_name}" (${pageRec.page_id}) -> multi_city_developer`,
      );
    } else if (
      PAGE_NAME_BROKER_RE.test(pageRec.page_name || '') &&
      !ALLOWED_SALES_AGENCIES_RE.test(pageRec.page_name || '')
    ) {
      pageRec.category = 'rejected';
      pageRec.updated_at = formatTaipeiISO();
      changed += 1;
      logger.log?.(
        `  [Auto-Classify] Downgraded resale/broker page "${pageRec.page_name}" (${pageRec.page_id}) -> rejected`,
      );
    }
  }
  if (changed > 0) {
    stateStore.savePages(pagesState);
  }
  return changed;
}

/**
 * Auto-heals `data/rejected-ads.json` entries that were falsely rejected as:
 * 1. `outside_taichung_phone` due to legacy parsing of non-geographic numbers (0800/0809, 09xx, 070/050/020)
 * 2. `outside_taichung_multi_city` on verified `taichung_project` pages (e.g. "台北101" comparison copy)
 */
export function unblockFalseTollFreeRejections(stateStore, logger = console) {
  const rejectedState = stateStore.loadRejectedAds();
  const pagesMap = stateStore.loadPages().pages || {};
  const map = rejectedState.rejected || {};
  const unblockedIds = [];

  for (const [id, rec] of Object.entries(map)) {
    if (rec?.source !== 'prefilter') continue;

    if (rec.reason === 'outside_taichung_phone') {
      const match = String(rec.details || '').match(/\(([^)]+)\)/);
      const digits = (match ? match[1] : '').replace(/\D/g, '');
      if (/^(?:080[09]|09\d|070|050|020|00\d)/.test(digits)) {
        delete map[id];
        unblockedIds.push(id);
      }
    } else if (
      rec.reason === 'outside_taichung_multi_city' &&
      rec.page_id &&
      pagesMap[String(rec.page_id)]?.category === 'taichung_project'
    ) {
      delete map[id];
      unblockedIds.push(id);
    }
  }

  if (unblockedIds.length > 0) {
    stateStore.saveRejectedAds(rejectedState);
    logger.log?.(
      `  [Auto-Heal] Unblocked ${unblockedIds.length} falsely rejected ad(s) in data/rejected-ads.json`,
    );
  }
  return unblockedIds.length;
}

/**
 * Reconciles `status` of queued `data/pending.json` items for a single crawled page.
 * Strictly marks unseen pending items for this page as `ended` ONLY when `reachedEnd === true && !error`.
 */
export function reconcilePagePendingStatus(
  stateStore,
  { pageId, activeAds = [], reachedEnd = false, error = null } = {},
) {
  if (!reachedEnd || error || !pageId) return 0;
  const targetPageId = String(pageId);
  const pendingState = stateStore.loadPending();
  const activeIds = new Set((activeAds || []).map((a) => String(a.ad_archive_id)));

  let markedEnded = 0;
  let changed = false;

  for (const item of Object.values(pendingState.items || {})) {
    if (!item || String(item.page_id || '') !== targetPageId) continue;
    const isStillActive = activeIds.has(String(item.ad_archive_id));
    if (isStillActive) {
      if (item.status !== 'active') {
        item.status = 'active';
        changed = true;
      }
    } else if (item.status !== 'ended') {
      item.status = 'ended';
      markedEnded += 1;
      changed = true;
    }
  }

  if (changed) {
    stateStore.savePending(pendingState);
  }
  return markedEnded;
}

/**
 * Returns true if an unknown Track B discovery candidate is legacy `keyword_unordered` single-char
 * split spam (the searched developer brand stem does not appear contiguously in the ad AND the page
 * name does not carry a strong housing signal).
 */
function isTrackBFuzzyNoise(ad, discoveryTrack, discoveryHint) {
  if (discoveryTrack !== 'track_b_developers') return false;
  const dev = discoveryHint?.developer;
  if (!dev) return false;
  const stem = deriveDeveloperSearchQuery({ name: dev, role: 'taichung_developer' });
  if (!stem) return false;
  const fullTxt = [
    ad?.page_name,
    ad?.body,
    ad?.link_title,
    ad?.link_caption,
    ad?.link_description,
    ...(Array.isArray(ad?.extra_texts) ? ad.extra_texts : []),
    ...(Array.isArray(ad?.cards)
      ? ad.cards.map((c) => [c?.title, c?.body, c?.caption].filter(Boolean).join(' '))
      : []),
  ]
    .filter(Boolean)
    .join(' ');
  if (fullTxt.includes(stem) || fullTxt.includes(dev)) return false;
  // Still keep if the page_name itself is obviously a housing developer/project (e.g. 新建案/建設)
  if (STRONG_HOUSING_SIGNAL_RE.test(ad?.page_name || '')) return false;
  return true;
}

/**
 * Purges non-real-estate spam and legacy Meta `keyword_unordered` fuzzy-split noise from
 * `data/pending.json` with 0 Gemini calls. Never drops items belonging to known `taichung_project`
 * or `manual_watchlist` pages.
 */
export function purgeIrrelevantPendingItems(stateStore, logger = console) {
  const pendingState = stateStore.loadPending();
  const pagesMap = stateStore.loadPages().pages || {};
  const items = pendingState.items || {};

  let purgedFuzzy = 0;
  let purgedPrefilter = 0;

  for (const [id, item] of Object.entries(items)) {
    const knownPage = item?.page_id ? pagesMap[String(item.page_id)] || null : null;
    if (knownPage?.category === 'taichung_project' || knownPage?.category === 'manual_watchlist') {
      continue;
    }

    if (isTrackBFuzzyNoise(item, item?.discovery_track, item?.discovery_hint)) {
      delete items[id];
      purgedFuzzy += 1;
      continue;
    }

    const effectiveCategory =
      knownPage?.category ||
      (isMultiCityDeveloperPage(item?.page_name) ? 'multi_city_developer' : null);
    const check = prefilterAd(item, { pageCategory: effectiveCategory });
    if (!check.pass) {
      delete items[id];
      purgedPrefilter += 1;
      if (check.reason !== 'non_real_estate_irrelevant') {
        stateStore.markAdPermanentlyRejected(id, {
          reason: check.reason,
          details: check.details,
          pageId: item?.page_id,
          pageName: item?.page_name,
          source: 'prefilter_recheck',
        });
      }
    }
  }

  const totalPurged = purgedFuzzy + purgedPrefilter;
  if (totalPurged > 0) {
    stateStore.savePending(pendingState);
    logger.log?.(
      `  [Auto-Clean] Purged ${totalPurged} non-real-estate/fuzzy-noise item(s) from data/pending.json ` +
        `(Track B fuzzy: ${purgedFuzzy}, prefilter: ${purgedPrefilter}; remaining: ${Object.keys(items).length})`,
    );
  }
  return { totalPurged, purgedFuzzy, purgedPrefilter, remaining: Object.keys(items).length };
}

/**
 * Main 3-Layer Pipeline Orchestrator.
 *
 * Execution order:
 * 1. Priority drain existing `data/pending.json` backlog (from any prior 429 pause).
 * 2. Layer 1 Crawl: Crawl all known pages in `data/pages.json` (`taichung_project`,
 *    `multi_city_developer`, `manual_watchlist`; strictly skip `rejected`).
 *    - Known `taichung_project` pages scroll ALL THE WAY TO BOTTOM to capture 0-text teasers too.
 *    - Strictly check `reachedEnd === true` before marking unseen active ads `ended`.
 * 3. Layer 2 Discovery (Tracks A + B + C):
 *    - Track A: Unbound MOI Taichung pre-sale projects
 *    - Track B: Taichung developer & sales agency roster rotation
 *    - Track C: Taichung zones × 04-2/04-3 × all 29 districts batch rotation
 * 4. Queue new candidates that pass zero-false-positive prefilter (and aren't in `rejected-ads.json`
 *    or `web/data/ads.json`) into `data/pending.json`.
 * 5. Layer 3 Mandatory Gemini Multimodal Audit:
 *    - Drain newly queued items through Gemini (3.5-flash-lite -> 3.1-flash-lite fallback).
 *    - Update `web/data/meta.json` system monitor telemetry (accurate Asia/Taipei `last_updated`).
 */

export function buildSystemMeta({ stateStore, config, lastRunSummary = null }) {
  const ads = stateStore.loadPublishedAds();
  const pagesMap = stateStore.loadPages().pages || {};
  const pages = Object.values(pagesMap);
  const pendingItems = Object.values(stateStore.loadPending().items || {});
  const pendingCount = pendingItems.length;
  const rejectedAdsCount = Object.keys(stateStore.loadRejectedAds().rejected || {}).length;

  const pendingByPage = new Map();
  for (const item of pendingItems) {
    if (!item || typeof item !== 'object') continue;
    const pageId = String(item.page_id || '').trim();
    if (!pageId) continue;
    const knownPage = pagesMap[pageId];
    if (knownPage?.category === 'rejected') continue;
    const existing = pendingByPage.get(pageId);
    const pageName = String(knownPage?.page_name || item.page_name || pageId).trim();
    const projectName = String(knownPage?.project_name || '').trim();
    if (existing) {
      existing.count += 1;
      if (!existing.page_name && pageName) existing.page_name = pageName;
      if (!existing.project_name && projectName) existing.project_name = projectName;
    } else {
      pendingByPage.set(pageId, {
        page_id: pageId,
        page_name: pageName,
        project_name: projectName,
        count: 1,
      });
    }
  }
  const pendingPages = Array.from(pendingByPage.values()).sort(
    (a, b) => b.count - a.count || a.page_id.localeCompare(b.page_id),
  );

  const activeAds = ads.filter((a) => a.status === 'active');
  const endedAds = ads.filter((a) => a.status === 'ended');

  const pageCounts = {
    taichung_project: pages.filter((p) => p.category === 'taichung_project').length,
    multi_city_developer: pages.filter((p) => p.category === 'multi_city_developer').length,
    manual_watchlist: pages.filter((p) => p.category === 'manual_watchlist').length,
    rejected: pages.filter((p) => p.category === 'rejected').length,
    requires_auth: pages.filter((p) => p.category !== 'rejected' && p.requires_auth === true).length,
    total_tracked: pages.filter((p) => p.category !== 'rejected').length,
  };

  const uniqueProjects = new Set(
    ads.map((a) => `${a.page_id}::${a.project_name || a.page_name}`),
  ).size;

  const totalVariants = activeAds.reduce(
    (sum, a) => sum + Math.max(1, Number(a.collation_count) || 1),
    0,
  );

  return {
    version: '3.0.0',
    timezone: 'Asia/Taipei',
    last_updated: formatTaipeiISO(),
    media_storage_mode: config.r2?.enabled ? 'r2' : 'local',
    fb_auth_mode: config.crawler?.fbAuth?.mode || 'gated_only',
    gemini_models: {
      primary: config.gemini.primaryModel,
      fallback: config.gemini.fallbackModel,
    },
    counts: {
      total_ads: ads.length,
      active_ads: activeAds.length,
      ended_ads: endedAds.length,
      active_variants: totalVariants,
      unique_projects: uniqueProjects,
      pending_queue: pendingCount,
      rejected_ads_forever: rejectedAdsCount,
      pages: pageCounts,
    },
    pending_pages: pendingPages,
    last_run: lastRunSummary || stateStore.loadMeta().last_run || null,
  };
}

export async function runPipeline(config, options = {}) {
  const {
    skipDiscovery = false,
    discoverOnly = false,
    auditOnly = false,
    fullSweep = false,
    drainAll = false,
    allPages = false,
    concurrency = null,
    sweepTrack = 'all',
    maxQueries = null,
    moiCsvPath = null,
    onlyPageIds = null,
    maxInlineHeals = 20,
    mediaStore: mediaStoreOverride = null,
    auditor: auditorOverride = null,
    logger = console,
  } = options;

  const normalizedOnlyPageIds = Array.isArray(onlyPageIds)
    ? onlyPageIds.map((id) => String(id).trim()).filter(Boolean)
    : null;
  const targetPageIds =
    normalizedOnlyPageIds && normalizedOnlyPageIds.length > 0 ? normalizedOnlyPageIds : null;

  const stateStore = new StateStore(config.paths);
  const mediaStore = mediaStoreOverride || new MediaStore(config);
  const startedAt = formatTaipeiISO();

  // Auto-upgrade known nationwide corporate developer/portal pages (e.g. 遠雄房地產, 樂居) to multi_city_developer
  reclassifyKnownMultiCityPages(stateStore, logger);
  // Auto-unblock any legacy 0800/0809 toll-free false phone rejections in data/rejected-ads.json
  unblockFalseTollFreeRejections(stateStore, logger);
  // Auto-purge non-real-estate & legacy Track B fuzzy-split noise from data/pending.json (0 Gemini calls)
  purgeIrrelevantPendingItems(stateStore, logger);

  const fbAuthCfg = config.crawler?.fbAuth || {
    mode: 'gated_only',
    storageStatePath: null,
    authDelayMs: 3000,
    probeZeroAdPages: true,
  };
  const authStateInfo =
    fbAuthCfg.mode === 'off'
      ? { exists: false, valid: false, expired: false, reason: 'disabled' }
      : inspectStorageStateFile(fbAuthCfg.storageStatePath);
  const authAvailable = fbAuthCfg.mode !== 'off' && authStateInfo.valid;

  const summary = {
    started_at: startedAt,
    finished_at: null,
    pages_crawled: 0,
    pages_skipped_dormant: 0,
    pages_reached_end: 0,
    discovery_queries_run: 0,
    candidates_found: 0,
    prefilter_rejected: 0,
    queued_for_gemini: 0,
    ads_marked_ended: 0,
    media_healed_inline: 0,
    fb_auth: {
      mode: fbAuthCfg.mode,
      session_valid: authStateInfo.valid,
      auth_pages_crawled: 0,
      auto_detected_gated_pages: 0,
      auth_expired: false,
    },
    gemini_audit: {
      attempted: 0,
      approved: 0,
      rejected: 0,
      prefilterCleaned: 0,
      spamPageSkipped: 0,
      deferredQuota: 0,
      errors: 0,
      quotaHit: false,
    },
  };

  let auditor = auditorOverride;
  if (!auditor && (config.gemini.apiKey || config.gemini.apiKeys?.length) && !discoverOnly) {
    const { GeminiAuditor } = await import('../ai/gemini-auditor.js');
    auditor = new GeminiAuditor({
      apiKey: config.gemini.apiKey,
      apiKeys: config.gemini.apiKeys,
      primaryModel: config.gemini.primaryModel,
      fallbackModel: config.gemini.fallbackModel,
      logger,
    });
  }

  const enqueueCandidates = (ads, { pageCategory = null, discoveryTrack = null, discoveryHint = null } = {}) => {
    const pendingState = stateStore.loadPending();
    const rejectedState = stateStore.loadRejectedAds();
    const publishedIds = new Set(stateStore.loadPublishedAds().map((a) => String(a.ad_archive_id)));
    const pagesState = stateStore.loadPages();

    for (const ad of ads) {
      const id = String(ad.ad_archive_id || '');
      if (!id) continue;
      summary.candidates_found += 1;

      // Skip already published, permanently rejected, or already queued
      if (publishedIds.has(id) || rejectedState.rejected[id] || pendingState.items[id]) {
        continue;
      }

      const knownPage = ad.page_id ? pagesState.pages[String(ad.page_id)] : null;
      const effectiveCategory =
        pageCategory ||
        knownPage?.category ||
        (isMultiCityDeveloperPage(ad.page_name) ? 'multi_city_developer' : null);

      // Drop unknown Track B fuzzy-split spam before queuing
      if (!knownPage && isTrackBFuzzyNoise(ad, discoveryTrack, discoveryHint)) {
        summary.prefilter_rejected += 1;
        continue;
      }

      const check = prefilterAd(ad, { pageCategory: effectiveCategory, discoveryTrack });
      if (!check.pass) {
        summary.prefilter_rejected += 1;
        if (check.reason !== 'non_real_estate_irrelevant') {
          stateStore.markAdPermanentlyRejected(id, {
            reason: check.reason,
            details: check.details,
            pageId: ad.page_id,
            pageName: ad.page_name,
            source: 'prefilter',
          });
        }
        continue;
      }

      pendingState.items[id] = {
        ...ad,
        queued_at: formatTaipeiISO(),
        retry_count: 0,
        last_error: null,
        discovery_track: discoveryTrack,
        discovery_hint: discoveryHint,
      };
      summary.queued_for_gemini += 1;
    }

    stateStore.savePending(pendingState);
  };

  // Phase 0: Priority drain existing pending.json backlog first (reserve 35% budget for same-run new ads).
  // Skipped when --page=<id> is specified, or when --audit-only --drain-all will invoke drainPendingQueueUntilEmpty directly.
  const initialPendingCount = Object.keys(stateStore.loadPending().items || {}).length;
  if (
    initialPendingCount > 0 &&
    auditor &&
    !discoverOnly &&
    !targetPageIds &&
    !(auditOnly && drainAll)
  ) {
    const phase0Max = auditOnly
      ? config.gemini.maxPerRun
      : Math.max(1, Math.floor(config.gemini.maxPerRun * 0.65));
    logger.log(
      `[Phase 0] Draining up to ${Math.min(phase0Max, initialPendingCount)}/${initialPendingCount} pending items from data/pending.json first...`,
    );
    const drainStats = await processPendingQueue({
      stateStore,
      mediaStore,
      auditor,
      maxPerRun: phase0Max,
      delayMs: config.gemini.delayMs,
      logger,
    });
    summary.gemini_audit.attempted += drainStats.attempted || 0;
    summary.gemini_audit.approved += drainStats.approved || 0;
    summary.gemini_audit.rejected += drainStats.rejected || 0;
    summary.gemini_audit.prefilterCleaned += drainStats.prefilterCleaned || 0;
    summary.gemini_audit.spamPageSkipped += drainStats.spamPageSkipped || 0;
    summary.gemini_audit.deferredQuota += drainStats.deferredQuota || 0;
    summary.gemini_audit.errors += drainStats.errors || 0;
    summary.gemini_audit.quotaHit = Boolean(drainStats.quotaHit);
  }

  const effectiveSkipDiscovery = skipDiscovery || Boolean(targetPageIds);

  // Phase 1 & 2: Playwright Crawling (Layer 1 known pages + Layer 2 Discovery Tracks A/B/C)
  if (!auditOnly) {
    const { crawlAdLibraryTarget, launchCrawlerBrowser } = await import(
      '../crawler/meta-ad-library.js'
    );
    const RECYCLE_BROWSER_EVERY = 15;
    let authSession = null;
    let authTargetsSinceRecycle = 0;
    let authConsecutiveRateLimits = 0;
    let authTargetsRun = 0;
    let authSessionExpired = false;

    const createAnonWorker = () => {
      const state = {
        session: null,
        targetsSinceRecycle: 0,
        consecutiveRateLimits: 0,
      };

      const restartAnonBrowser = async (reason = null) => {
        if (state.session?.browser) {
          if (reason) logger.log(`  [Browser] Recycling Chromium (${reason})...`);
          await state.session.browser.close().catch(() => {});
        }
        state.session = await launchCrawlerBrowser({
          headless: config.crawler.headless,
          blockHeavyAssets: config.crawler.blockHeavyAssets,
        });
        state.targetsSinceRecycle = 0;
      };

      const crawl = async (targetOpts, { onRateLimit = null } = {}) => {
        if (
          !state.session ||
          state.targetsSinceRecycle >= RECYCLE_BROWSER_EVERY ||
          !state.session.browser.isConnected()
        ) {
          await restartAnonBrowser(
            !state.session
              ? null
              : !state.session.browser.isConnected()
                ? 'disconnected'
                : `every ${RECYCLE_BROWSER_EVERY} targets`,
          );
        }
        state.targetsSinceRecycle += 1;

        let res = await crawlAdLibraryTarget(state.session.context, {
          ...targetOpts,
          expectAuth: false,
        });
        const browserDied =
          res.endReason === 'browser_closed' ||
          !state.session.browser.isConnected() ||
          /Target page, context or browser has been closed/i.test(res.error || '');

        if (browserDied) {
          await restartAnonBrowser('recovered after unexpected close');
          state.targetsSinceRecycle += 1;
          res = await crawlAdLibraryTarget(state.session.context, {
            ...targetOpts,
            expectAuth: false,
          });
        }

        let sawRateLimit = res.endReason === 'rate_limited';
        if (sawRateLimit) {
          onRateLimit?.();
          state.consecutiveRateLimits += 1;
          const baseCooldownMs = Number(config.crawler.rateLimitCooldownMs ?? 15_000);
          const backoffMs = Math.min(60_000, Math.max(0, baseCooldownMs) * state.consecutiveRateLimits);
          logger.log(
            `  [RateLimit] Hit Meta rate limit (code=${res.rateLimitCode || 'unknown'}); cooling down ${backoffMs}ms and recycling Chromium...`,
          );
          if (backoffMs > 0) {
            await sleep(backoffMs);
          }
          await restartAnonBrowser('rate limit cooldown & cookie reset');
          state.targetsSinceRecycle += 1;
          res = await crawlAdLibraryTarget(state.session.context, {
            ...targetOpts,
            expectAuth: false,
          });
          if (res.endReason === 'rate_limited') {
            sawRateLimit = true;
          } else {
            state.consecutiveRateLimits = 0;
          }
        } else {
          state.consecutiveRateLimits = 0;
        }

        return { res, sawRateLimit };
      };

      const close = async () => {
        if (state.session?.browser) {
          await state.session.browser.close().catch(() => {});
          state.session = null;
        }
      };

      return { crawl, close };
    };

    const primaryAnonWorker = createAnonWorker();
    const anonWorkers = [primaryAnonWorker];

    const restartAuthBrowser = async (reason = null) => {
      if (authSession?.browser) {
        if (reason) logger.log(`  [Browser] Recycling authenticated Chromium (${reason})...`);
        await authSession.browser.close().catch(() => {});
      }
      authSession = await launchCrawlerBrowser({
        headless: config.crawler.headless,
        blockHeavyAssets: config.crawler.blockHeavyAssets,
        storageStatePath: fbAuthCfg.storageStatePath,
      });
      authTargetsSinceRecycle = 0;
    };

    const crawlAuth = async (targetOpts) => {
      if (!authAvailable || authSessionExpired) {
        return {
          ads: [],
          reachedEnd: false,
          endReason: 'auth_expired',
          authExpired: true,
          scrollCount: 0,
          graphqlResponses: 0,
          expectedTotalCount: null,
          rateLimitCode: null,
          error: 'Facebook authenticated session unavailable or expired',
          url: '',
        };
      }

      if (authTargetsRun > 0 && fbAuthCfg.authDelayMs > 0) {
        await sleep(fbAuthCfg.authDelayMs);
      }

      if (
        !authSession ||
        authTargetsSinceRecycle >= RECYCLE_BROWSER_EVERY ||
        !authSession.browser.isConnected()
      ) {
        await restartAuthBrowser(
          !authSession
            ? null
            : !authSession.browser.isConnected()
              ? 'disconnected'
              : `every ${RECYCLE_BROWSER_EVERY} auth targets`,
        );
      }

      if (!authSession.authenticated) {
        authSessionExpired = true;
        summary.fb_auth.auth_expired = true;
        logger.warn?.(
          '  [Auth] 本機 Facebook 登入憑證無效或已過期，已停用登入抓取；請重新執行 npm run fb-login',
        );
        return {
          ads: [],
          reachedEnd: false,
          endReason: 'auth_expired',
          authExpired: true,
          scrollCount: 0,
          graphqlResponses: 0,
          expectedTotalCount: null,
          rateLimitCode: null,
          error: 'Facebook authenticated session invalid or expired',
          url: '',
        };
      }

      authTargetsSinceRecycle += 1;
      authTargetsRun += 1;

      let res = await crawlAdLibraryTarget(authSession.context, {
        ...targetOpts,
        expectAuth: true,
      });
      const browserDied =
        res.endReason === 'browser_closed' ||
        !authSession.browser.isConnected() ||
        /Target page, context or browser has been closed/i.test(res.error || '');

      if (browserDied) {
        await restartAuthBrowser('recovered after unexpected close');
        authTargetsSinceRecycle += 1;
        res = await crawlAdLibraryTarget(authSession.context, {
          ...targetOpts,
          expectAuth: true,
        });
      }

      if (!res.authExpired && res.endReason === 'rate_limited') {
        authConsecutiveRateLimits += 1;
        const baseCooldownMs = Number(config.crawler.rateLimitCooldownMs ?? 15_000);
        const backoffMs = Math.min(60_000, Math.max(0, baseCooldownMs) * authConsecutiveRateLimits);
        logger.log(
          `  [RateLimit-Auth] Hit Meta rate limit (code=${res.rateLimitCode || 'unknown'}); cooling down ${backoffMs}ms and recycling authenticated Chromium...`,
        );
        if (backoffMs > 0) {
          await sleep(backoffMs);
        }
        await restartAuthBrowser('auth rate limit cooldown');
        if (authSession.authenticated) {
          authTargetsSinceRecycle += 1;
          res = await crawlAdLibraryTarget(authSession.context, {
            ...targetOpts,
            expectAuth: true,
          });
        }
        if (res.endReason !== 'rate_limited') {
          authConsecutiveRateLimits = 0;
        }
      } else if (!res.authExpired) {
        authConsecutiveRateLimits = 0;
      }

      if (res.authExpired) {
        authSessionExpired = true;
        summary.fb_auth.auth_expired = true;
        logger.warn?.(
          '  [Auth] Facebook 登入憑證已過期或觸發驗證，已暫停使用登入 Session，請重新執行 npm run fb-login',
        );
      }

      return res;
    };

    // Serialize all authenticated Facebook crawls so authDelayMs is strictly respected even under concurrency
    let authLockChain = Promise.resolve();
    const crawlAuthSerialized = (targetOpts) => {
      const next = authLockChain.then(() => crawlAuth(targetOpts));
      authLockChain = next.catch(() => {});
      return next;
    };

    try {
      // Layer 1: Known pages crawl (skip during discoverOnly or fullSweep focused discovery)
      if (!discoverOnly && !fullSweep) {
        const pagesState = stateStore.loadPages();
        let activePages = Object.values(pagesState.pages || {}).filter(
          (p) => p.category !== 'rejected',
        );

        if (targetPageIds) {
          const targetSet = new Set(targetPageIds);
          const activeSet = new Set(activePages.map((p) => String(p.page_id)));
          for (const reqId of targetPageIds) {
            if (!activeSet.has(reqId)) {
              const rawRec = pagesState.pages?.[reqId];
              if (rawRec?.category === 'rejected') {
                logger.warn?.(
                  `  [Layer 1] 指定粉專 ${reqId} (${rawRec.page_name || ''}) 在 data/pages.json 中標記為 rejected，已略過。`,
                );
              } else {
                logger.warn?.(
                  `  [Layer 1] 指定粉專 ${reqId} 尚未加入 data/pages.json（請先執行 npm run add-page -- ${reqId} ...）。`,
                );
              }
            }
          }
          activePages = activePages.filter((p) => targetSet.has(String(p.page_id)));
        }

        const sortedPages = sortLayer1Pages(activePages);
        const nowForTiering = new Date();
        const dormantIntervalHours = config.crawler?.dormantIntervalHours ?? 24;
        const pagesToCrawl = [];
        let skippedDormantCount = 0;

        for (const pageRec of sortedPages) {
          if (
            isDormantPageEligibleForSkip(pageRec, {
              now: nowForTiering,
              dormantIntervalHours,
              allPages,
              targetPageIds,
            })
          ) {
            skippedDormantCount += 1;
          } else {
            pagesToCrawl.push(pageRec);
          }
        }
        summary.pages_skipped_dormant = skippedDormantCount;

        const rawConcurrency = concurrency ?? config.crawler?.concurrency ?? 2;
        const parsedConcurrency = Number.parseInt(String(rawConcurrency), 10);
        const clampedConcurrency = Number.isFinite(parsedConcurrency)
          ? Math.min(3, Math.max(1, parsedConcurrency))
          : 2;
        const layer1Concurrency =
          fbAuthCfg.mode === 'all' && authAvailable && !authSessionExpired
            ? 1
            : Math.min(clampedConcurrency, Math.max(1, pagesToCrawl.length));

        while (anonWorkers.length < layer1Concurrency) {
          anonWorkers.push(createAnonWorker());
        }

        logger.log(
          `[Layer 1] Crawling ${pagesToCrawl.length} tracked pages` +
            `${skippedDormantCount > 0 ? ` (skipped ${skippedDormantCount} dormant pages within ${dormantIntervalHours}h)` : ''}` +
            ` [concurrency=${layer1Concurrency}]...`,
        );

        let publishedAds = stateStore.loadPublishedAds();

        const crawlSingleLayer1Page = async (pageRec, { workerId, onRateLimit }) => {
          const worker = anonWorkers[workerId] || primaryAnonWorker;
          const updatedPageRec = { ...pageRec };
          const pageCountry =
            pageRec.category === 'taichung_project' ? config.crawler.pageCountry || 'ALL' : 'TW';
          let result;
          let usedAnon = false;
          let rateLimited = false;

          if (fbAuthCfg.mode === 'all' && authAvailable && !authSessionExpired) {
            result = await crawlAuthSerialized({
              pageId: pageRec.page_id,
              activeStatus: 'active',
              country: pageCountry,
              maxScrolls: config.crawler.maxScrolls,
              scrollWaitMs: config.crawler.scrollWaitMs,
            });
            summary.fb_auth.auth_pages_crawled += 1;
            if (result.authExpired) {
              if (pageRec.requires_auth !== true) {
                const anonOut = await worker.crawl(
                  {
                    pageId: pageRec.page_id,
                    activeStatus: 'active',
                    country: pageCountry,
                    maxScrolls: config.crawler.maxScrolls,
                    scrollWaitMs: config.crawler.scrollWaitMs,
                  },
                  { onRateLimit },
                );
                result = anonOut.res;
                usedAnon = true;
                rateLimited = anonOut.sawRateLimit;
              }
            } else if (!result.error && pageRec.requires_auth === true) {
              updatedPageRec.last_auth_crawled_at = formatTaipeiISO();
            }
          } else if (pageRec.requires_auth === true) {
            if (fbAuthCfg.mode !== 'off' && authAvailable && !authSessionExpired) {
              result = await crawlAuthSerialized({
                pageId: pageRec.page_id,
                activeStatus: 'active',
                country: pageCountry,
                maxScrolls: config.crawler.maxScrolls,
                scrollWaitMs: config.crawler.scrollWaitMs,
              });
              summary.fb_auth.auth_pages_crawled += 1;
              if (!result.authExpired && !result.error) {
                updatedPageRec.last_auth_crawled_at = formatTaipeiISO();
              }
            } else {
              const reasonCode = authSessionExpired ? 'auth_expired' : 'auth_required';
              result = {
                ads: [],
                reachedEnd: false,
                endReason: reasonCode,
                authExpired: authSessionExpired,
                scrollCount: 0,
                graphqlResponses: 0,
                error: 'requires_auth_no_session',
                url: '',
              };
              logger.warn?.(
                `  [Auth-Skip] ${pageRec.page_id} (${pageRec.page_name || 'unnamed'}) 為受限粉專但目前無有效登入憑證，已安全跳過並保留既有廣告。請先執行 npm run fb-login`,
              );
            }
          } else {
            const anonOut = await worker.crawl(
              {
                pageId: pageRec.page_id,
                activeStatus: 'active',
                country: pageCountry,
                maxScrolls: config.crawler.maxScrolls,
                scrollWaitMs: config.crawler.scrollWaitMs,
              },
              { onRateLimit },
            );
            result = anonOut.res;
            usedAnon = true;
            rateLimited = anonOut.sawRateLimit;

            if (
              result.ads.length === 0 &&
              !result.error &&
              pageCountry !== 'TW'
            ) {
              logger.log(
                `  [Country-Fallback] ${pageRec.page_id} (${pageRec.page_name || 'unnamed'}) country=${pageCountry} 抓到 0 筆，改以 country=TW 重試...`,
              );
              const twOut = await worker.crawl(
                {
                  pageId: pageRec.page_id,
                  activeStatus: 'active',
                  country: 'TW',
                  maxScrolls: config.crawler.maxScrolls,
                  scrollWaitMs: config.crawler.scrollWaitMs,
                },
                { onRateLimit },
              );
              rateLimited = rateLimited || twOut.sawRateLimit;
              if (twOut.res.ads.length > 0) {
                logger.log(
                  `  [Country-Fallback] ${pageRec.page_id} 以 country=TW 成功救回 ${twOut.res.ads.length} 筆廣告`,
                );
                result = twOut.res;
              } else if (twOut.res.error || !twOut.res.reachedEnd) {
                result = twOut.res;
              }
            }

            if (
              fbAuthCfg.mode === 'gated_only' &&
              fbAuthCfg.probeZeroAdPages &&
              authAvailable &&
              !authSessionExpired &&
              result.ads.length === 0 &&
              !result.error &&
              shouldProbeWithAuth(pageRec)
            ) {
              logger.log(
                `  [Auth-Probe] ${pageRec.page_id} (${pageRec.page_name || 'unnamed'}) 未登入抓到 0 筆，以登入狀態試探是否為受限粉專...`,
              );
              let probeRes = await crawlAuthSerialized({
                pageId: pageRec.page_id,
                activeStatus: 'active',
                country: pageCountry,
                maxScrolls: config.crawler.maxScrolls,
                scrollWaitMs: config.crawler.scrollWaitMs,
              });
              summary.fb_auth.auth_pages_crawled += 1;

              if (
                !probeRes.authExpired &&
                probeRes.ads.length === 0 &&
                !probeRes.error &&
                pageCountry !== 'TW'
              ) {
                const twProbeRes = await crawlAuthSerialized({
                  pageId: pageRec.page_id,
                  activeStatus: 'active',
                  country: 'TW',
                  maxScrolls: config.crawler.maxScrolls,
                  scrollWaitMs: config.crawler.scrollWaitMs,
                });
                summary.fb_auth.auth_pages_crawled += 1;
                if (twProbeRes.authExpired || twProbeRes.ads.length > 0 || twProbeRes.error || !twProbeRes.reachedEnd) {
                  probeRes = twProbeRes;
                }
              }

              if (probeRes.authExpired) {
                if ((Number(pageRec.last_active_ad_count) || 0) > 0) {
                  result.reachedEnd = false;
                  result.endReason = 'auth_expired';
                  result.error = 'auth_expired';
                }
              } else if (probeRes.ads.length > 0) {
                updatedPageRec.requires_auth = true;
                updatedPageRec.last_auth_crawled_at = formatTaipeiISO();
                summary.fb_auth.auto_detected_gated_pages += 1;
                logger.log(
                  `  [Auth-AutoDetect] 已自動偵測受限粉專 ${pageRec.page_id} (${pageRec.page_name || 'unnamed'}) 並標記 requires_auth=true（抓回 ${probeRes.ads.length} 筆）`,
                );
                result = probeRes;
              } else if (!probeRes.error && probeRes.reachedEnd) {
                updatedPageRec.last_auth_probe_at = formatTaipeiISO();
                result = probeRes;
              } else if (probeRes.error || !probeRes.reachedEnd) {
                result = probeRes;
              }
            }
          }

          return { updatedPageRec, result, usedAnon, rateLimited };
        };

        const inlineHealLimit = Number.isFinite(Number(maxInlineHeals))
          ? Math.max(0, Math.floor(Number(maxInlineHeals)))
          : 20;
        const inlineHealQueue = [];
        const queuedInlineHealIds = new Set();

        // Strictly synchronous per-page commit on the main JS event loop (zero await -> zero race conditions)
        const onLayer1PageDone = (pageRec, { updatedPageRec, result }) => {
          summary.pages_crawled += 1;
          if (result.reachedEnd) {
            summary.pages_reached_end += 1;
          }

          logger.log(
            `  [Page ${summary.pages_crawled}/${pagesToCrawl.length} | ${pageRec.page_id} | ${pageRec.page_name || pageRec.project_name || 'unnamed'}] ` +
              `ads=${result.ads.length} reachedEnd=${result.reachedEnd} (${result.endReason})`,
          );

          // Update lifecycle ONLY marking ended when reachedEnd === true
          const reconciled = reconcilePageAdLifecycle(publishedAds, {
            pageId: pageRec.page_id,
            activeAds: result.ads,
            reachedEnd: result.reachedEnd,
            error: result.error,
          });
          publishedAds = reconciled.updatedAds;
          summary.ads_marked_ended += reconciled.markedEndedIds.length;

          // Collect opportunistic Layer 1 inline media self-heal candidates from fresh live URLs
          if (inlineHealQueue.length < inlineHealLimit && (result.ads || []).length > 0) {
            const targetPageId = String(pageRec.page_id);
            const freshById = new Map(
              result.ads.map((fa) => [String(fa.ad_archive_id), fa]),
            );
            for (const storedAd of publishedAds) {
              if (inlineHealQueue.length >= inlineHealLimit) break;
              if (!storedAd || String(storedAd.page_id || '') !== targetPageId) continue;
              const adId = String(storedAd.ad_archive_id);
              if (queuedInlineHealIds.has(adId)) continue;
              const fresh = freshById.get(adId);
              if (!fresh) continue;
              const flags = getAdMissingMediaFlags(storedAd);
              if (!flags.missingImages && !flags.missingVideo && !flags.missingPoster) continue;
              const freshCanHelp =
                (flags.missingImages && (fresh.source_image_urls?.length || 0) > 0) ||
                (flags.missingVideo && (fresh.source_video_urls?.length || 0) > 0) ||
                (flags.missingPoster && (fresh.source_video_poster_urls?.length || 0) > 0);
              if (!freshCanHelp) continue;
              queuedInlineHealIds.add(adId);
              inlineHealQueue.push({ adId, fresh });
            }
          }

          // Keep data/pending.json item statuses synchronized when reachedEnd === true
          reconcilePagePendingStatus(stateStore, {
            pageId: pageRec.page_id,
            activeAds: result.ads,
            reachedEnd: result.reachedEnd,
            error: result.error,
          });

          // Update page crawl telemetry (preserve prior ad count when auth session is missing/expired)
          const authSkippedOrExpired =
            result.error === 'requires_auth_no_session' || result.authExpired === true;
          pagesState.pages[pageRec.page_id] = {
            ...updatedPageRec,
            page_name: updatedPageRec.page_name || result.ads[0]?.page_name || '',
            last_crawled_at: authSkippedOrExpired
              ? updatedPageRec.last_crawled_at || null
              : formatTaipeiISO(),
            last_reached_end: result.reachedEnd,
            last_active_ad_count: authSkippedOrExpired
              ? updatedPageRec.last_active_ad_count ?? null
              : result.ads.length,
          };

          // Queue unseen ads from this page for mandatory Gemini audit
          enqueueCandidates(result.ads, {
            pageCategory: pageRec.category,
            discoveryTrack: 'layer1_known_page',
          });

          // Persist incrementally every 10 completed pages
          if (summary.pages_crawled % 10 === 0) {
            stateStore.savePages(pagesState);
            if (publishedAds.length > 0) {
              stateStore.savePublishedAds(publishedAds);
            }
          }
        };

        await runLayer1PagePool({
          pages: pagesToCrawl,
          concurrency: layer1Concurrency,
          crawlPage: crawlSingleLayer1Page,
          onPageDone: onLayer1PageDone,
          onCleanupWorker: async (workerId) => {
            if (workerId > 0) {
              await anonWorkers[workerId]?.close();
            }
          },
          logger,
        });

        // Opportunistic bounded inline self-healing after pool finishes (race-free on publishedAds)
        if (inlineHealQueue.length > 0) {
          const storedById = new Map(
            publishedAds.map((a) => [String(a.ad_archive_id), a]),
          );
          for (const item of inlineHealQueue) {
            const stored = storedById.get(item.adId);
            if (!stored || !isAdMissingMedia(stored)) continue;
            try {
              const healRes = await healSingleAdMedia(stored, item.fresh, mediaStore);
              if (healRes.healed) {
                summary.media_healed_inline += 1;
              }
            } catch (err) {
              logger.warn?.(
                `  [Layer 1 Self-Heal] Failed healing ${item.adId}: ${err.message}`,
              );
            }
          }
          if (summary.media_healed_inline > 0) {
            logger.log?.(
              `  [Layer 1 Self-Heal] Opportunistically healed media for ${summary.media_healed_inline}/${inlineHealQueue.length} ad(s).`,
            );
          }
        }

        stateStore.savePages(pagesState);
        if (publishedAds.length > 0) {
          stateStore.savePublishedAds(publishedAds);
        }
      }

      // Layer 2: Systematic Discovery Tracks A + B + C
      if (!effectiveSkipDiscovery) {
        const discoveryState = stateStore.loadDiscoveryState();
        const pagesState = stateStore.loadPages();

        const moiProjects = loadMoiTaichungProjects(config.paths.seedsDir, {
          importCsvPath: moiCsvPath,
        });
        const roster = loadDeveloperRoster(config.paths.seedsDir);
        const trackCPoolSize = buildFullTrackCPool().length;

        const includeA = !fullSweep || sweepTrack === 'all' || sweepTrack === 'a';
        const includeB = !fullSweep || sweepTrack === 'all' || sweepTrack === 'b';
        const includeC = !fullSweep || sweepTrack === 'all' || sweepTrack === 'c';

        const trackA = includeA
          ? buildTrackAQueries(moiProjects, pagesState, {
              cursor: discoveryState.track_a_cursor,
              batchSize: fullSweep ? moiProjects.length : config.discovery.trackABatch,
            })
          : { queries: [], nextCursor: discoveryState.track_a_cursor };

        const trackB = includeB
          ? buildTrackBQueries(roster, {
              cursor: discoveryState.track_b_cursor,
              batchSize: fullSweep ? roster.length : config.discovery.trackBBatch,
            })
          : { queries: [], nextCursor: discoveryState.track_b_cursor };

        const trackC = includeC
          ? buildTrackCQueries({
              cursor: discoveryState.track_c_cursor,
              batchSize: fullSweep ? trackCPoolSize : config.discovery.trackCBatch,
            })
          : { queries: [], nextCursor: discoveryState.track_c_cursor };

        // On normal scheduled runs, prepend the expanded 16 high-hit real-time radar queries (scroll = 14)
        // excluding any keyword already scheduled in this run's deep Track C rotation batch.
        const radarQueries = !fullSweep
          ? buildRadarQueries({ excludeQueries: trackC.queries.map((q) => q.query) })
          : [];

        let allQueries = [
          ...radarQueries,
          ...trackA.queries,
          ...trackB.queries,
          ...trackC.queries,
        ];
        if (maxQueries && maxQueries > 0 && allQueries.length > maxQueries) {
          allQueries = allQueries.slice(0, maxQueries);
        }

        logger.log(
          `[Layer 2 Discovery${fullSweep ? ' FULL-SWEEP' : ''}] Running ${allQueries.length} queries ` +
            `(${radarQueries.length > 0 ? `Radar: ${radarQueries.length}, ` : ''}Track A: ${trackA.queries.length}, Track B: ${trackB.queries.length}, Track C: ${trackC.queries.length})`,
        );

        let curA = discoveryState.track_a_cursor;
        let curB = discoveryState.track_b_cursor;
        let curC = discoveryState.track_c_cursor;
        const unboundACount = Math.max(1, trackA.totalUnbound || 1);
        let discoveryAuthProbesUsed = 0;
        const MAX_DISCOVERY_AUTH_PROBES = 15;

        for (let qIdx = 0; qIdx < allQueries.length; qIdx += 1) {
          const qItem = allQueries[qIdx];
          summary.discovery_queries_run += 1;
          const isHighYieldQuery =
            qItem.subtype === 'phone_prefix' || qItem.subtype === 'zone_reception';
          const queryMaxScrolls =
            typeof qItem.maxScrolls === 'number'
              ? qItem.maxScrolls
              : fullSweep
                ? isHighYieldQuery
                  ? 30
                  : 15
                : Math.min(25, config.crawler.maxScrolls);

          let res;
          if (fbAuthCfg.mode === 'all' && authAvailable && !authSessionExpired) {
            res = await crawlAuthSerialized({
              query: qItem.query,
              activeStatus: 'active',
              maxScrolls: queryMaxScrolls,
              scrollWaitMs: config.crawler.scrollWaitMs,
            });
            if (res.authExpired) {
              res = (
                await primaryAnonWorker.crawl({
                  query: qItem.query,
                  activeStatus: 'active',
                  maxScrolls: queryMaxScrolls,
                  scrollWaitMs: config.crawler.scrollWaitMs,
                })
              ).res;
            }
          } else {
            res = (
              await primaryAnonWorker.crawl({
                query: qItem.query,
                activeStatus: 'active',
                maxScrolls: queryMaxScrolls,
                scrollWaitMs: config.crawler.scrollWaitMs,
              })
            ).res;

            if (
              config.discovery?.authProbeMoi &&
              fbAuthCfg.mode === 'gated_only' &&
              authAvailable &&
              !authSessionExpired &&
              discoveryAuthProbesUsed < MAX_DISCOVERY_AUTH_PROBES &&
              res.ads.length === 0 &&
              !res.error &&
              (qItem.track === 'track_a_moi' ||
                (qItem.track === 'track_b_developers' &&
                  qItem.hint?.suggestedCategory === 'multi_city_developer'))
            ) {
              discoveryAuthProbesUsed += 1;
              const authProbeRes = await crawlAuthSerialized({
                query: qItem.query,
                activeStatus: 'active',
                maxScrolls: queryMaxScrolls,
                scrollWaitMs: config.crawler.scrollWaitMs,
              });
              summary.fb_auth.auth_pages_crawled += 1;
              if (!authProbeRes.authExpired && !authProbeRes.error && authProbeRes.ads.length > 0) {
                res = authProbeRes;
              }
            }
          }

          logger.log(
            `  [${qIdx + 1}/${allQueries.length} ${qItem.track}] "${qItem.query}" -> ${res.ads.length} raw ads`,
          );
          enqueueCandidates(res.ads, {
            discoveryTrack: qItem.track,
            discoveryHint: qItem.hint,
          });

          if (qItem.track === 'track_a_moi') curA = (curA + 1) % unboundACount;
          else if (qItem.track === 'track_b_developers') curB = (curB + 1) % Math.max(1, roster.length);
          else if (qItem.track === 'track_c_geo') curC = (curC + 1) % Math.max(1, trackCPoolSize);

          // Persist discovery cursors incrementally every 10 queries so sweep can resume anytime
          if ((qIdx + 1) % 10 === 0) {
            stateStore.saveDiscoveryState({
              ...discoveryState,
              track_a_cursor: curA,
              track_b_cursor: curB,
              track_c_cursor: curC,
              last_discovery_at: formatTaipeiISO(),
            });
          }
        }

        stateStore.saveDiscoveryState({
          ...discoveryState,
          track_a_cursor: curA,
          track_b_cursor: curB,
          track_c_cursor: curC,
          last_discovery_at: formatTaipeiISO(),
        });
      }
    } finally {
      for (const worker of anonWorkers) {
        await worker.close();
      }
      if (authSession?.browser) {
        await authSession.browser.close().catch(() => {});
      }
    }
  }

  // Phase 3: Mandatory Gemini Audit for remaining/new pending items
  const remainingBudget = Math.max(0, config.gemini.maxPerRun - summary.gemini_audit.attempted);
  const shouldRunPhase3 =
    !discoverOnly && (drainAll || (!summary.gemini_audit.quotaHit && remainingBudget > 0));
  if (shouldRunPhase3) {
    if (!auditor) {
      logger.warn(
        '[Layer 3] GEMINI_API_KEY not set — candidates safely preserved in data/pending.json and NOT written to web/data/ads.json.',
      );
    } else {
      const pendingEntries = Object.values(stateStore.loadPending().items || {});
      const pendingNow = targetPageIds
        ? pendingEntries.filter((it) => targetPageIds.includes(String(it?.page_id || '').trim())).length
        : pendingEntries.length;
      if (pendingNow > 0) {
        if (drainAll) {
          logger.log(
            `[Layer 3] Drain-all mode: auditing all ${pendingNow} pending ad(s) with Gemini ` +
              `(batchSize=${config.gemini.maxPerRun}, maxLoops=${config.gemini.drainMaxLoops})...`,
          );
          const stats = await drainPendingQueueUntilEmpty({
            stateStore,
            mediaStore,
            auditor,
            batchSize: config.gemini.maxPerRun,
            delayMs: config.gemini.delayMs,
            maxLoops: config.gemini.drainMaxLoops,
            quotaCooldownMs: config.gemini.quotaCooldownMs,
            onlyPageIds: targetPageIds,
            logger,
          });
          summary.gemini_audit.attempted += stats.attempted || 0;
          summary.gemini_audit.approved += stats.approved || 0;
          summary.gemini_audit.rejected += stats.rejected || 0;
          summary.gemini_audit.prefilterCleaned += stats.prefilterCleaned || 0;
          summary.gemini_audit.spamPageSkipped += stats.spamPageSkipped || 0;
          summary.gemini_audit.deferredQuota += stats.deferredQuota || 0;
          summary.gemini_audit.errors += stats.errors || 0;
          summary.gemini_audit.quotaHit = Boolean(stats.quotaHit);
          summary.gemini_audit.loops = (summary.gemini_audit.loops || 0) + (stats.loops || 0);
          summary.gemini_audit.remaining = stats.remaining;
        } else {
          logger.log(`[Layer 3] Auditing up to ${Math.min(remainingBudget, pendingNow)} pending ads with Gemini...`);
          const stats = await processPendingQueue({
            stateStore,
            mediaStore,
            auditor,
            maxPerRun: remainingBudget,
            delayMs: config.gemini.delayMs,
            onlyPageIds: targetPageIds,
            logger,
          });
          summary.gemini_audit.attempted += stats.attempted || 0;
          summary.gemini_audit.approved += stats.approved || 0;
          summary.gemini_audit.rejected += stats.rejected || 0;
          summary.gemini_audit.prefilterCleaned += stats.prefilterCleaned || 0;
          summary.gemini_audit.spamPageSkipped += stats.spamPageSkipped || 0;
          summary.gemini_audit.deferredQuota += stats.deferredQuota || 0;
          summary.gemini_audit.errors += stats.errors || 0;
          summary.gemini_audit.quotaHit = summary.gemini_audit.quotaHit || Boolean(stats.quotaHit);
        }
      }
    }
  }

  summary.finished_at = formatTaipeiISO();
  const meta = buildSystemMeta({ stateStore, config, lastRunSummary: summary });
  stateStore.saveMeta(meta);

  return { summary, meta };
}

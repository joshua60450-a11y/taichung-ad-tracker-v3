import { GeminiAuditor } from '../ai/gemini-auditor.js';
import { crawlAdLibraryTarget, launchCrawlerBrowser } from '../crawler/meta-ad-library.js';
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
  ALLOWED_SALES_AGENCIES_RE,
  PAGE_NAME_BROKER_RE,
  STRONG_HOUSING_SIGNAL_RE,
  isMultiCityDeveloperPage,
  prefilterAd,
} from '../filters/prefilter.js';
import { MediaStore } from '../storage/media-store.js';
import { formatTaipeiISO } from '../utils/time.js';
import { processPendingQueue } from './audit-queue.js';
import { reconcilePageAdLifecycle } from './lifecycle.js';
import { StateStore } from './state-store.js';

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
    if (pageRec.category !== 'taichung_project') continue;
    if (isMultiCityDeveloperPage(pageRec.page_name)) {
      pageRec.category = 'multi_city_developer';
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
  const pages = Object.values(stateStore.loadPages().pages || {});
  const pendingCount = Object.keys(stateStore.loadPending().items || {}).length;
  const rejectedAdsCount = Object.keys(stateStore.loadRejectedAds().rejected || {}).length;

  const activeAds = ads.filter((a) => a.status === 'active');
  const endedAds = ads.filter((a) => a.status === 'ended');

  const pageCounts = {
    taichung_project: pages.filter((p) => p.category === 'taichung_project').length,
    multi_city_developer: pages.filter((p) => p.category === 'multi_city_developer').length,
    manual_watchlist: pages.filter((p) => p.category === 'manual_watchlist').length,
    rejected: pages.filter((p) => p.category === 'rejected').length,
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
    last_run: lastRunSummary || stateStore.loadMeta().last_run || null,
  };
}

export async function runPipeline(config, options = {}) {
  const {
    skipDiscovery = false,
    discoverOnly = false,
    auditOnly = false,
    fullSweep = false,
    sweepTrack = 'all',
    maxQueries = null,
    moiCsvPath = null,
    logger = console,
  } = options;

  const stateStore = new StateStore(config.paths);
  const mediaStore = new MediaStore(config);
  const startedAt = formatTaipeiISO();

  // Auto-upgrade known nationwide corporate developer/portal pages (e.g. 遠雄房地產, 樂居) to multi_city_developer
  reclassifyKnownMultiCityPages(stateStore, logger);
  // Auto-unblock any legacy 0800/0809 toll-free false phone rejections in data/rejected-ads.json
  unblockFalseTollFreeRejections(stateStore, logger);
  // Auto-purge non-real-estate & legacy Track B fuzzy-split noise from data/pending.json (0 Gemini calls)
  purgeIrrelevantPendingItems(stateStore, logger);

  const summary = {
    started_at: startedAt,
    finished_at: null,
    pages_crawled: 0,
    pages_reached_end: 0,
    discovery_queries_run: 0,
    candidates_found: 0,
    prefilter_rejected: 0,
    queued_for_gemini: 0,
    ads_marked_ended: 0,
    gemini_audit: {
      attempted: 0,
      approved: 0,
      rejected: 0,
      prefilterCleaned: 0,
      deferredQuota: 0,
      errors: 0,
      quotaHit: false,
    },
  };

  const auditor = config.gemini.apiKey
    ? new GeminiAuditor({
        apiKey: config.gemini.apiKey,
        primaryModel: config.gemini.primaryModel,
        fallbackModel: config.gemini.fallbackModel,
      })
    : null;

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

      const check = prefilterAd(ad, { pageCategory: effectiveCategory });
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

  // Phase 0: Priority drain existing pending.json backlog first (reserve 35% budget for same-run new ads)
  const initialPendingCount = Object.keys(stateStore.loadPending().items || {}).length;
  if (initialPendingCount > 0 && auditor && !discoverOnly) {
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
    Object.assign(summary.gemini_audit, drainStats);
  }

  // Phase 1 & 2: Playwright Crawling (Layer 1 known pages + Layer 2 Discovery Tracks A/B/C)
  if (!auditOnly) {
    const RECYCLE_BROWSER_EVERY = 15;
    let session = await launchCrawlerBrowser({
      headless: config.crawler.headless,
      blockHeavyAssets: config.crawler.blockHeavyAssets,
    });
    let targetsSinceRecycle = 0;
    let consecutiveRateLimits = 0;

    const restartBrowser = async (reason) => {
      logger.log(`  [Browser] Recycling Chromium (${reason})...`);
      await session.browser.close().catch(() => {});
      session = await launchCrawlerBrowser({
        headless: config.crawler.headless,
        blockHeavyAssets: config.crawler.blockHeavyAssets,
      });
      targetsSinceRecycle = 0;
    };

    const crawlWithRecovery = async (targetOpts) => {
      if (targetsSinceRecycle >= RECYCLE_BROWSER_EVERY || !session.browser.isConnected()) {
        await restartBrowser(
          !session.browser.isConnected() ? 'disconnected' : `every ${RECYCLE_BROWSER_EVERY} targets`,
        );
      }
      targetsSinceRecycle += 1;

      let res = await crawlAdLibraryTarget(session.context, targetOpts);
      const browserDied =
        res.endReason === 'browser_closed' ||
        !session.browser.isConnected() ||
        /Target page, context or browser has been closed/i.test(res.error || '');

      if (browserDied) {
        await restartBrowser('recovered after unexpected close');
        targetsSinceRecycle += 1;
        res = await crawlAdLibraryTarget(session.context, targetOpts);
      }

      if (res.endReason === 'rate_limited') {
        consecutiveRateLimits += 1;
        const baseCooldownMs = Number(config.crawler.rateLimitCooldownMs ?? 15_000);
        const backoffMs = Math.min(60_000, Math.max(0, baseCooldownMs) * consecutiveRateLimits);
        logger.log(
          `  [RateLimit] Hit Meta rate limit (code=${res.rateLimitCode || 'unknown'}); cooling down ${backoffMs}ms and recycling Chromium...`,
        );
        if (backoffMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        }
        await restartBrowser('rate limit cooldown & cookie reset');
        targetsSinceRecycle += 1;
        res = await crawlAdLibraryTarget(session.context, targetOpts);
        if (res.endReason !== 'rate_limited') {
          consecutiveRateLimits = 0;
        }
      } else {
        consecutiveRateLimits = 0;
      }

      return res;
    };

    try {
      // Layer 1: Known pages crawl (skip during discoverOnly or fullSweep focused discovery)
      if (!discoverOnly && !fullSweep) {
        const pagesState = stateStore.loadPages();
        const activePages = Object.values(pagesState.pages || {}).filter(
          (p) => p.category !== 'rejected',
        );
        logger.log(`[Layer 1] Crawling ${activePages.length} tracked pages...`);

        let publishedAds = stateStore.loadPublishedAds();

        for (let idx = 0; idx < activePages.length; idx += 1) {
          const pageRec = activePages[idx];
          summary.pages_crawled += 1;
          const result = await crawlWithRecovery({
            pageId: pageRec.page_id,
            activeStatus: 'active',
            maxScrolls: config.crawler.maxScrolls,
            scrollWaitMs: config.crawler.scrollWaitMs,
          });

          if (result.reachedEnd) {
            summary.pages_reached_end += 1;
          }

          logger.log(
            `  [Page ${idx + 1}/${activePages.length} | ${pageRec.page_id} | ${pageRec.page_name || pageRec.project_name || 'unnamed'}] ` +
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

          // Keep data/pending.json item statuses synchronized when reachedEnd === true
          reconcilePagePendingStatus(stateStore, {
            pageId: pageRec.page_id,
            activeAds: result.ads,
            reachedEnd: result.reachedEnd,
            error: result.error,
          });

          // Update page crawl telemetry
          pagesState.pages[pageRec.page_id] = {
            ...pageRec,
            page_name: pageRec.page_name || result.ads[0]?.page_name || '',
            last_crawled_at: formatTaipeiISO(),
            last_reached_end: result.reachedEnd,
            last_active_ad_count: result.ads.length,
          };

          // Queue unseen ads from this page for mandatory Gemini audit
          enqueueCandidates(result.ads, {
            pageCategory: pageRec.category,
            discoveryTrack: 'layer1_known_page',
          });

          // Persist incrementally every 10 pages
          if ((idx + 1) % 10 === 0) {
            stateStore.savePages(pagesState);
            if (publishedAds.length > 0) {
              stateStore.savePublishedAds(publishedAds);
            }
          }
        }

        stateStore.savePages(pagesState);
        if (publishedAds.length > 0) {
          stateStore.savePublishedAds(publishedAds);
        }
      }

      // Layer 2: Systematic Discovery Tracks A + B + C
      if (!skipDiscovery) {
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

        // On normal scheduled runs, prepend the 6 high-hit real-time radar queries (shallow scroll = 8)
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
          const res = await crawlWithRecovery({
            query: qItem.query,
            activeStatus: 'active',
            maxScrolls: queryMaxScrolls,
            scrollWaitMs: config.crawler.scrollWaitMs,
          });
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
      await session.browser.close().catch(() => {});
    }
  }

  // Phase 3: Mandatory Gemini Audit for remaining/new pending items
  const remainingBudget = Math.max(0, config.gemini.maxPerRun - summary.gemini_audit.attempted);
  if (!discoverOnly && !summary.gemini_audit.quotaHit && remainingBudget > 0) {
    if (!auditor) {
      logger.warn(
        '[Layer 3] GEMINI_API_KEY not set — candidates safely preserved in data/pending.json and NOT written to web/data/ads.json.',
      );
    } else {
      const pendingNow = Object.keys(stateStore.loadPending().items || {}).length;
      if (pendingNow > 0) {
        logger.log(`[Layer 3] Auditing up to ${Math.min(remainingBudget, pendingNow)} pending ads with Gemini...`);
        const stats = await processPendingQueue({
          stateStore,
          mediaStore,
          auditor,
          maxPerRun: remainingBudget,
          delayMs: config.gemini.delayMs,
          logger,
        });
        summary.gemini_audit.attempted += stats.attempted;
        summary.gemini_audit.approved += stats.approved;
        summary.gemini_audit.rejected += stats.rejected;
        summary.gemini_audit.prefilterCleaned += stats.prefilterCleaned || 0;
        summary.gemini_audit.deferredQuota += stats.deferredQuota;
        summary.gemini_audit.errors += stats.errors;
        summary.gemini_audit.quotaHit = summary.gemini_audit.quotaHit || stats.quotaHit;
      }
    }
  }

  summary.finished_at = formatTaipeiISO();
  const meta = buildSystemMeta({ stateStore, config, lastRunSummary: summary });
  stateStore.saveMeta(meta);

  return { summary, meta };
}

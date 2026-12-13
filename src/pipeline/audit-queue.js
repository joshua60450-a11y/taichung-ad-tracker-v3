import { QuotaExhaustedError } from '../ai/gemini-auditor.js';
import {
  ALLOWED_SALES_AGENCIES_RE,
  STRONG_HOUSING_SIGNAL_RE,
  hasExplicitTaichungSignal,
  isMultiCityDeveloperPage,
  prefilterAd,
} from '../filters/prefilter.js';
import { stripMetaPlaceholders } from '../utils/text.js';
import { computeRunningDays, formatTaipeiDate, formatTaipeiISO } from '../utils/time.js';

/**
 * Layer 3 Pending Queue Drainer & Mandatory Gemini Gatekeeper Processor.
 *
 * Behavior:
 * 1. Drains `data/pending.json` in **Page-Level Round-Robin** order (`buildRoundRobinQueue`) so
 *    a single high-volume nationwide page (e.g. 遠雄房地產 with 140 ads) NEVER starves dozens of
 *    confirmed or newly discovered Taichung project pages!
 *    - Within each page group, items with `.cache/media/` (previously 429-deferred) and oldest
 *      `queued_at` always go first.
 *    - Page group priority:
 *      0 = known `taichung_project` / `manual_watchlist` page, OR explicit Taichung ads inside `multi_city_developer`
 *      1 = brand-new undiscovered page with strong housing signals (建設/建案/接待中心/接待會館/貴賓專線/預售/2-3房)
 *      2 = other brand-new unknown pages
 *      3 = non-Taichung/unclassified items on `multi_city_developer` corporate/portal pages
 *      4 = groups where ALL items are already `ended`
 * 2. Re-checks `prefilterAd` before invoking Gemini so updated zero-false-positive filters clean
 *    existing noise in `pending.json` with 0 Gemini quota spent.
 * 3. Downloads & caches media into `.cache/media/<ad_id>/` BEFORE calling Gemini.
 * 4. On Gemini approval (`is_taichung_new_project === true`):
 *    - Publishes cached media to R2 or local `web/media/`
 *    - Appends/updates the verified ad in `web/data/ads.json` (with `gemini_audited: true`)
 *    - Removes from `data/pending.json` and cleans up `.cache/media/<ad_id>/`
 *    - Auto-registers newly discovered pages in `data/pages.json` (accurately distinguishing
 *      `multi_city_developer` corporate pages vs `taichung_project` pages).
 * 5. On Gemini rejection (`is_taichung_new_project === false`):
 *    - Permanently records `ad_archive_id` in `data/rejected-ads.json` (never re-audited for life!)
 * 6. On HTTP 429 QuotaExhaustedError:
 *    - Preserves cached media in `.cache/media/<ad_id>/` and keeps item safely in `data/pending.json`
 */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasCachedMedia(item) {
  return Boolean(
    (item?.cached_media?.images?.length || 0) > 0 ||
      item?.cached_media?.video ||
      item?.cached_media?.videoPoster,
  );
}

function hasStrongHousingSignal(item) {
  const sampleText = [item?.page_name, item?.body, item?.link_title, item?.link_description]
    .filter(Boolean)
    .join(' ');
  return (
    ALLOWED_SALES_AGENCIES_RE.test(item?.page_name || '') ||
    STRONG_HOUSING_SIGNAL_RE.test(sampleText)
  );
}

/**
 * Drains a list of sorted page groups in round-robin order starting from `startRound`.
 */
function drainGroupsRoundRobin(groupList, startRound = 0) {
  const out = [];
  let round = startRound;
  let added = true;
  while (added) {
    added = false;
    for (const g of groupList) {
      if (round < g.items.length) {
        out.push(g.items[round]);
        added = true;
      }
    }
    round += 1;
  }
  return out;
}

/**
 * Builds a fair page-level round-robin audit order:
 * - Groups items by `page_id` (splitting `multi_city_developer` into `::taichung` Tier 0 vs `::other` Tier 3).
 * - Within each page: active before ended, then cached-media (429 retry), then oldest `queued_at`.
 * - Page group priority:
 *   0 = known `taichung_project` / `manual_watchlist` page, OR explicit Taichung ads on `multi_city_developer`
 *   1 = brand-new undiscovered non-multi-city page with strong housing signals
 *   2 = other brand-new undiscovered pages
 *   3 = `multi_city_developer` corporate/portal ads without explicit Taichung signal
 *   4 = groups where ALL items are already `ended` (always processed last)
 * - Drainage order prevents Tier 1/2/3 discovery volume from starving confirmed Tier 0 pages:
 *   Tier 0 Round 0 -> Tier 1 (top 30) Round 0 -> Tier 0 remaining rounds ->
 *   Tier 1 remaining (overflow Round 0 + all Tier 1 rounds 1+) -> Tier 2 -> Tier 3 -> Tier 4.
 */
export function buildRoundRobinQueue(items, pagesMap = {}) {
  const groupsMap = new Map();

  for (const item of items || []) {
    if (!item?.ad_archive_id) continue;
    const baseKey = String(item.page_id || item.page_name || item.ad_archive_id);
    const knownPage = item.page_id ? pagesMap[String(item.page_id)] || null : null;
    const isMultiCity =
      knownPage?.category === 'multi_city_developer' ||
      item.discovery_hint?.suggestedCategory === 'multi_city_developer' ||
      isMultiCityDeveloperPage(item.page_name);

    let key = baseKey;
    let groupOverrideTier = null;
    if (isMultiCity) {
      if (item.status !== 'ended' && hasExplicitTaichungSignal(item)) {
        key = `${baseKey}::taichung`;
        groupOverrideTier = 0;
      } else {
        key = `${baseKey}::other`;
        groupOverrideTier = 3;
      }
    }

    if (!groupsMap.has(key)) {
      groupsMap.set(key, { list: [], knownPage, groupOverrideTier });
    }
    groupsMap.get(key).list.push(item);
  }

  const groups = [];
  for (const [key, entry] of groupsMap.entries()) {
    const { list, knownPage, groupOverrideTier } = entry;
    list.sort((a, b) => {
      const aEnded = a.status === 'ended' ? 1 : 0;
      const bEnded = b.status === 'ended' ? 1 : 0;
      if (aEnded !== bEnded) return aEnded - bEnded;

      const aCached = hasCachedMedia(a) ? 0 : 1;
      const bCached = hasCachedMedia(b) ? 0 : 1;
      if (aCached !== bCached) return aCached - bCached;
      return String(a.queued_at || '').localeCompare(String(b.queued_at || ''));
    });

    const sample = list[0];
    const allEnded = list.every((it) => it.status === 'ended');

    let priorityTier = 2;
    if (allEnded) {
      priorityTier = 4;
    } else if (groupOverrideTier !== null) {
      priorityTier = groupOverrideTier;
    } else if (knownPage && knownPage.category !== 'rejected') {
      priorityTier = 0;
    } else if (list.some((it) => hasStrongHousingSignal(it))) {
      priorityTier = 1;
    }

    groups.push({
      key,
      priorityTier,
      hasCached: hasCachedMedia(sample) ? 0 : 1,
      earliestQueuedAt: String(sample.queued_at || ''),
      items: list,
    });
  }

  groups.sort((a, b) => {
    if (a.hasCached !== b.hasCached) return a.hasCached - b.hasCached;
    if (a.priorityTier !== b.priorityTier) return a.priorityTier - b.priorityTier;
    // Within Tier 0, clear small backlogs (e.g. 1-5 ads) ahead of 150-ad mega-pages
    if (a.priorityTier === 0 && a.items.length !== b.items.length) {
      return a.items.length - b.items.length;
    }
    return a.earliestQueuedAt.localeCompare(b.earliestQueuedAt);
  });

  const tier0 = groups.filter((g) => g.priorityTier === 0);
  const tier1 = groups.filter((g) => g.priorityTier === 1);
  const tier2 = groups.filter((g) => g.priorityTier === 2);
  const tier3 = groups.filter((g) => g.priorityTier === 3);
  const tier4 = groups.filter((g) => g.priorityTier === 4);

  const tier1Top30 = tier1.slice(0, 30);
  const tier1Overflow = tier1.slice(30);

  const interleaved = [];

  // 1. Tier 0 Round 0 (1st ad per confirmed Taichung project)
  for (const g of tier0) {
    if (g.items.length > 0) interleaved.push(g.items[0]);
  }
  // 2. Tier 1 Top-30 Round 0 (surface newly discovered housing pages promptly)
  for (const g of tier1Top30) {
    if (g.items.length > 0) interleaved.push(g.items[0]);
  }
  // 3. Drain all remaining rounds of Tier 0 confirmed Taichung projects
  interleaved.push(...drainGroupsRoundRobin(tier0, 1));
  // 4. Tier 1 overflow Round 0, then remaining rounds of all Tier 1 groups
  for (const g of tier1Overflow) {
    if (g.items.length > 0) interleaved.push(g.items[0]);
  }
  interleaved.push(...drainGroupsRoundRobin(tier1, 1));
  // 5-7. Drain Tier 2, Tier 3, and Tier 4 (ended) in round-robin order
  interleaved.push(...drainGroupsRoundRobin(tier2, 0));
  interleaved.push(...drainGroupsRoundRobin(tier3, 0));
  interleaved.push(...drainGroupsRoundRobin(tier4, 0));

  return interleaved;
}

export async function processPendingQueue({
  stateStore,
  mediaStore,
  auditor,
  maxPerRun = 200,
  delayMs = 1200,
  now = new Date(),
  onlyPageIds = null,
  logger = console,
}) {
  const pendingState = stateStore.loadPending();
  const pagesState = stateStore.loadPages();
  const rejectedState = stateStore.loadRejectedAds();
  const publishedAds = stateStore.loadPublishedAds();

  const publishedById = new Map(publishedAds.map((a) => [String(a.ad_archive_id), a]));

  const onlyPageSet =
    Array.isArray(onlyPageIds) && onlyPageIds.length > 0
      ? new Set(onlyPageIds.map((id) => String(id).trim()).filter(Boolean))
      : null;

  const candidateItems = onlyPageSet
    ? Object.values(pendingState.items || {}).filter((item) =>
        onlyPageSet.has(String(item?.page_id || '').trim()),
      )
    : Object.values(pendingState.items || {});

  // Fair page-level round-robin order so new Taichung project pages surface immediately
  const queueEntries = buildRoundRobinQueue(candidateItems, pagesState.pages || {});

  const stats = {
    attempted: 0,
    approved: 0,
    rejected: 0,
    prefilterCleaned: 0,
    deferredQuota: 0,
    errors: 0,
    quotaHit: false,
  };

  for (const item of queueEntries) {
    if (stats.attempted >= maxPerRun) break;

    const adId = String(item.ad_archive_id);

    // Skip if already permanently rejected or already published
    if (rejectedState.rejected[adId]) {
      delete pendingState.items[adId];
      mediaStore.cleanupAdCache(adId);
      continue;
    }
    if (publishedById.has(adId)) {
      delete pendingState.items[adId];
      mediaStore.cleanupAdCache(adId);
      continue;
    }

    const pageInfo = item.page_id ? pagesState.pages[String(item.page_id)] || null : null;
    const effectiveCategory =
      pageInfo?.category ||
      (isMultiCityDeveloperPage(item.page_name) ? 'multi_city_developer' : null);

    // Re-evaluate zero-false-positive prefilter before spending Gemini quota
    const recheck = prefilterAd(item, { pageCategory: effectiveCategory });
    if (!recheck.pass) {
      stateStore.markAdPermanentlyRejected(adId, {
        reason: recheck.reason,
        details: recheck.details,
        pageId: item.page_id,
        pageName: item.page_name,
        source: 'prefilter_recheck',
      });
      delete pendingState.items[adId];
      mediaStore.cleanupAdCache(adId);
      stateStore.savePending(pendingState);
      stats.prefilterCleaned += 1;
      continue;
    }

    stats.attempted += 1;

    // Step 1: Ensure media is cached to `.cache/media/<adId>/` before calling Gemini
    let cachedMedia = null;
    try {
      cachedMedia = await mediaStore.cacheAdMedia(item);
      item.cached_media = {
        images: cachedMedia.images.map((x) => x.localPath),
        video: cachedMedia.video?.localPath || null,
        videoPoster: cachedMedia.videoPoster?.localPath || null,
      };
    } catch (cacheErr) {
      logger.warn?.(`[pending] Media cache warning for ${adId}: ${cacheErr.message}`);
    }

    // Step 2: Mandatory Gemini multimodal audit
    try {
      const auditResult = await auditor.auditAd(item, { cachedMedia, pageInfo });

      if (!auditResult.is_taichung_new_project) {
        // Permanently reject — never re-audit for life!
        stateStore.markAdPermanentlyRejected(adId, {
          reason: auditResult.reject_reason || 'rejected_by_gemini',
          details: auditResult.ai_summary || '',
          pageId: item.page_id,
          pageName: item.page_name,
          source: `gemini:${auditResult.gemini_model}`,
        });
        delete pendingState.items[adId];
        mediaStore.cleanupAdCache(adId);
        stats.rejected += 1;
      } else {
        // Approved! Publish media to R2 or local web/media/
        const publishedMedia = await mediaStore.publishAdMedia(adId, cachedMedia);
        const startDate = item.start_date || formatTaipeiDate(now);
        const nowIso = formatTaipeiISO(now);

        const finalAd = {
          ad_archive_id: adId,
          page_id: String(item.page_id || ''),
          page_name: item.page_name || '',
          status: item.status === 'ended' ? 'ended' : 'active',
          is_active: item.status !== 'ended',
          start_date: startDate,
          end_date: item.status === 'ended' ? item.end_date || formatTaipeiDate(now) : null,
          running_days: computeRunningDays(
            startDate,
            item.status === 'ended' ? item.end_date : null,
            now,
          ),
          collation_count: Math.max(1, Number(item.collation_count) || 1),
          platforms: Array.isArray(item.platforms) ? item.platforms : [],
          media_type: item.media_type || (publishedMedia.video_url ? 'video' : 'image'),
          images: publishedMedia.images,
          video_url: publishedMedia.video_url,
          video_poster_url: publishedMedia.video_poster_url,
          media_storage: publishedMedia.storage_mode,
          body: stripMetaPlaceholders(item.body || ''),
          link_title: stripMetaPlaceholders(item.link_title || ''),
          link_caption: stripMetaPlaceholders(item.link_caption || ''),
          link_description: stripMetaPlaceholders(item.link_description || ''),
          cta_text: item.cta_text || '',
          link_url: item.link_url || '',
          ad_library_url:
            item.ad_library_url ||
            `https://www.facebook.com/ads/library/?id=${encodeURIComponent(adId)}`,
          page_library_url:
            item.page_library_url ||
            (item.page_id
              ? `https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=TW&view_all_page_id=${encodeURIComponent(item.page_id)}`
              : ''),
          // Gemini structured fields (inherit verified district/zone for known single-project pages if omitted in a teaser)
          is_taichung_new_project: true,
          gemini_audited: true,
          gemini_model: auditResult.gemini_model,
          audited_at: nowIso,
          project_name: auditResult.project_name,
          developer: auditResult.developer || (pageInfo?.category === 'taichung_project' ? pageInfo.developer || '' : ''),
          district:
            auditResult.district === '全區/未指定' &&
            pageInfo?.category === 'taichung_project' &&
            pageInfo.district &&
            pageInfo.district !== '全區/未指定'
              ? pageInfo.district
              : auditResult.district,
          zone:
            auditResult.zone ||
            (pageInfo?.category === 'taichung_project' ? pageInfo.zone || '' : ''),
          primary_appeal: auditResult.primary_appeal,
          secondary_appeals: auditResult.secondary_appeals,
          room_types: auditResult.room_types,
          price_highlight: auditResult.price_highlight,
          cta_type: auditResult.cta_type,
          ai_summary: auditResult.ai_summary,
          first_seen_at: item.queued_at || nowIso,
          last_seen_at: nowIso,
        };

        publishedById.set(adId, finalAd);
        delete pendingState.items[adId];
        mediaStore.cleanupAdCache(adId);
        stats.approved += 1;

        // Auto-register newly discovered page in Layer 1 pages.json, or backfill concrete district/zone
        if (item.page_id && !pagesState.pages[String(item.page_id)]) {
          const isNationalCorporate =
            isMultiCityDeveloperPage(item.page_name) ||
            (item.discovery_hint?.suggestedCategory === 'multi_city_developer' &&
              !item.page_name?.includes(auditResult.project_name || '___'));
          const suggestedCategory = isNationalCorporate
            ? 'multi_city_developer'
            : 'taichung_project';

          pagesState.pages[String(item.page_id)] = {
            page_id: String(item.page_id),
            page_name: item.page_name || '',
            category: suggestedCategory,
            project_name: suggestedCategory === 'multi_city_developer' ? '' : finalAd.project_name || '',
            developer: finalAd.developer || '',
            district: suggestedCategory === 'multi_city_developer' ? '' : finalAd.district || '',
            zone: suggestedCategory === 'multi_city_developer' ? '' : finalAd.zone || '',
            discovered_via: item.discovery_track || 'auto_audit',
            added_at: nowIso,
            updated_at: nowIso,
          };
          stateStore.savePages(pagesState);
        } else if (
          item.page_id &&
          pagesState.pages[String(item.page_id)]?.category === 'taichung_project' &&
          finalAd.district &&
          finalAd.district !== '全區/未指定' &&
          (!pagesState.pages[String(item.page_id)].district ||
            pagesState.pages[String(item.page_id)].district === '全區/未指定')
        ) {
          pagesState.pages[String(item.page_id)].district = finalAd.district;
          if (finalAd.zone && !pagesState.pages[String(item.page_id)].zone) {
            pagesState.pages[String(item.page_id)].zone = finalAd.zone;
          }
          pagesState.pages[String(item.page_id)].updated_at = nowIso;
          stateStore.savePages(pagesState);
        }
      }

      // Persist incrementally after each audited ad so progress is never lost
      stateStore.savePublishedAds(Array.from(publishedById.values()));
      stateStore.savePending(pendingState);

      if (stats.attempted % 5 === 0 || stats.attempted === maxPerRun) {
        const remaining = Object.keys(pendingState.items || {}).length;
        const lastLabel = auditResult.is_taichung_new_project
          ? `✓ ${auditResult.project_name || item.page_name} (${auditResult.district})`
          : `✗ ${auditResult.reject_reason || 'rejected'}`;
        logger.log?.(
          `  [Gemini ${stats.attempted}/${Math.min(maxPerRun, queueEntries.length)}] approved=${stats.approved} rejected=${stats.rejected} prefilterCleaned=${stats.prefilterCleaned} remaining=${remaining} | ${lastLabel}`,
        );
      }

      if (delayMs > 0) {
        await sleep(delayMs);
      }
    } catch (err) {
      if (err instanceof QuotaExhaustedError || err?.code === 429) {
        item.retry_count = (Number(item.retry_count) || 0) + 1;
        item.last_error = `429_quota_exhausted: ${err.message}`;
        item.last_attempt_at = formatTaipeiISO(now);
        pendingState.items[adId] = item;
        stateStore.savePending(pendingState);
        stats.deferredQuota += 1;
        stats.quotaHit = true;
        logger.warn?.(
          `[pending] Gemini 429 quota reached on ad ${adId}. Media cached to .cache/media/${adId}/ and preserved in data/pending.json for next run.`,
        );
        break;
      }

      item.retry_count = (Number(item.retry_count) || 0) + 1;
      item.last_error = err.message;
      item.last_attempt_at = formatTaipeiISO(now);
      pendingState.items[adId] = item;
      stateStore.savePending(pendingState);
      stats.errors += 1;
      logger.error?.(`[pending] Audit error for ad ${adId}: ${err.message}`);
    }
  }

  return stats;
}

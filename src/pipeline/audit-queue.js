import { QuotaExhaustedError } from '../ai/gemini-auditor.js';
import { computeRunningDays, formatTaipeiDate, formatTaipeiISO } from '../utils/time.js';

/**
 * Layer 3 Pending Queue Drainer & Mandatory Gemini Gatekeeper Processor.
 *
 * Behavior:
 * 1. Drains `data/pending.json` in priority order (oldest pending items first so previously
 *    429-deferred items are always processed BEFORE new discoveries).
 * 2. Downloads & caches media into `.cache/media/<ad_id>/` BEFORE calling Gemini.
 * 3. On Gemini approval (`is_taichung_new_project === true`):
 *    - Publishes cached media to R2 or local `web/media/`
 *    - Appends/updates the verified ad in `web/data/ads.json` (with `gemini_audited: true`)
 *    - Removes from `data/pending.json` and cleans up `.cache/media/<ad_id>/`
 *    - Optionally auto-registers newly discovered Taichung pages in `data/pages.json`
 * 4. On Gemini rejection (`is_taichung_new_project === false`):
 *    - Permanently records `ad_archive_id` in `data/rejected-ads.json` (never re-audited for life!)
 *    - Removes from `data/pending.json` and cleans up `.cache/media/<ad_id>/`
 * 5. On HTTP 429 QuotaExhaustedError:
 *    - Ensures media is safely cached in `.cache/media/<ad_id>/`
 *    - Preserves item in `data/pending.json` with `cached_media` paths & increments `retry_count`
 *    - Halts remaining Gemini calls gracefully so the next scheduled run resumes seamlessly!
 */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function processPendingQueue({
  stateStore,
  mediaStore,
  auditor,
  maxPerRun = 120,
  delayMs = 1200,
  now = new Date(),
  logger = console,
}) {
  const pendingState = stateStore.loadPending();
  const pagesState = stateStore.loadPages();
  const rejectedState = stateStore.loadRejectedAds();
  const publishedAds = stateStore.loadPublishedAds();

  const publishedById = new Map(publishedAds.map((a) => [String(a.ad_archive_id), a]));

  // Sort pending items: oldest queued_at first (priority drain for previous 429 backlog!)
  const queueEntries = Object.values(pendingState.items || {}).sort((a, b) =>
    String(a.queued_at || '').localeCompare(String(b.queued_at || '')),
  );

  const stats = {
    attempted: 0,
    approved: 0,
    rejected: 0,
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

    stats.attempted += 1;
    const pageInfo = item.page_id ? pagesState.pages[String(item.page_id)] || null : null;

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
          body: item.body || '',
          link_title: item.link_title || '',
          link_caption: item.link_caption || '',
          link_description: item.link_description || '',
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
          // Gemini structured fields
          is_taichung_new_project: true,
          gemini_audited: true,
          gemini_model: auditResult.gemini_model,
          audited_at: nowIso,
          project_name: auditResult.project_name,
          developer: auditResult.developer,
          district: auditResult.district,
          zone: auditResult.zone,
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

        // Auto-register newly discovered page in Layer 1 pages.json if not yet tracked
        if (item.page_id && !pagesState.pages[String(item.page_id)]) {
          const suggestedCategory =
            item.discovery_hint?.suggestedCategory === 'multi_city_developer'
              ? 'multi_city_developer'
              : 'taichung_project';
          pagesState.pages[String(item.page_id)] = {
            page_id: String(item.page_id),
            page_name: item.page_name || '',
            category: suggestedCategory,
            project_name: auditResult.project_name || '',
            developer: auditResult.developer || '',
            district: auditResult.district || '',
            zone: auditResult.zone || '',
            discovered_via: item.discovery_track || 'auto_audit',
            added_at: nowIso,
            updated_at: nowIso,
          };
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
          `  [Gemini ${stats.attempted}/${Math.min(maxPerRun, queueEntries.length)}] approved=${stats.approved} rejected=${stats.rejected} remaining=${remaining} | ${lastLabel}`,
        );
      }

      if (delayMs > 0) {
        await sleep(delayMs);
      }
    } catch (err) {
      if (err instanceof QuotaExhaustedError || err?.code === 429) {
        // 429 Quota exhausted: preserve cached media in `.cache/media/` and keep safely in pending.json!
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

      // Non-quota transient error: keep in pending.json with error logged, continue next item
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

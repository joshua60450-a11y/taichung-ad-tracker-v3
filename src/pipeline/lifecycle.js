import { computeRunningDays, formatTaipeiDate, formatTaipeiISO } from '../utils/time.js';

/**
 * Ad Lifecycle Reconciliation Engine.
 *
 * CRITICAL RULE:
 * Previously active ads belonging to a crawled page may ONLY be transitioned to `ended`
 * when `crawlResult.reachedEnd === true` AND `crawlResult.error === null`.
 * If a page crawl aborted early (max scrolls, rate-limit, network error, spinner stuck),
 * unseen ads MUST remain `active` so partial crawls NEVER cause false takedown spikes.
 */

/**
 * Reconciles existing published ads for a given `pageId` against the newly observed active ad IDs.
 *
 * @param {Array<object>} existingAds - All currently published ads in `web/data/ads.json`
 * @param {object} pageCrawl - `{ pageId, activeAds: Array<object>, reachedEnd: boolean, error: string | null }`
 * @param {Date} [now]
 * @returns {{ updatedAds: Array<object>, markedEndedIds: Array<string>, reactivatedIds: Array<string>, skippedEndMarking: boolean }}
 */
export function reconcilePageAdLifecycle(existingAds, pageCrawl, now = new Date()) {
  const { pageId, activeAds = [], reachedEnd = false, error = null } = pageCrawl;
  const normalizedPageId = String(pageId || '');
  const seenById = new Map(activeAds.map((a) => [String(a.ad_archive_id), a]));
  const todayStr = formatTaipeiDate(now);
  const nowIso = formatTaipeiISO(now);

  const canMarkEnded = reachedEnd === true && !error;
  const markedEndedIds = [];
  const reactivatedIds = [];

  const updatedAds = existingAds.map((ad) => {
    if (String(ad.page_id) !== normalizedPageId) {
      return ad;
    }

    const id = String(ad.ad_archive_id);
    const fresh = seenById.get(id);

    if (fresh) {
      // Still active! Refresh status, collation_count, platforms, running_days, last_seen_at
      const wasEnded = ad.status === 'ended';
      if (wasEnded) reactivatedIds.push(id);

      const startDate = ad.start_date || fresh.start_date || todayStr;
      return {
        ...ad,
        status: 'active',
        is_active: true,
        end_date: null,
        start_date: startDate,
        collation_count: Math.max(Number(ad.collation_count) || 1, Number(fresh.collation_count) || 1),
        platforms: fresh.platforms?.length ? fresh.platforms : ad.platforms,
        running_days: computeRunningDays(startDate, null, now),
        last_seen_at: nowIso,
      };
    }

    // Not seen in this active crawl
    if (ad.status === 'active' && canMarkEnded) {
      markedEndedIds.push(id);
      const endDate = todayStr;
      return {
        ...ad,
        status: 'ended',
        is_active: false,
        end_date: endDate,
        running_days: computeRunningDays(ad.start_date, endDate, now),
        ended_detected_at: nowIso,
      };
    }

    // Either already ended OR reachedEnd !== true (so we strictly preserve current status)
    return {
      ...ad,
      running_days: computeRunningDays(
        ad.start_date,
        ad.status === 'ended' ? ad.end_date : null,
        now,
      ),
    };
  });

  return {
    updatedAds,
    markedEndedIds,
    reactivatedIds,
    skippedEndMarking: !canMarkEnded,
  };
}

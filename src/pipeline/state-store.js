import { PAGE_CATEGORIES } from '../config/constants.js';
import { readJsonSafe, writeJsonAtomic } from '../utils/fs-atomic.js';
import { formatTaipeiISO } from '../utils/time.js';

/**
 * Layer 1 / Layer 3 Persistent JSON State Store & Gatekeeper Validator.
 *
 * Enforces the ironclad invariant:
 * - `savePublishedAds()` REFUSES to write any ad record that lacks `gemini_audited === true`
 *   and `is_taichung_new_project === true`. Unaudited ads can NEVER enter `web/data/ads.json`.
 */

export const DEFAULT_PAGES_STATE = {
  version: 3,
  updated_at: null,
  pages: {},
};

export const DEFAULT_PENDING_STATE = {
  version: 3,
  updated_at: null,
  items: {},
};

export const DEFAULT_REJECTED_ADS_STATE = {
  version: 3,
  updated_at: null,
  rejected: {},
};

export const DEFAULT_DISCOVERY_STATE = {
  version: 3,
  track_a_cursor: 0,
  track_b_cursor: 0,
  track_c_cursor: 0,
  last_discovery_at: null,
};

export class StateStore {
  constructor(paths) {
    this.paths = paths;
  }

  loadPages() {
    return readJsonSafe(this.paths.pagesFile, DEFAULT_PAGES_STATE);
  }

  savePages(state) {
    const payload = {
      ...DEFAULT_PAGES_STATE,
      ...state,
      updated_at: formatTaipeiISO(),
    };
    writeJsonAtomic(this.paths.pagesFile, payload);
    return payload;
  }

  upsertPage(pageRecord) {
    const state = this.loadPages();
    const pageId = String(pageRecord.page_id || '').trim();
    if (!pageId) throw new Error('upsertPage requires numeric page_id');
    const category = PAGE_CATEGORIES.includes(pageRecord.category)
      ? pageRecord.category
      : 'manual_watchlist';
    const existing = state.pages[pageId] || {};
    state.pages[pageId] = {
      ...existing,
      ...pageRecord,
      page_id: pageId,
      category,
      added_at: existing.added_at || formatTaipeiISO(),
      updated_at: formatTaipeiISO(),
    };
    this.savePages(state);
    return state.pages[pageId];
  }

  loadPending() {
    return readJsonSafe(this.paths.pendingFile, DEFAULT_PENDING_STATE);
  }

  savePending(state) {
    const payload = {
      ...DEFAULT_PENDING_STATE,
      ...state,
      updated_at: formatTaipeiISO(),
    };
    writeJsonAtomic(this.paths.pendingFile, payload);
    return payload;
  }

  loadRejectedAds() {
    return readJsonSafe(this.paths.rejectedAdsFile, DEFAULT_REJECTED_ADS_STATE);
  }

  saveRejectedAds(state) {
    const payload = {
      ...DEFAULT_REJECTED_ADS_STATE,
      ...state,
      updated_at: formatTaipeiISO(),
    };
    writeJsonAtomic(this.paths.rejectedAdsFile, payload);
    return payload;
  }

  markAdPermanentlyRejected(adArchiveId, { reason, details = '', pageId = '', pageName = '', source = 'gemini' }) {
    const state = this.loadRejectedAds();
    const id = String(adArchiveId);
    state.rejected[id] = {
      ad_archive_id: id,
      page_id: String(pageId || ''),
      page_name: String(pageName || ''),
      reason: String(reason || 'rejected'),
      details: String(details || ''),
      source,
      rejected_at: formatTaipeiISO(),
    };
    this.saveRejectedAds(state);
    return state.rejected[id];
  }

  loadDiscoveryState() {
    return readJsonSafe(this.paths.discoveryStateFile, DEFAULT_DISCOVERY_STATE);
  }

  saveDiscoveryState(state) {
    const payload = {
      ...DEFAULT_DISCOVERY_STATE,
      ...state,
    };
    writeJsonAtomic(this.paths.discoveryStateFile, payload);
    return payload;
  }

  loadPublishedAds() {
    const data = readJsonSafe(this.paths.webAdsFile, []);
    return Array.isArray(data) ? data : [];
  }

  /**
   * STRICT GATEKEEPER: Refuses to persist any ad that has not passed Gemini audit!
   */
  savePublishedAds(ads) {
    if (!Array.isArray(ads)) {
      throw new TypeError('savePublishedAds expects an array of Gemini-audited ads');
    }
    for (const ad of ads) {
      if (ad?.gemini_audited !== true || ad?.is_taichung_new_project !== true) {
        throw new Error(
          `Gatekeeper violation: refusing to write unaudited or non-Taichung ad ${ad?.ad_archive_id || '(unknown)'} into web/data/ads.json`,
        );
      }
    }
    writeJsonAtomic(this.paths.webAdsFile, ads);
    return ads;
  }

  loadMeta() {
    return readJsonSafe(this.paths.webMetaFile, {});
  }

  saveMeta(meta) {
    const payload = {
      ...meta,
      last_updated: formatTaipeiISO(),
    };
    writeJsonAtomic(this.paths.webMetaFile, payload);
    return payload;
  }
}

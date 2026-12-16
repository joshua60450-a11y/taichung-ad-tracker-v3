import { PREVIEW_ADS } from './preview-data.js';

/**
 * Taichung New Housing Meta Ad Tracker v3 — Zero-Build Pure Static Frontend.
 *
 * Features:
 * - Loads `./data/ads.json` & `./data/meta.json` cleanly on both root & GitHub Pages subpaths
 * - Overview KPIs + clickable linked charts (Appeals, Taichung 29 Districts, Platforms, Evergreen Top 5)
 * - Shareable project deep links (`?project=...&page_id=...`) with active / variants / ended stats + Meta page library link
 * - Strict `object-fit: contain` uncropped image viewer + carousel switching
 * - Zero-bandwidth click-to-load `<video>` (only static poster rendered while scrolling)
 * - Detail Modal with "開新分頁看原圖", full AI tags, favorites & personal notes in localStorage
 * - UTF-8 BOM CSV export
 * - System monitor status bar + Coverage Audit CLI helper modal
 */

const TAICHUNG_DISTRICTS = [
  '中區', '東區', '南區', '西區', '北區',
  '北屯區', '西屯區', '南屯區',
  '太平區', '大里區', '霧峰區', '烏日區',
  '豐原區', '后里區', '石岡區', '東勢區', '和平區', '新社區',
  '潭子區', '大雅區', '神岡區',
  '大肚區', '沙鹿區', '龍井區', '梧棲區', '清水區', '大甲區', '外埔區', '大安區',
];

const APPEAL_CATEGORIES = [
  '商圈機能',
  '公園綠地',
  '格局建材',
  '品牌建商',
  '捷運',
  '總價優勢',
  '限量急迫感',
  '高鐵/快道',
  '低付款',
  '明星學區',
  '早鳥/賞屋優惠',
];

const LEGACY_APPEAL_MAP = {
  地段交通: '捷運',
  重劃區遠景: '商圈機能',
  投資收租: '商圈機能',
  低總價首購: '總價優勢',
  付款優惠: '低付款',
  空間格局: '格局建材',
  建築美學: '格局建材',
  公設質感: '格局建材',
  景觀綠意: '公園綠地',
  學區機能: '明星學區',
  '限時優惠/促銷': '限量急迫感',
  前導預告: '早鳥/賞屋優惠',
  品牌建商: '品牌建商',
};

const HSR_EXPRESSWAY_RE = /高鐵|74號?|台74|快速道路|快道|74快速/i;
const SCHOOL_DISTRICT_RE = /學區|國小|國中|雙語|明星校|學校|校園|文教|名校|中小學/i;

function mapLegacyAppeal(appeal, contextText = '') {
  const trimmed = String(appeal || '').trim();
  if (!trimmed) return null;
  if (APPEAL_CATEGORIES.includes(trimmed)) return trimmed;
  const ctx = String(contextText || '');
  if (trimmed === '地段交通') {
    return HSR_EXPRESSWAY_RE.test(ctx) ? '高鐵/快道' : '捷運';
  }
  if (trimmed === '學區機能') {
    return SCHOOL_DISTRICT_RE.test(ctx) ? '明星學區' : '商圈機能';
  }
  return LEGACY_APPEAL_MAP[trimmed] || null;
}

function normalizeAdAppeals(ad) {
  if (!ad || typeof ad !== 'object') return ad;
  const ctx = [ad.body, ad.link_title, ad.link_description, ad.ai_summary, ad.zone, ad.project_name]
    .filter(Boolean)
    .join('\n');
  const primary = mapLegacyAppeal(ad.primary_appeal, ctx) || '早鳥/賞屋優惠';
  const secondary = [];
  if (Array.isArray(ad.secondary_appeals)) {
    for (const raw of ad.secondary_appeals) {
      const mapped = mapLegacyAppeal(raw, ctx);
      if (mapped && mapped !== primary && !secondary.includes(mapped)) {
        secondary.push(mapped);
      }
      if (secondary.length >= 3) break;
    }
  }
  return {
    ...ad,
    primary_appeal: primary,
    secondary_appeals: secondary,
  };
}

const PLATFORM_META = {
  FACEBOOK: { label: 'Facebook', color: '#1877F2' },
  INSTAGRAM: { label: 'Instagram', color: '#C13584' },
  THREADS: { label: 'Threads', color: '#171C22' },
  MESSENGER: { label: 'Messenger', color: '#0084FF' },
  AUDIENCE_NETWORK: { label: 'Audience Network', color: '#6E7B8B' },
};

const CORE_PLATFORM_KEYS = ['FACEBOOK', 'INSTAGRAM', 'THREADS'];

const STORAGE_KEY = 'taichung_ad_tracker_v3_user_state';

const INITIAL_CARD_BATCH = 36;
const LOAD_MORE_CARD_BATCH = 36;
const AD_SEARCH_INDEX_CACHE = new WeakMap();
const AD_TS_CACHE = new WeakMap();

const VALID_FRESHNESS_FILTERS = new Set(['today_24h', 'recent_3d', 'debut_project']);
const FRESHNESS_LABELS = {
  today_24h: '今日新上線 (24h)',
  recent_3d: '近 3 天新案',
  debut_project: '全新首發建案',
};

const state = {
  realAds: [],
  meta: null,
  previewMode: false,
  adsById: new Map(),
  suggestionCatalog: [],
  filteredAds: [],
  renderedCardCount: 0,
  lastKpiAdsRef: null,
  chartCache: { adsRef: null, status: null, data: null },
  pillScopeCache: { adsRef: null, key: '', data: null, computedAtMs: 0 },
  freshnessCache: { adsRef: null, index: null, summary: null, computedAtMs: 0 },
  activeSuggestIndex: -1,
  currentSuggestions: [],
  isSearchFocused: false,
  filters: {
    search: '',
    status: 'active',
    district: '',
    platform: '',
    appeal: '',
    freshness: '',
    sort: 'newest',
    favoritesOnly: false,
    project: '',
    pageId: '',
  },
  userState: loadUserState(),
  modalAdId: null,
  modalSlideIndex: 0,
  cardSlides: new Map(),
  expandedCopyIds: new Set(),
};

function loadUserState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { favorites: {}, notes: {} };
    const parsed = JSON.parse(raw);
    return {
      favorites: parsed?.favorites || {},
      notes: parsed?.notes || {},
    };
  } catch {
    return { favorites: {}, notes: {} };
  }
}

function saveUserState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.userState));
  } catch {
    // Ignore quota errors
  }
}

function getAllAds() {
  return state.previewMode ? PREVIEW_ADS : state.realAds;
}

function getAdById(adId) {
  if (!adId) return undefined;
  return state.adsById.get(adId) || getAllAds().find((a) => a.ad_archive_id === adId);
}

function rebuildDatasetCaches() {
  const ads = getAllAds();
  const byId = new Map();
  for (const ad of ads) {
    if (ad && ad.ad_archive_id) {
      byId.set(ad.ad_archive_id, ad);
    }
  }
  state.adsById = byId;
  state.suggestionCatalog = buildSearchSuggestionCatalog(ads);
  state.lastKpiAdsRef = null;
  state.chartCache = { adsRef: null, status: null, data: null };
  state.pillScopeCache = { adsRef: null, key: '', data: null, computedAtMs: 0 };
  const now = new Date();
  const freshnessIndex = buildFreshnessIndex(ads, now);
  state.freshnessCache = {
    adsRef: ads,
    index: freshnessIndex,
    summary: computeTodayDiscoverySummary(ads, now, freshnessIndex),
    computedAtMs: now.getTime(),
  };
}

let idleWarmupCancel = null;
function scheduleSearchIndexWarmup(ads) {
  if (idleWarmupCancel) {
    idleWarmupCancel();
    idleWarmupCancel = null;
  }
  if (!Array.isArray(ads) || ads.length === 0) return;

  let cursor = 0;
  let cancelled = false;
  let handle = null;
  const CHUNK_SIZE = 160;
  const hasIdle = typeof requestIdleCallback === 'function';

  const runChunk = (deadline) => {
    if (cancelled) return;
    const end = Math.min(ads.length, cursor + CHUNK_SIZE);
    while (cursor < end) {
      getAdSearchIndex(ads[cursor]);
      cursor += 1;
      if (deadline && typeof deadline.timeRemaining === 'function' && deadline.timeRemaining() < 2) {
        break;
      }
    }
    if (cursor < ads.length && !cancelled) {
      scheduleNext();
    } else {
      idleWarmupCancel = null;
    }
  };

  const scheduleNext = () => {
    if (hasIdle) {
      handle = requestIdleCallback(runChunk, { timeout: 250 });
    } else {
      handle = setTimeout(() => runChunk(null), 16);
    }
  };

  idleWarmupCancel = () => {
    cancelled = true;
    if (handle !== null) {
      if (hasIdle && typeof cancelIdleCallback === 'function') {
        cancelIdleCallback(handle);
      } else {
        clearTimeout(handle);
      }
      handle = null;
    }
  };

  scheduleNext();
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTaiwanTime(iso) {
  if (!iso) return '尚未執行';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(d);
}

function buildProjectShareUrl(projectName, pageId) {
  const url = new URL(window.location.href);
  url.search = '';
  if (projectName) url.searchParams.set('project', projectName);
  if (pageId) url.searchParams.set('page_id', String(pageId));
  return `${url.pathname}${url.search}`;
}

function showToast(message) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    toast.classList.add('hidden');
  }, 2400);
}

function syncFiltersFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const project = params.get('project') || '';
  const pageId = params.get('page_id') || '';
  const freshness = params.get('freshness') || '';
  state.filters.project = project;
  state.filters.pageId = pageId;
  state.filters.freshness = VALID_FRESHNESS_FILTERS.has(freshness) ? freshness : '';
  // When opening a shared project link directly, show all statuses by default so ended counts are inspectable
  if (project || pageId) {
    state.filters.status = params.get('status') || 'all';
  }
}

function clearFreshnessUrlParam() {
  if (typeof window === 'undefined' || !window.location) return;
  const url = new URL(window.location.href);
  if (url.searchParams.has('freshness')) {
    url.searchParams.delete('freshness');
    window.history.replaceState({}, '', url);
  }
}

function pushProjectUrl(projectName, pageId) {
  const url = new URL(window.location.href);
  url.searchParams.delete('project');
  url.searchParams.delete('page_id');
  if (projectName) url.searchParams.set('project', projectName);
  if (pageId) url.searchParams.set('page_id', String(pageId));
  window.history.pushState({}, '', url);
}

function matchesProjectScope(ad, project, pageId) {
  if (!project && !pageId) return true;
  if (pageId && project) {
    return (
      String(ad.page_id) === String(pageId) &&
      (ad.project_name === project || ad.page_name === project)
    );
  }
  if (pageId) return String(ad.page_id) === String(pageId);
  return ad.project_name === project || ad.page_name === project;
}

function normalizeSearchText(str) {
  return String(str || '')
    .normalize('NFKC')
    .replace(/臺/g, '台')
    .toLowerCase()
    .trim();
}

const SEARCH_PUNCT_RE = /[\s.‧．·・\-—_/\\、，,。：:｜|（）()「」【】'"`~～]+/g;

function stripNormalizedPunctuation(normStr) {
  return String(normStr || '').replace(SEARCH_PUNCT_RE, '');
}

function stripSearchPunctuation(str) {
  return stripNormalizedPunctuation(normalizeSearchText(str));
}

function deriveDeveloperStem(developer) {
  return String(developer || '')
    .trim()
    .replace(
      /(?:股份有限公司|有限公司|營建機構|建築團隊|建築行銷|建設|開發|營建|機構|地產|建築|集團|國際)+$/u,
      '',
    )
    .trim();
}

function parseDirectSearchIdentifiers(rawSearch) {
  const trimmed = String(rawSearch || '').trim();
  const urlPageMatch = trimmed.match(/[?&]view_all_page_id=(\d+)/i);
  const urlAdMatch = trimmed.match(/[?&]id=(\d+)/i);
  const pureIdMatch = trimmed.match(/^(\d{8,})$/);
  const extractedUrlPageId = urlPageMatch ? urlPageMatch[1] : null;
  const extractedUrlAdId = urlAdMatch ? urlAdMatch[1] : null;
  const extractedPureId = pureIdMatch ? pureIdMatch[1] : null;
  return {
    extractedUrlPageId,
    extractedUrlAdId,
    extractedPureId,
    isDirectIdOrUrlLookup: Boolean(extractedUrlPageId || extractedUrlAdId || extractedPureId),
  };
}

function buildCompositeAliases(ad, devStem) {
  const compositeAliases = [];
  if (devStem) {
    if (ad.project_name) {
      compositeAliases.push(`${devStem}${ad.project_name}`, `${devStem} ${ad.project_name}`);
      const projCjkTail = String(ad.project_name).replace(/^[A-Za-z0-9.\s‧．·・\-]+/, '').trim();
      if (projCjkTail && projCjkTail !== ad.project_name) {
        compositeAliases.push(`${devStem}${projCjkTail}`, `${devStem} ${projCjkTail}`);
      }
    }
    if (ad.page_name) {
      compositeAliases.push(`${devStem}${ad.page_name}`, `${devStem} ${ad.page_name}`);
    }
  }
  return compositeAliases;
}

function getAdSearchIndex(ad) {
  const cached = AD_SEARCH_INDEX_CACHE.get(ad);
  if (cached) return cached;

  const devStem = deriveDeveloperStem(ad.developer);
  const compositeAliases = buildCompositeAliases(ad, devStem);
  const haystack = [
    ad.project_name,
    ad.developer,
    devStem,
    ...compositeAliases,
    ad.page_name,
    ad.district,
    ad.zone,
    ad.primary_appeal,
    ...(ad.secondary_appeals || []),
    ad.price_highlight,
    ad.body,
    ad.link_title,
    ad.ai_summary,
    ad.ad_archive_id,
    ad.page_id,
  ]
    .filter(Boolean)
    .join(' ');
  const normHaystack = normalizeSearchText(haystack);
  const compactHaystack = normHaystack.replace(/\s+/g, '');
  const strippedHaystack = stripNormalizedPunctuation(normHaystack);

  const entry = {
    normHaystack,
    compactHaystack,
    strippedHaystack,
    pageIdStr: String(ad.page_id ?? ''),
    adIdStr: String(ad.ad_archive_id ?? ''),
    startDate: String(ad.start_date || ''),
    lastSeenAt: String(ad.last_seen_at || ''),
    runningDays: Number(ad.running_days) || 0,
    collationCount: Number(ad.collation_count) || 1,
  };
  AD_SEARCH_INDEX_CACHE.set(ad, entry);
  return entry;
}

function createSearchInputController({
  onSearch,
  onComposingChange,
  onPreviewQuery,
  debounceMs = 120,
  clearDebounceMs = 50,
  schedule = setTimeout,
  cancelSchedule = clearTimeout,
} = {}) {
  let isComposing = false;
  let timerId = null;
  let lastCommittedValue = '';

  const clearTimer = () => {
    if (timerId !== null) {
      cancelSchedule(timerId);
      timerId = null;
    }
  };

  const commit = (value, { force = false } = {}) => {
    const nextValue = String(value ?? '');
    clearTimer();
    if (!force && nextValue === lastCommittedValue) {
      return false;
    }
    lastCommittedValue = nextValue;
    onSearch?.(nextValue);
    return true;
  };

  return {
    handleCompositionStart() {
      isComposing = true;
      clearTimer();
      onComposingChange?.(true);
    },
    handleInput(value, { isComposing: eventComposing = false } = {}) {
      const nextValue = String(value ?? '');
      if (isComposing || eventComposing) {
        return;
      }
      onPreviewQuery?.(nextValue);
      clearTimer();
      if (nextValue === lastCommittedValue) {
        return;
      }
      const { isDirectIdOrUrlLookup } = parseDirectSearchIdentifiers(nextValue);
      if (isDirectIdOrUrlLookup) {
        commit(nextValue);
        return;
      }
      const delay = nextValue.trim() === '' ? clearDebounceMs : debounceMs;
      if (delay <= 0) {
        commit(nextValue);
        return;
      }
      timerId = schedule(() => {
        timerId = null;
        commit(nextValue);
      }, delay);
    },
    handleCompositionEnd(value) {
      const nextValue = String(value ?? '');
      isComposing = false;
      clearTimer();
      onComposingChange?.(false);
      onPreviewQuery?.(nextValue);
      commit(nextValue);
    },
    commitNow(value, options) {
      isComposing = false;
      return commit(value, options);
    },
    syncExternal(value) {
      clearTimer();
      lastCommittedValue = String(value ?? '');
    },
    cancel() {
      clearTimer();
    },
    isComposing() {
      return isComposing;
    },
  };
}

function buildSearchSuggestionCatalog(ads) {
  if (!Array.isArray(ads) || ads.length === 0) return [];
  const projectMap = new Map();
  const devMap = new Map();

  for (const ad of ads) {
    if (!ad || typeof ad !== 'object') continue;
    const proj = String(ad.project_name || '').trim();
    const page = String(ad.page_name || '').trim();
    const dev = String(ad.developer || '').trim();
    const stem = deriveDeveloperStem(dev);
    const district = String(ad.district || '').trim();
    const zone = String(ad.zone || '').trim();
    const pageId = String(ad.page_id || '').trim();

    const projLabel = proj || page;
    if (projLabel) {
      const projKey = `${pageId}::${normalizeSearchText(projLabel)}`;
      let entry = projectMap.get(projKey);
      if (!entry) {
        entry = {
          kind: 'project',
          label: projLabel,
          projectName: projLabel,
          pageId,
          developer: dev,
          stem,
          district,
          zone,
          pageNames: new Set(),
          districts: new Set(),
          count: 0,
        };
        projectMap.set(projKey, entry);
      }
      entry.count += 1;
      if (page && page !== projLabel) entry.pageNames.add(page);
      if (district) {
        entry.districts.add(district);
        if (!entry.district) entry.district = district;
      }
      if (!entry.developer && dev) {
        entry.developer = dev;
        entry.stem = stem;
      }
      if (!entry.zone && zone) entry.zone = zone;
    }

    if (dev) {
      const devKey = normalizeSearchText(dev);
      let devEntry = devMap.get(devKey);
      if (!devEntry) {
        devEntry = {
          kind: 'developer',
          label: dev,
          developer: dev,
          stem,
          count: 0,
        };
        devMap.set(devKey, devEntry);
      }
      devEntry.count += 1;
    }
  }

  const catalog = [];
  const seenProjectLabels = new Set();

  for (const item of projectMap.values()) {
    const normLabel = normalizeSearchText(item.label);
    const strippedLabel = stripNormalizedPunctuation(normLabel);
    seenProjectLabels.add(normLabel);
    const aliases = buildCompositeAliases(
      { project_name: item.label, page_name: Array.from(item.pageNames)[0] || '' },
      item.stem,
    );
    const searchBlob = [
      item.label,
      item.developer,
      item.stem,
      ...aliases,
      ...item.pageNames,
      ...item.districts,
      item.zone,
    ]
      .filter(Boolean)
      .join(' ');
    const normSearch = normalizeSearchText(searchBlob);
    const strippedSearch = stripNormalizedPunctuation(normSearch);
    const subtitleParts = [];
    if (item.developer && (!item.stem || !item.label.includes(item.stem))) {
      subtitleParts.push(item.developer);
    }
    if (item.district) subtitleParts.push(item.district);

    catalog.push({
      kind: 'project',
      label: item.label,
      subtitle: subtitleParts.join(' · '),
      projectName: item.projectName,
      pageId: item.pageId,
      developer: item.developer,
      district: item.district,
      count: item.count,
      normLabel,
      strippedLabel,
      normSearch,
      strippedSearch,
    });
  }

  for (const devItem of devMap.values()) {
    const normLabel = normalizeSearchText(devItem.label);
    if (seenProjectLabels.has(normLabel)) continue;
    const strippedLabel = stripNormalizedPunctuation(normLabel);
    const searchBlob = [devItem.label, devItem.stem].filter(Boolean).join(' ');
    const normSearch = normalizeSearchText(searchBlob);
    const strippedSearch = stripNormalizedPunctuation(normSearch);

    catalog.push({
      kind: 'developer',
      label: devItem.label,
      subtitle: '建商／代銷',
      projectName: '',
      pageId: '',
      developer: devItem.developer,
      district: '',
      count: devItem.count,
      normLabel,
      strippedLabel,
      normSearch,
      strippedSearch,
    });
  }

  return catalog;
}

function getSearchSuggestions(catalog, rawQuery, limit = 8) {
  const maxItems = Number(limit);
  if (!Array.isArray(catalog) || catalog.length === 0 || !(maxItems > 0)) return [];
  const q = String(rawQuery || '').trim();
  if (!q) return [];
  if (parseDirectSearchIdentifiers(q).isDirectIdOrUrlLookup) return [];

  const normQ = normalizeSearchText(q);
  const strippedQ = stripNormalizedPunctuation(normQ);
  const tokenPairs = normQ
    .split(/\s+/)
    .filter(Boolean)
    .map((raw) => ({ raw, stripped: stripNormalizedPunctuation(raw) }));
  if (tokenPairs.length === 0) return [];

  const matches = [];
  for (const entry of catalog) {
    let matchedAll = true;
    for (let i = 0; i < tokenPairs.length; i += 1) {
      const tok = tokenPairs[i];
      if (
        !entry.normSearch.includes(tok.raw) &&
        !(tok.stripped.length > 0 && entry.strippedSearch.includes(tok.stripped))
      ) {
        matchedAll = false;
        break;
      }
    }
    if (!matchedAll) continue;

    let tier = 0;
    if (entry.normLabel === normQ || (strippedQ && entry.strippedLabel === strippedQ)) {
      tier = 3;
    } else if (
      entry.normLabel.startsWith(normQ) ||
      (strippedQ && entry.strippedLabel.startsWith(strippedQ))
    ) {
      tier = 2;
    } else if (
      entry.normLabel.includes(normQ) ||
      (strippedQ && entry.strippedLabel.includes(strippedQ))
    ) {
      tier = 1;
    }

    matches.push({ entry, tier });
  }

  matches.sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier;
    if (b.entry.count !== a.entry.count) return b.entry.count - a.entry.count;
    return a.entry.label < b.entry.label ? -1 : a.entry.label > b.entry.label ? 1 : 0;
  });

  return matches.slice(0, maxItems).map((m) => m.entry);
}

function sliceCardBatch(items, offset = 0, limit = LOAD_MORE_CARD_BATCH) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const start = Math.max(0, Number(offset) || 0);
  const count = Math.max(0, Number(limit) || 0);
  if (start >= items.length || count === 0) return [];
  return items.slice(start, start + count);
}

const HOUR_MS = 3600 * 1000;
const TODAY_WINDOW_MS = 24 * HOUR_MS;
const RECENT_3D_WINDOW_MS = 72 * HOUR_MS;
const FUTURE_TOLERANCE_MS = 6 * HOUR_MS;

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined) return NaN;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  const str = String(raw).trim();
  if (!str) return NaN;
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? ms : NaN;
}

function toNowMs(now = new Date()) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number') return now;
  if (typeof now === 'string') return Date.parse(now);
  return Date.now();
}

function getCachedAdTimestamps(ad) {
  if (!ad || typeof ad !== 'object') {
    return { firstSeenMs: NaN, firstSeenStr: '', observedMs: NaN };
  }
  const rawFirst = ad.first_seen_at || '';
  const rawStart = ad.start_date || '';
  const rawAudited = ad.audited_at || '';
  const cached = AD_TS_CACHE.get(ad);
  if (
    cached &&
    cached.rawFirst === rawFirst &&
    cached.rawStart === rawStart &&
    cached.rawAudited === rawAudited
  ) {
    return cached;
  }
  const firstSeenMs = parseTimestampMs(rawFirst);
  const firstSeenStr = typeof rawFirst === 'string' ? rawFirst : '';
  let observedMs = firstSeenMs;
  if (!Number.isFinite(observedMs)) {
    const startStr = typeof rawStart === 'string' ? rawStart.trim() : '';
    if (startStr) {
      const startIso = startStr.includes('T') ? startStr : `${startStr}T00:00:00+08:00`;
      observedMs = parseTimestampMs(startIso);
    }
    if (!Number.isFinite(observedMs)) {
      observedMs = parseTimestampMs(rawAudited);
    }
  }
  const entry = {
    rawFirst,
    rawStart,
    rawAudited,
    firstSeenMs,
    firstSeenStr,
    observedMs,
  };
  AD_TS_CACHE.set(ad, entry);
  return entry;
}

function getAdObservedTimestampMs(ad) {
  return getCachedAdTimestamps(ad).observedMs;
}

function getAdProjectKey(ad) {
  if (!ad || typeof ad !== 'object') return '::';
  return `${String(ad.page_id || '')}::${ad.project_name || ad.page_name || ''}`;
}

function buildFreshnessIndex(ads, now = new Date()) {
  void now;
  const projectEarliestMs = new Map();
  if (!Array.isArray(ads)) {
    return { projectEarliestMs };
  }
  for (const ad of ads) {
    if (!ad || typeof ad !== 'object') continue;
    const tsMs = getAdObservedTimestampMs(ad);
    if (!Number.isFinite(tsMs)) continue;
    const key = getAdProjectKey(ad);
    const prev = projectEarliestMs.get(key);
    if (prev === undefined || tsMs < prev) {
      projectEarliestMs.set(key, tsMs);
    }
  }
  return { projectEarliestMs };
}

function isWithinFreshWindow(tsMs, nowMs, maxAgeMs) {
  if (!Number.isFinite(tsMs) || !Number.isFinite(nowMs)) return false;
  const diff = nowMs - tsMs;
  return diff <= maxAgeMs && diff >= -FUTURE_TOLERANCE_MS;
}

function isAdNewToday(ad, now = new Date()) {
  const tsMs = getAdObservedTimestampMs(ad);
  const nowMs = toNowMs(now);
  return isWithinFreshWindow(tsMs, nowMs, TODAY_WINDOW_MS);
}

function isAdRecent3Days(ad, now = new Date()) {
  const tsMs = getAdObservedTimestampMs(ad);
  const nowMs = toNowMs(now);
  return isWithinFreshWindow(tsMs, nowMs, RECENT_3D_WINDOW_MS);
}

function isDebutProjectAd(ad, projectEarliestMs, now = new Date()) {
  if (!ad || typeof ad !== 'object') return false;
  const earliestMap =
    typeof projectEarliestMs?.get === 'function'
      ? projectEarliestMs
      : projectEarliestMs?.projectEarliestMs;
  const earliestMs = earliestMap?.get(getAdProjectKey(ad));
  const nowMs = toNowMs(now);
  return isWithinFreshWindow(earliestMs, nowMs, RECENT_3D_WINDOW_MS);
}

function computeTodayDiscoverySummary(ads, now = new Date(), freshnessIndex = null) {
  const { projectEarliestMs } = freshnessIndex || buildFreshnessIndex(ads, now);
  const nowMs = toNowMs(now);
  let today24hCount = 0;
  let recent3dCount = 0;
  let debutAdsCount = 0;
  const debutProjectMap = new Map();

  if (Array.isArray(ads)) {
    for (const ad of ads) {
      if (!ad || ad.status !== 'active') continue;
      const tsMs = getAdObservedTimestampMs(ad);
      if (isWithinFreshWindow(tsMs, nowMs, TODAY_WINDOW_MS)) {
        today24hCount += 1;
      }
      if (isWithinFreshWindow(tsMs, nowMs, RECENT_3D_WINDOW_MS)) {
        recent3dCount += 1;
      }
      const key = getAdProjectKey(ad);
      const earliestMs = projectEarliestMs.get(key);
      if (isWithinFreshWindow(earliestMs, nowMs, RECENT_3D_WINDOW_MS)) {
        debutAdsCount += 1;
        const existing = debutProjectMap.get(key);
        if (existing) {
          existing.adCount += 1;
          if (!existing.district && ad.district) {
            existing.district = ad.district;
          }
        } else {
          debutProjectMap.set(key, {
            projectName: ad.project_name || ad.page_name || '未命名建案',
            pageId: String(ad.page_id || ''),
            district: ad.district || '',
            adCount: 1,
            earliestMs,
          });
        }
      }
    }
  }

  const debutProjects = Array.from(debutProjectMap.values()).sort((a, b) => {
    if (b.earliestMs !== a.earliestMs) return b.earliestMs - a.earliestMs;
    if (b.adCount !== a.adCount) return b.adCount - a.adCount;
    return a.projectName < b.projectName ? -1 : a.projectName > b.projectName ? 1 : 0;
  });

  return {
    today24hCount,
    recent3dCount,
    debutAdsCount,
    debutProjects,
  };
}

function getFreshnessData(now = new Date()) {
  const adsRef = getAllAds();
  const nowMs = toNowMs(now);
  const cached = state.freshnessCache;
  if (
    cached &&
    cached.adsRef === adsRef &&
    cached.index &&
    cached.summary &&
    Math.abs(nowMs - cached.computedAtMs) < 30_000
  ) {
    return cached;
  }
  const index =
    cached && cached.adsRef === adsRef && cached.index
      ? cached.index
      : buildFreshnessIndex(adsRef, now);
  const summary = computeTodayDiscoverySummary(adsRef, now, index);
  state.freshnessCache = {
    adsRef,
    index,
    summary,
    computedAtMs: nowMs,
  };
  return state.freshnessCache;
}

function filterAdsList(
  ads,
  filters,
  {
    notes = {},
    favorites = {},
    ignoreStatus = false,
    ignoreNonSearchFilters = false,
    now = new Date(),
    projectEarliestMs = null,
  } = {},
) {
  const f = filters || {};
  const searchRaw = String(f.search || '').trim();
  const searchNorm = normalizeSearchText(searchRaw);
  const { extractedUrlPageId, extractedUrlAdId, extractedPureId, isDirectIdOrUrlLookup } =
    parseDirectSearchIdentifiers(searchRaw);
  const searchTokenPairs = searchNorm
    ? searchNorm
        .split(/\s+/)
        .filter(Boolean)
        .map((raw) => ({ raw, stripped: stripNormalizedPunctuation(raw) }))
    : [];

  let resolvedEarliestMs = projectEarliestMs;
  if (
    !ignoreNonSearchFilters &&
    !isDirectIdOrUrlLookup &&
    f.freshness === 'debut_project' &&
    !resolvedEarliestMs
  ) {
    resolvedEarliestMs = buildFreshnessIndex(ads, now).projectEarliestMs;
  }

  const list = (Array.isArray(ads) ? ads : []).filter((ad) => {
    if (!ignoreStatus && !isDirectIdOrUrlLookup) {
      if (f.status === 'active' && ad.status !== 'active') return false;
      if (f.status === 'ended' && ad.status !== 'ended') return false;
    }
    if (!ignoreNonSearchFilters && !isDirectIdOrUrlLookup) {
      if ((f.project || f.pageId) && !matchesProjectScope(ad, f.project, f.pageId)) {
        return false;
      }
      if (f.district && ad.district !== f.district) return false;
      if (f.platform && !(ad.platforms || []).includes(f.platform)) return false;
      if (f.appeal) {
        const appeals = [ad.primary_appeal, ...(ad.secondary_appeals || [])];
        if (!appeals.includes(f.appeal)) return false;
      }
      if (f.freshness) {
        if (f.freshness === 'today_24h' && !isAdNewToday(ad, now)) return false;
        else if (f.freshness === 'recent_3d' && !isAdRecent3Days(ad, now)) return false;
        else if (f.freshness === 'debut_project' && !isDebutProjectAd(ad, resolvedEarliestMs, now)) {
          return false;
        }
      }
      if (f.favoritesOnly && !favorites[ad.ad_archive_id]) return false;
    }

    if (searchNorm) {
      if (isDirectIdOrUrlLookup) {
        const pageStr = String(ad.page_id ?? '');
        const adStr = String(ad.ad_archive_id ?? '');
        const matchesPage =
          (extractedUrlPageId && pageStr === extractedUrlPageId) ||
          (extractedPureId && pageStr === extractedPureId);
        const matchesAd =
          (extractedUrlAdId && adStr === extractedUrlAdId) ||
          (extractedPureId && adStr === extractedPureId);
        if (!matchesPage && !matchesAd) return false;
      } else {
        const idx = getAdSearchIndex(ad);
        let allInAd = true;
        for (let i = 0; i < searchTokenPairs.length; i += 1) {
          const tok = searchTokenPairs[i];
          if (
            !idx.normHaystack.includes(tok.raw) &&
            !idx.compactHaystack.includes(tok.raw) &&
            !(tok.stripped.length > 0 && idx.strippedHaystack.includes(tok.stripped))
          ) {
            allInAd = false;
            break;
          }
        }
        if (!allInAd) {
          const rawNote = notes[ad.ad_archive_id];
          if (!rawNote) return false;
          const noteNorm = normalizeSearchText(rawNote);
          const noteCompact = noteNorm.replace(/\s+/g, '');
          const noteStripped = stripNormalizedPunctuation(noteNorm);
          for (let i = 0; i < searchTokenPairs.length; i += 1) {
            const tok = searchTokenPairs[i];
            const inAd =
              idx.normHaystack.includes(tok.raw) ||
              idx.compactHaystack.includes(tok.raw) ||
              (tok.stripped.length > 0 && idx.strippedHaystack.includes(tok.stripped));
            if (inAd) continue;
            const inNote =
              noteNorm.includes(tok.raw) ||
              noteCompact.includes(tok.raw) ||
              (tok.stripped.length > 0 && noteStripped.includes(tok.stripped));
            if (!inNote) return false;
          }
        }
      }
    }
    return true;
  });

  // Sort using fast string/numeric comparison instead of localeCompare
  list.sort((a, b) => {
    if (f.sort === 'longest') {
      return (Number(b.running_days) || 0) - (Number(a.running_days) || 0);
    }
    if (f.sort === 'variants') {
      return (Number(b.collation_count) || 1) - (Number(a.collation_count) || 1);
    }
    if (f.sort === 'updated') {
      const aSeen = String(a.last_seen_at || '');
      const bSeen = String(b.last_seen_at || '');
      return bSeen > aSeen ? 1 : bSeen < aSeen ? -1 : 0;
    }
    const aStart = String(a.start_date || '');
    const bStart = String(b.start_date || '');
    if (bStart !== aStart) return bStart > aStart ? 1 : -1;
    const aTs = getCachedAdTimestamps(a);
    const bTs = getCachedAdTimestamps(b);
    const aHasMs = Number.isFinite(aTs.firstSeenMs);
    const bHasMs = Number.isFinite(bTs.firstSeenMs);
    if (aHasMs && bHasMs) {
      if (bTs.firstSeenMs !== aTs.firstSeenMs) return bTs.firstSeenMs - aTs.firstSeenMs;
    } else if (aHasMs !== bHasMs) {
      return bHasMs ? 1 : -1;
    }
    return bTs.firstSeenStr > aTs.firstSeenStr ? 1 : bTs.firstSeenStr < aTs.firstSeenStr ? -1 : 0;
  });

  return list;
}

function getFilteredAds({ ignoreStatus = false, ignoreNonSearchFilters = false } = {}) {
  const { index } = getFreshnessData();
  return filterAdsList(getAllAds(), state.filters, {
    notes: state.userState.notes,
    favorites: state.userState.favorites,
    ignoreStatus,
    ignoreNonSearchFilters,
    projectEarliestMs: index?.projectEarliestMs || null,
  });
}

function findMatchingPendingPages(rawQuery, pendingPagesList = state.meta?.pending_pages || []) {
  const pendingPages = Array.isArray(pendingPagesList) ? pendingPagesList : [];
  const q = String(rawQuery || '').trim();
  if (!q || pendingPages.length === 0) return [];

  const { extractedUrlPageId, extractedPureId } = parseDirectSearchIdentifiers(q);
  const targetPageId = extractedUrlPageId || extractedPureId;
  if (targetPageId) {
    return pendingPages.filter((p) => String(p.page_id) === targetPageId);
  }

  const normQ = normalizeSearchText(q);
  const strippedQ = stripNormalizedPunctuation(normQ);
  const tokens = normQ.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  return pendingPages.filter((p) => {
    const nameNorm = normalizeSearchText(
      `${p.page_name || ''} ${p.project_name || ''} ${p.page_id || ''}`,
    );
    const nameStripped = stripNormalizedPunctuation(nameNorm);
    return (
      tokens.every((t) => {
        const st = stripNormalizedPunctuation(t);
        return nameNorm.includes(t) || (st.length > 0 && nameStripped.includes(st));
      }) ||
      (strippedQ.length >= 2 && nameStripped.includes(strippedQ))
    );
  });
}

/* --- Render System Status Bar & Audit Modal --- */
function renderStatusBar() {
  const meta = state.meta;
  document.getElementById('meta-last-updated').textContent = state.previewMode
    ? '範例預覽（非真實抓取）'
    : formatTaiwanTime(meta?.last_updated);
  document.getElementById('meta-pages-count').textContent = String(
    meta?.counts?.pages?.total_tracked ?? 0,
  );
  document.getElementById('meta-pending-count').textContent = String(
    meta?.counts?.pending_queue ?? 0,
  );
  document.getElementById('meta-storage-mode').textContent =
    meta?.media_storage_mode === 'r2' ? 'Cloudflare R2' : '本機 web/media/';
  document.getElementById('meta-gemini-model').textContent =
    meta?.gemini_models?.primary || 'gemini-3.5-flash-lite';

  document.getElementById('preview-banner').classList.toggle('hidden', !state.previewMode);

  const favCount = Object.values(state.userState.favorites).filter(Boolean).length;
  document.getElementById('favorites-count-badge').textContent = String(favCount);
  document
    .getElementById('btn-toggle-favorites')
    .classList.toggle('btn--fav-active', state.filters.favoritesOnly);
}

function renderAuditModalContent() {
  const m = state.meta;
  const audit = m?.audit_summary;
  const pages = m?.counts?.pages || {};
  const container = document.getElementById('audit-metrics');
  container.innerHTML = `
    <div class="mini-stat">
      <span class="mini-stat__label">內政部備查綁定率</span>
      <strong class="mini-stat__value">${audit ? `${audit.moi_bound} / ${audit.moi_total} (${audit.moi_coverage_pct}%)` : '尚未稽核'}</strong>
    </div>
    <div class="mini-stat">
      <span class="mini-stat__label">29 行政區覆蓋數</span>
      <strong class="mini-stat__value">${audit ? `${audit.districts_covered} / ${audit.districts_total} 區` : '0 / 29 區'}</strong>
    </div>
    <div class="mini-stat">
      <span class="mini-stat__label">資料完整性檢查</span>
      <strong class="mini-stat__value">${audit ? (audit.integrity_passed ? '✓ 100% 通過' : `✗ ${audit.integrity_issues} 項異常`) : '尚未稽核'}</strong>
    </div>
    <div class="mini-stat">
      <span class="mini-stat__label">台中建案專頁 (Layer 1)</span>
      <strong class="mini-stat__value">${pages.taichung_project ?? 0}</strong>
    </div>
    <div class="mini-stat">
      <span class="mini-stat__label">跨區建商 / 手動觀察</span>
      <strong class="mini-stat__value">${(pages.multi_city_developer ?? 0) + (pages.manual_watchlist ?? 0)}</strong>
    </div>
    <div class="mini-stat">
      <span class="mini-stat__label">終身排除廣告數</span>
      <strong class="mini-stat__value">${m?.counts?.rejected_ads_forever ?? 0}</strong>
    </div>
  `;
}

/* --- Render Project Deep-Link Banner --- */
function renderProjectBanner() {
  const banner = document.getElementById('project-banner');
  const { project, pageId } = state.filters;
  if (!project && !pageId) {
    banner.classList.add('hidden');
    return;
  }

  const projectAds = getAllAds().filter((ad) => matchesProjectScope(ad, project, pageId));
  const activeAds = projectAds.filter((a) => a.status === 'active');
  const endedAds = projectAds.filter((a) => a.status === 'ended');
  const totalVariants = projectAds.reduce(
    (sum, a) => sum + Math.max(1, Number(a.collation_count) || 1),
    0,
  );
  const longest = projectAds.reduce((max, a) => Math.max(max, Number(a.running_days) || 0), 0);
  const sample = projectAds[0];

  const displayName = project || sample?.project_name || sample?.page_name || `粉專 ${pageId}`;
  const effectivePageId = pageId || sample?.page_id || '';
  const metaLibUrl =
    sample?.page_library_url ||
    (effectivePageId
      ? `https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=TW&view_all_page_id=${encodeURIComponent(effectivePageId)}`
      : 'https://www.facebook.com/ads/library/?country=TW');

  document.getElementById('project-banner-title').textContent = displayName;
  document.getElementById('project-banner-meta').textContent = [
    sample?.developer ? `建商／代銷：${sample.developer}` : null,
    sample?.district ? `行政區：${sample.district}` : null,
    sample?.zone ? `重劃區：${sample.zone}` : null,
    effectivePageId ? `Page ID：${effectivePageId}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  document.getElementById('project-stat-active').textContent = `${activeAds.length} 組`;
  document.getElementById('project-stat-variants').textContent = `${totalVariants} 筆`;
  document.getElementById('project-stat-ended').textContent = `${endedAds.length} 組`;
  document.getElementById('project-stat-longest').textContent = `${longest} 天`;
  document.getElementById('project-banner-meta-link').href = metaLibUrl;

  banner.classList.remove('hidden');
}

/* --- Render Today New-Launch / Debut Discovery Summary Strip --- */
function renderFreshBanner() {
  const banner = document.getElementById('fresh-banner');
  if (!banner) return;

  const { project, pageId, freshness } = state.filters;
  if (project || pageId) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }

  const { summary } = getFreshnessData();
  const { today24hCount, recent3dCount, debutAdsCount, debutProjects } = summary;
  if (today24hCount === 0 && recent3dCount === 0 && debutAdsCount === 0) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }

  const topDebuts = debutProjects.slice(0, 6);
  const debutsHtml =
    topDebuts.length > 0
      ? `
        <div class="fresh-banner__debuts">
          <span class="fresh-banner__debuts-label">近 3 天首發建案：</span>
          <div class="fresh-banner__debut-pills">
            ${topDebuts
              .map((p) => {
                const projUrl = buildProjectShareUrl(p.projectName, p.pageId);
                const metaParts = [];
                if (p.district) metaParts.push(escapeHtml(p.district));
                metaParts.push(`${p.adCount} 組`);
                return `
                  <a
                    href="${escapeHtml(projUrl)}"
                    class="fresh-debut-pill js-project-link"
                    data-project="${escapeHtml(p.projectName)}"
                    data-page-id="${escapeHtml(p.pageId)}"
                  >
                    <span>${escapeHtml(p.projectName)}</span>
                    <span class="fresh-debut-pill__meta">${metaParts.join(' · ')}</span>
                  </a>
                `;
              })
              .join('')}
            ${
              debutProjects.length > topDebuts.length
                ? `<span class="fresh-debut-more">…等共 ${debutProjects.length} 案</span>`
                : ''
            }
          </div>
        </div>
      `
      : '';

  banner.innerHTML = `
    <div class="fresh-banner__head">
      <div class="fresh-banner__title-wrap">
        <span class="fresh-banner__kicker">TODAY DISCOVERY · 即時新案脈動</span>
        <h2 class="fresh-banner__title">今日新上線與全新首發建案摘要</h2>
      </div>
      <div class="fresh-banner__stats">
        <button
          type="button"
          class="fresh-stat-btn${freshness === 'today_24h' ? ' is-active' : ''}${today24hCount === 0 ? ' is-zero' : ''}"
          data-fresh-stat="today_24h"
          aria-pressed="${freshness === 'today_24h' ? 'true' : 'false'}"
        >
          <span class="fresh-stat-btn__label">今日新上線 (24h)</span>
          <strong class="fresh-stat-btn__val">${today24hCount} 組</strong>
        </button>
        <button
          type="button"
          class="fresh-stat-btn${freshness === 'recent_3d' ? ' is-active' : ''}${recent3dCount === 0 ? ' is-zero' : ''}"
          data-fresh-stat="recent_3d"
          aria-pressed="${freshness === 'recent_3d' ? 'true' : 'false'}"
        >
          <span class="fresh-stat-btn__label">近 3 天新案</span>
          <strong class="fresh-stat-btn__val">${recent3dCount} 組</strong>
        </button>
        <button
          type="button"
          class="fresh-stat-btn fresh-stat-btn--debut${freshness === 'debut_project' ? ' is-active' : ''}${debutAdsCount === 0 ? ' is-zero' : ''}"
          data-fresh-stat="debut_project"
          aria-pressed="${freshness === 'debut_project' ? 'true' : 'false'}"
        >
          <span class="fresh-stat-btn__label">🆕 全新首發建案</span>
          <strong class="fresh-stat-btn__val">${debutProjects.length} 案 · ${debutAdsCount} 組</strong>
        </button>
      </div>
    </div>
    ${debutsHtml}
  `;
  banner.classList.remove('hidden');
}

/* --- Render Overview KPIs --- */
function renderKpis() {
  const all = getAllAds();
  if (state.lastKpiAdsRef === all) return;
  state.lastKpiAdsRef = all;

  let activeCount = 0;
  let endedCount = 0;
  let variants = 0;
  let totalActiveDays = 0;
  const projectKeys = new Set();
  const activeDistricts = new Set();

  for (const a of all) {
    projectKeys.add(`${a.page_id}::${a.project_name || a.page_name}`);
    if (a.status === 'active') {
      activeCount += 1;
      variants += Math.max(1, Number(a.collation_count) || 1);
      totalActiveDays += Number(a.running_days) || 1;
      if (TAICHUNG_DISTRICTS.includes(a.district)) {
        activeDistricts.add(a.district);
      }
    } else if (a.status === 'ended') {
      endedCount += 1;
    }
  }

  const avgDays = activeCount > 0 ? Math.round(totalActiveDays / activeCount) : 0;

  document.getElementById('val-kpi-active').textContent = String(activeCount);
  document.getElementById('val-kpi-variants').textContent = String(variants);
  document.getElementById('val-kpi-projects').textContent = String(projectKeys.size);
  document.getElementById('val-kpi-districts').textContent = `${activeDistricts.size} / 29`;
  document.getElementById('val-kpi-ended').textContent = String(endedCount);
  document.getElementById('val-kpi-avg-days').textContent = `${avgDays} 天`;
}

/* --- Render Interactive Linked Charts --- */
function getChartAggregation(adsRef, status) {
  if (
    state.chartCache.adsRef === adsRef &&
    state.chartCache.status === status &&
    state.chartCache.data
  ) {
    return state.chartCache.data;
  }

  let baseCount = 0;
  const appealCounts = new Map();
  const distCounts = new Map();
  const platCounts = new Map();
  let totalMentions = 0;
  const top5 = [];

  for (const ad of adsRef) {
    if (status === 'active' && ad.status !== 'active') continue;
    if (status === 'ended' && ad.status !== 'ended') continue;
    baseCount += 1;

    const appeals = new Set([ad.primary_appeal, ...(ad.secondary_appeals || [])].filter(Boolean));
    for (const ap of appeals) {
      appealCounts.set(ap, (appealCounts.get(ap) || 0) + 1);
    }

    if (ad.district) {
      distCounts.set(ad.district, (distCounts.get(ad.district) || 0) + 1);
    }

    for (const p of ad.platforms || []) {
      platCounts.set(p, (platCounts.get(p) || 0) + 1);
      totalMentions += 1;
    }

    const days = Number(ad.running_days) || 0;
    if (top5.length < 5 || days > (Number(top5[top5.length - 1].running_days) || 0)) {
      top5.push(ad);
      for (let i = top5.length - 1; i > 0; i -= 1) {
        if ((Number(top5[i].running_days) || 0) > (Number(top5[i - 1].running_days) || 0)) {
          const tmp = top5[i];
          top5[i] = top5[i - 1];
          top5[i - 1] = tmp;
        } else {
          break;
        }
      }
      if (top5.length > 5) top5.pop();
    }
  }

  const appealEntries = Array.from(appealCounts.entries())
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      const idxA = APPEAL_CATEGORIES.indexOf(a[0]);
      const idxB = APPEAL_CATEGORIES.indexOf(b[0]);
      return (idxA === -1 ? 999 : idxA) - (idxB === -1 ? 999 : idxB);
    })
    .slice(0, 11);

  const distEntries = Array.from(distCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);

  const platEntries = Array.from(platCounts.entries()).sort((a, b) => b[1] - a[1]);

  const data = {
    baseCount,
    appealEntries,
    distEntries,
    districtCount: distCounts.size,
    platEntries,
    totalMentions,
    top5,
  };
  state.chartCache = { adsRef, status, data };
  return data;
}

function renderCharts() {
  const {
    baseCount,
    appealEntries,
    distEntries,
    districtCount,
    platEntries,
    totalMentions,
    top5,
  } = getChartAggregation(getAllAds(), state.filters.status);

  // 1. Appeals Distribution Chart
  const maxAppeal = appealEntries[0]?.[1] || 1;
  document.getElementById('badge-appeal-total').textContent = `${baseCount} 筆`;
  const appealEl = document.getElementById('chart-appeals');

  if (appealEntries.length === 0) {
    appealEl.innerHTML = '<p class="chart-empty">目前狀態尚無訴求分佈資料</p>';
  } else {
    appealEl.innerHTML = appealEntries
      .map(([name, count]) => {
        const pct = Math.max(6, Math.round((count / maxAppeal) * 100));
        const selected = state.filters.appeal === name ? ' is-selected' : '';
        return `
          <button type="button" class="bar-row${selected}" data-chart-appeal="${escapeHtml(name)}">
            <span class="bar-row__label">${escapeHtml(name)}</span>
            <span class="bar-row__track"><span class="bar-row__fill" style="width:${pct}%"></span></span>
            <span class="bar-row__count">${count}</span>
          </button>
        `;
      })
      .join('');
  }

  // 2. Taichung District Distribution Chart
  const maxDist = distEntries[0]?.[1] || 1;
  document.getElementById('badge-district-total').textContent = `${districtCount} 區`;
  const distEl = document.getElementById('chart-districts');

  if (distEntries.length === 0) {
    distEl.innerHTML = '<p class="chart-empty">目前狀態尚無行政區分佈資料</p>';
  } else {
    distEl.innerHTML = distEntries
      .map(([name, count]) => {
        const pct = Math.max(6, Math.round((count / maxDist) * 100));
        const selected = state.filters.district === name ? ' is-selected' : '';
        return `
          <button type="button" class="bar-row${selected}" data-chart-district="${escapeHtml(name)}">
            <span class="bar-row__label">${escapeHtml(name)}</span>
            <span class="bar-row__track"><span class="bar-row__fill bar-row__fill--teal" style="width:${pct}%"></span></span>
            <span class="bar-row__count">${count}</span>
          </button>
        `;
      })
      .join('');
  }

  // 3. Platform Distribution
  const platEl = document.getElementById('chart-platforms');

  if (platEntries.length === 0) {
    platEl.innerHTML = '<p class="chart-empty">目前狀態尚無平台分佈資料</p>';
  } else {
    const stackHtml = platEntries
      .map(([key, count]) => {
        const pct = ((count / Math.max(1, totalMentions)) * 100).toFixed(1);
        const color = PLATFORM_META[key]?.color || '#6E7B8B';
        return `<span class="platform-stack__seg" style="width:${pct}%;background:${color}" title="${escapeHtml(PLATFORM_META[key]?.label || key)} ${count}"></span>`;
      })
      .join('');

    const pillsHtml = platEntries
      .map(([key, count]) => {
        const meta = PLATFORM_META[key] || { label: key, color: '#6E7B8B' };
        const selected = state.filters.platform === key ? ' is-selected' : '';
        return `
          <button type="button" class="platform-pill${selected}" data-chart-platform="${escapeHtml(key)}">
            <span class="platform-pill__name">
              <span class="platform-dot" style="background:${meta.color}"></span>
              ${escapeHtml(meta.label)}
            </span>
            <span class="platform-pill__val">${count}</span>
          </button>
        `;
      })
      .join('');

    platEl.innerHTML = `
      <div class="platform-stack">${stackHtml}</div>
      <div class="platform-pills">${pillsHtml}</div>
    `;
  }

  // 4. Evergreen Top 5
  const topEl = document.getElementById('chart-evergreen');

  if (top5.length === 0) {
    topEl.innerHTML = '<li class="chart-empty">目前狀態尚無長青素材排行</li>';
  } else {
    topEl.innerHTML = top5
      .map((ad, idx) => {
        const projName = ad.project_name || ad.page_name || '未命名建案';
        const projUrl = buildProjectShareUrl(projName, ad.page_id);
        return `
          <li class="top-item">
            <div class="top-item__left">
              <span class="top-rank">${idx + 1}</span>
              <div class="top-item__meta">
                <a
                  href="${escapeHtml(projUrl)}"
                  class="top-item__project js-project-link"
                  data-project="${escapeHtml(projName)}"
                  data-page-id="${escapeHtml(ad.page_id || '')}"
                >${escapeHtml(projName)}</a>
                <span class="top-item__sub">${escapeHtml(ad.district || '')} · ${escapeHtml(ad.primary_appeal || '')} · 多版本 ×${Math.max(1, Number(ad.collation_count) || 1)}</span>
              </div>
            </div>
            <div class="top-item__right">
              <span class="days-pill">${Number(ad.running_days) || 1} 天</span>
              <button type="button" class="btn btn--ghost-xs js-open-modal" data-ad-id="${escapeHtml(ad.ad_archive_id)}" style="background:#efece4;color:#171c22;border-color:rgba(23,28,34,.12)">詳情</button>
            </div>
          </li>
        `;
      })
      .join('');
  }
}

/* --- Render Filter Chips --- */
function renderFilterChips(filteredCount) {
  document.getElementById('result-count').textContent = `共 ${filteredCount} 組素材`;
  const chips = [];
  const f = state.filters;
  if (f.project || f.pageId) chips.push({ key: 'project', label: `建案：${f.project || f.pageId}` });
  if (f.freshness) {
    chips.push({ key: 'freshness', label: `新案：${FRESHNESS_LABELS[f.freshness] || f.freshness}` });
  }
  if (f.district) chips.push({ key: 'district', label: `行政區：${f.district}` });
  if (f.platform) chips.push({ key: 'platform', label: `平台：${PLATFORM_META[f.platform]?.label || f.platform}` });
  if (f.appeal) chips.push({ key: 'appeal', label: `訴求：${f.appeal}` });
  if (f.favoritesOnly) chips.push({ key: 'favoritesOnly', label: '僅顯示我的收藏' });
  if (f.search.trim()) chips.push({ key: 'search', label: `關鍵字：${f.search.trim()}` });

  document.getElementById('filter-chips').innerHTML = chips
    .map(
      (c) =>
        `<button type="button" class="filter-chip" data-clear-chip="${escapeHtml(c.key)}">${escapeHtml(c.label)} ✕</button>`,
    )
    .join('');
}

let searchController = null;
let loadMoreObserver = null;

function hideSearchSuggestions() {
  state.activeSuggestIndex = -1;
  state.currentSuggestions = [];
  const menu = document.getElementById('search-suggest-menu');
  const input = document.getElementById('filter-search');
  if (menu) {
    menu.classList.add('hidden');
    menu.classList.remove('is-above');
    menu.style.maxHeight = '';
    menu.innerHTML = '';
  }
  if (input) {
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }
}

function updateActiveSuggestionHighlight(nextIdx) {
  const menu = document.getElementById('search-suggest-menu');
  const input = document.getElementById('filter-search');
  const total = state.currentSuggestions.length;
  if (!menu || !input || total === 0) return;

  const wrapped = ((nextIdx % total) + total) % total;
  state.activeSuggestIndex = wrapped;

  const items = menu.querySelectorAll('.search-suggest__item');
  items.forEach((el, i) => {
    const active = i === wrapped;
    el.classList.toggle('is-active', active);
    el.setAttribute('aria-selected', active ? 'true' : 'false');
    if (active) {
      input.setAttribute('aria-activedescendant', el.id);
      el.scrollIntoView({ block: 'nearest' });
    }
  });
}

function renderSearchSuggestionPopover(queryOverride) {
  const menu = document.getElementById('search-suggest-menu');
  const input = document.getElementById('filter-search');
  if (!menu || !input) return;

  if (!state.isSearchFocused || searchController?.isComposing()) {
    hideSearchSuggestions();
    return;
  }

  const rawQuery = queryOverride !== undefined ? queryOverride : input.value;
  const items = getSearchSuggestions(state.suggestionCatalog, rawQuery, 8);
  state.currentSuggestions = items;
  state.activeSuggestIndex = -1;

  if (items.length === 0) {
    menu.classList.add('hidden');
    menu.classList.remove('is-above');
    menu.style.maxHeight = '';
    menu.innerHTML = '';
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    return;
  }

  menu.innerHTML = items
    .map((item, idx) => {
      const badgeText = item.kind === 'developer' ? '建商' : '建案';
      const badgeClass =
        item.kind === 'project'
          ? 'search-suggest__badge search-suggest__badge--project'
          : 'search-suggest__badge';
      const subText = item.subtitle ? `${item.subtitle} · ${item.count} 筆` : `${item.count} 筆`;
      return `
        <button
          type="button"
          role="option"
          id="search-suggest-opt-${idx}"
          aria-selected="false"
          class="search-suggest__item"
          data-suggest-idx="${idx}"
        >
          <span class="search-suggest__main">
            <span class="search-suggest__label">${escapeHtml(item.label)}</span>
            <span class="${badgeClass}">${escapeHtml(badgeText)}</span>
          </span>
          <span class="search-suggest__sub">${escapeHtml(subText)}</span>
        </button>
      `;
    })
    .join('');

  if (typeof input.getBoundingClientRect === 'function' && typeof window !== 'undefined') {
    const rect = input.getBoundingClientRect();
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - 12);
    const spaceAbove = Math.max(0, rect.top - 12);
    const openAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
    const avail = openAbove ? spaceAbove : spaceBelow;
    menu.classList.toggle('is-above', openAbove);
    menu.style.maxHeight = `${Math.max(120, Math.min(280, Math.floor(avail)))}px`;
  }

  menu.classList.remove('hidden');
  input.setAttribute('aria-expanded', 'true');
  input.removeAttribute('aria-activedescendant');
}

function selectSearchSuggestion(idx) {
  const entry = state.currentSuggestions[idx];
  const input = document.getElementById('filter-search');
  if (!entry || !input) return;
  input.value = entry.label;
  hideSearchSuggestions();
  if (searchController) {
    searchController.commitNow(entry.label, { force: true });
  } else {
    state.filters.search = entry.label;
    renderCards();
  }
}

function renderSearchProjectHits(filtered) {
  const box = document.getElementById('search-project-hits');
  if (!box) return;
  const rawSearch = state.filters.search.trim();
  if (!rawSearch || !Array.isArray(filtered) || filtered.length === 0) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }

  const byProj = new Map();
  for (const ad of filtered) {
    const projectName = ad.project_name || ad.page_name || '未命名建案';
    const pageId = String(ad.page_id || '');
    const key = `${pageId}::${projectName}`;
    const existing = byProj.get(key);
    if (existing) {
      existing.count += 1;
      if (!existing.district && ad.district) existing.district = ad.district;
    } else {
      byProj.set(key, {
        projectName,
        pageId,
        district: ad.district || '',
        count: 1,
      });
    }
  }

  const topHits = Array.from(byProj.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);

  if (topHits.length === 0) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }

  box.innerHTML =
    '<span class="search-project-hits__label">符合建案快速切換：</span>' +
    topHits
      .map(
        (h) =>
          `<button type="button" class="project-hit-pill js-project-link" data-project="${escapeHtml(h.projectName)}" data-page-id="${escapeHtml(h.pageId)}">` +
          `<span>${escapeHtml(h.projectName)}</span>` +
          `<span class="project-hit-pill__meta">${h.district ? `${escapeHtml(h.district)} · ` : ''}${h.count} 組</span>` +
          '</button>',
      )
      .join('');
  box.classList.remove('hidden');
}

/* --- Render Creative Cards Grid (Progressive Batching + Single-Card Patchers) --- */
function hasActiveNonSearchFiltersOrStatus(f = state.filters) {
  return Boolean(
    f.status !== 'all' ||
      f.project ||
      f.pageId ||
      f.district ||
      f.platform ||
      f.appeal ||
      f.freshness ||
      f.favoritesOnly,
  );
}

function renderSingleCardHtml(ad) {
  const id = ad.ad_archive_id;
  const projName = ad.project_name || ad.page_name || '未命名建案';
  const projUrl = buildProjectShareUrl(projName, ad.page_id);
  const isFav = Boolean(state.userState.favorites[id]);
  const note = state.userState.notes[id] || '';
  const images = Array.isArray(ad.images) ? ad.images : [];
  const slideIdx = Math.min(state.cardSlides.get(id) || 0, Math.max(0, images.length - 1));
  const collation = Math.max(1, Number(ad.collation_count) || 1);

  let mediaHtml = '';
  if (ad.media_type === 'video' || ad.video_url || ad.video_poster_url) {
    const poster = ad.video_poster_url || images[0] || '';
    mediaHtml = `
      ${
        poster
          ? `<img class="media-img" src="${escapeHtml(poster)}" alt="${escapeHtml(projName)} 影片封面" loading="lazy" decoding="async" />`
          : `<div class="media-placeholder">影片素材</div>`
      }
      <button
        type="button"
        class="video-lazy-overlay js-play-lazy-video"
        data-ad-id="${escapeHtml(id)}"
        data-video-url="${escapeHtml(ad.video_url || '')}"
        data-poster-url="${escapeHtml(poster)}"
        aria-label="點擊載入並播放影片"
      >
        <span class="video-play-circle">▶</span>
        <span class="video-lazy-label">${ad.video_url ? '點擊載入影片（滑頁 0 流量）' : '點擊檢視影片詳情'}</span>
      </button>
    `;
  } else if (images.length > 0) {
    mediaHtml = `
      <img
        class="media-img js-open-modal"
        data-ad-id="${escapeHtml(id)}"
        src="${escapeHtml(images[slideIdx])}"
        alt="${escapeHtml(projName)} 廣告素材"
        loading="lazy"
        decoding="async"
      />
      ${
        images.length > 1
          ? `<div class="carousel-controls">
              <button type="button" class="carousel-btn js-card-slide" data-ad-id="${escapeHtml(id)}" data-dir="-1" aria-label="上一張">‹</button>
              <span>${slideIdx + 1}/${images.length}</span>
              <button type="button" class="carousel-btn js-card-slide" data-ad-id="${escapeHtml(id)}" data-dir="1" aria-label="下一張">›</button>
            </div>`
          : ''
      }
    `;
  } else {
    mediaHtml = `<div class="media-placeholder js-open-modal" data-ad-id="${escapeHtml(id)}">無圖片預覽 · 點擊查看完整文案</div>`;
  }

  const statusBadge =
    ad.status === 'ended'
      ? '<span class="status-badge-float status-badge-float--ended">已下架</span>'
      : '<span class="status-badge-float status-badge-float--active">投放中</span>';

  const { index: freshnessIndex } = getFreshnessData();
  const projectEarliestMs = freshnessIndex?.projectEarliestMs;
  let freshBadge = '';
  if (ad.status === 'active') {
    if (isDebutProjectAd(ad, projectEarliestMs)) {
      freshBadge = '<span class="fresh-badge-float fresh-badge-float--debut">NEW 新案</span>';
    } else if (isAdNewToday(ad)) {
      freshBadge = '<span class="fresh-badge-float fresh-badge-float--today">今日上線</span>';
    }
  }

  const platformText = (ad.platforms || [])
    .map((p) => PLATFORM_META[p]?.label || p)
    .join(' / ');

  return `
    <article class="ad-card" data-card-id="${escapeHtml(id)}">
      <div class="ad-card__head">
        <div>
          <a
            href="${escapeHtml(projUrl)}"
            class="ad-card__project js-project-link"
            data-project="${escapeHtml(projName)}"
            data-page-id="${escapeHtml(ad.page_id || '')}"
          >${escapeHtml(projName)}</a>
          <p class="ad-card__sub">${escapeHtml(ad.developer || ad.page_name || '')}${ad.zone ? ` · ${escapeHtml(ad.zone)}` : ''}</p>
        </div>
        <button
          type="button"
          class="fav-icon-btn js-toggle-fav${isFav ? ' is-fav' : ''}"
          data-ad-id="${escapeHtml(id)}"
          title="${isFav ? '取消收藏' : '加入收藏'}"
          aria-label="${isFav ? '取消收藏' : '加入收藏'}"
        >${isFav ? '★' : '☆'}</button>
      </div>

      <div class="ad-card__media">
        ${mediaHtml}
        <div class="card-float-left">
          ${statusBadge}
          ${freshBadge}
        </div>
        ${collation > 1 ? `<span class="variant-badge-float">多版本 ×${collation}</span>` : ''}
      </div>

      <div class="ad-card__body">
        <div class="tag-row">
          ${ad.district ? `<span class="tag tag--district">${escapeHtml(ad.district)}</span>` : ''}
          ${ad.primary_appeal ? `<span class="tag tag--appeal">${escapeHtml(ad.primary_appeal)}</span>` : ''}
          ${(ad.secondary_appeals || []).map((ap) => `<span class="tag">${escapeHtml(ap)}</span>`).join('')}
          ${(ad.room_types || []).map((r) => `<span class="tag">${escapeHtml(r)}</span>`).join('')}
          ${ad.price_highlight ? `<span class="tag tag--price">${escapeHtml(ad.price_highlight)}</span>` : ''}
        </div>

        ${(() => {
          const bodyText = String(ad.body || '').trim();
          const titleText = String(ad.link_title || '').trim();
          if (!bodyText && !titleText) return '';
          const isExpanded = state.expandedCopyIds.has(id);
          const lineCount = bodyText ? bodyText.split(/\r?\n/).length : 0;
          const needsToggle =
            bodyText.length > 60 || lineCount > 2 || (Boolean(titleText) && Boolean(bodyText));
          return `
            <div class="ad-card__copy-wrap">
              ${titleText && (isExpanded || !bodyText) ? `<p class="ad-card__copy-headline">${escapeHtml(titleText)}</p>` : ''}
              ${bodyText ? `<p class="ad-card__copy${isExpanded ? ' is-expanded' : ''}">${escapeHtml(bodyText)}</p>` : ''}
              ${
                needsToggle
                  ? `<button
                      type="button"
                      class="copy-toggle-btn js-toggle-copy"
                      data-ad-id="${escapeHtml(id)}"
                      aria-expanded="${isExpanded ? 'true' : 'false'}"
                    >${isExpanded ? '收合內文 ▴' : '展開完整內文 ▾'}</button>`
                  : ''
              }
            </div>
          `;
        })()}
        ${note ? `<div class="ad-card__note-preview">筆記：${escapeHtml(note)}</div>` : ''}

        <div class="ad-card__foot">
          <span class="ad-card__metrics">${escapeHtml(ad.start_date || '—')} · ${Number(ad.running_days) || 1} 天 · ${escapeHtml(platformText || 'Meta')}</span>
          <div class="ad-card__actions">
            <button type="button" class="btn btn--outline btn--sm js-open-modal" data-ad-id="${escapeHtml(id)}">詳情</button>
          </div>
        </div>
      </div>
    </article>
  `;
}

function updateLoadMoreControls() {
  const bar = document.getElementById('cards-load-more');
  const statusEl = document.getElementById('cards-load-more-status');
  const btnEl = document.getElementById('btn-load-more-cards');
  if (!bar) return;

  const total = state.filteredAds.length;
  const rendered = state.renderedCardCount;
  const remaining = Math.max(0, total - rendered);

  if (total === 0 || remaining === 0) {
    bar.classList.add('hidden');
    loadMoreObserver?.unobserve(bar);
    return;
  }

  if (statusEl) {
    statusEl.textContent = `已顯示 ${rendered} / ${total} 組素材（向下捲動自動載入）`;
  }
  if (btnEl) {
    btnEl.textContent = `載入更多（剩餘 ${remaining} 組）`;
  }
  bar.classList.remove('hidden');

  if (loadMoreObserver) {
    loadMoreObserver.unobserve(bar);
    loadMoreObserver.observe(bar);
  }
}

function appendNextCardBatch(batchSize = LOAD_MORE_CARD_BATCH) {
  const grid = document.getElementById('cards-grid');
  if (!grid) return;
  const batch = sliceCardBatch(state.filteredAds, state.renderedCardCount, batchSize);
  if (batch.length > 0) {
    grid.insertAdjacentHTML('beforeend', batch.map(renderSingleCardHtml).join(''));
    state.renderedCardCount += batch.length;
  }
  updateLoadMoreControls();
}

function findCardElementByAdId(adId) {
  const grid = document.getElementById('cards-grid');
  if (!grid || !adId) return null;
  const targetId = String(adId);
  for (const el of grid.children) {
    if (el.dataset?.cardId === targetId) {
      return el;
    }
  }
  return null;
}

function updateCardFavInDom(adId) {
  const card = findCardElementByAdId(adId);
  if (!card) return;
  const favBtn = card.querySelector('.js-toggle-fav');
  if (!favBtn) return;
  const isFav = Boolean(state.userState.favorites[adId]);
  favBtn.classList.toggle('is-fav', isFav);
  favBtn.textContent = isFav ? '★' : '☆';
  const label = isFav ? '取消收藏' : '加入收藏';
  favBtn.title = label;
  favBtn.setAttribute('aria-label', label);
}

function updateCardSlideInDom(adId) {
  const card = findCardElementByAdId(adId);
  if (!card) return;
  const ad = getAdById(adId);
  const images = Array.isArray(ad?.images) ? ad.images : [];
  if (images.length === 0) return;
  const slideIdx = Math.min(state.cardSlides.get(adId) || 0, images.length - 1);
  const img = card.querySelector('.media-img');
  if (img) img.src = images[slideIdx];
  const counter = card.querySelector('.carousel-controls span');
  if (counter) counter.textContent = `${slideIdx + 1}/${images.length}`;
}

function updateCardNoteInDom(adId) {
  const card = findCardElementByAdId(adId);
  if (!card) return;
  const bodyEl = card.querySelector('.ad-card__body');
  if (!bodyEl) return;
  const existingNoteEl = bodyEl.querySelector('.ad-card__note-preview');
  const note = state.userState.notes[adId] || '';
  if (note) {
    if (existingNoteEl) {
      existingNoteEl.textContent = `筆記：${note}`;
    } else {
      const noteEl = document.createElement('div');
      noteEl.className = 'ad-card__note-preview';
      noteEl.textContent = `筆記：${note}`;
      const footEl = bodyEl.querySelector('.ad-card__foot');
      if (footEl) {
        bodyEl.insertBefore(noteEl, footEl);
      } else {
        bodyEl.appendChild(noteEl);
      }
    }
  } else if (existingNoteEl) {
    existingNoteEl.remove();
  }
}

function renderCards() {
  const filtered = getFilteredAds();
  renderFilterChips(filtered.length);
  renderSearchProjectHits(filtered);

  const grid = document.getElementById('cards-grid');
  const emptyEl = document.getElementById('empty-state');
  const emptyTitle = document.getElementById('empty-state-title');
  const emptyDesc = document.getElementById('empty-state-desc');
  const emptyCmds = document.getElementById('empty-state-commands');
  const pendingNoticeEl = document.getElementById('empty-state-pending-notice');
  const btnRelaxFilters = document.getElementById('btn-relax-filters');
  const btnLoadPreview = document.getElementById('btn-load-preview');
  const btnEmptyReset = document.getElementById('btn-empty-reset');

  if (pendingNoticeEl) {
    pendingNoticeEl.classList.add('hidden');
    pendingNoticeEl.innerHTML = '';
  }
  if (btnRelaxFilters) {
    btnRelaxFilters.classList.add('hidden');
  }

  if (filtered.length === 0) {
    state.filteredAds = [];
    state.renderedCardCount = 0;
    grid.innerHTML = '';
    updateLoadMoreControls();
    emptyEl.classList.remove('hidden');

    const hasRealData = getAllAds().length > 0;
    if (!hasRealData && !state.previewMode) {
      emptyTitle.textContent = '尚無已審核的台中新建案廣告資料';
      emptyDesc.innerHTML =
        '本儀表板嚴格遵守「未經 Gemini 多模態審核絕不寫入 <code>web/data/ads.json</code>」原則。請先於本機執行爬蟲並推送資料，或先點選下方按鈕以離線範例資料預覽完整互動介面。';
      emptyCmds.classList.remove('hidden');
      btnLoadPreview.classList.remove('hidden');
      btnEmptyReset.classList.add('hidden');
    } else {
      const rawSearch = state.filters.search.trim();
      const relaxedMatches =
        rawSearch && hasActiveNonSearchFiltersOrStatus()
          ? getFilteredAds({ ignoreStatus: true, ignoreNonSearchFilters: true })
          : [];
      const pendingHits = rawSearch ? findMatchingPendingPages(rawSearch) : [];

      emptyTitle.textContent = '找不到符合目前篩選條件的廣告素材';
      emptyDesc.textContent = '請嘗試調整搜尋關鍵字、行政區、訴求或切換投放狀態。';

      if (relaxedMatches.length > 0 && btnRelaxFilters) {
        btnRelaxFilters.textContent = `放寬其他篩選，查看找到的 ${relaxedMatches.length} 組素材`;
        btnRelaxFilters.classList.remove('hidden');
        emptyDesc.textContent =
          '目前其他篩選條件（投放狀態／行政區／訴求／平台）隱藏了符合此搜尋的素材，點擊下方即可查看全部結果。';
      }

      if (pendingHits.length > 0 && pendingNoticeEl) {
        const listHtml = pendingHits
          .slice(0, 5)
          .map((p) => {
            const label =
              p.project_name && p.page_name && p.project_name !== p.page_name
                ? `${p.project_name}（${p.page_name}）`
                : p.project_name || p.page_name || p.page_id;
            return `<li><strong>${escapeHtml(label)}</strong> · Page ID <code>${escapeHtml(p.page_id)}</code> · 待審 <strong>${Number(p.count) || 0}</strong> 筆</li>`;
          })
          .join('');
        pendingNoticeEl.innerHTML = `
          <p class="empty-state__pending-title">此建案／粉專已由爬蟲抓回，目前正排隊於 <code>data/pending.json</code> 等待 Gemini 多模態審核：</p>
          <ul class="empty-state__pending-list">${listHtml}</ul>
          <p class="empty-state__pending-cmd">請於本機執行 <code>GEMINI_MAX_PER_RUN=600 npm run audit-ai</code> 即可審核並發布至儀表板。</p>
        `;
        pendingNoticeEl.classList.remove('hidden');
        if (relaxedMatches.length === 0) {
          emptyTitle.textContent = '此建案目前正在待審佇列中（尚未正式發布）';
        }
      } else if (rawSearch && relaxedMatches.length === 0) {
        emptyDesc.innerHTML =
          '請嘗試調整關鍵字或貼上 Meta 廣告檔案庫網址；若為尚未追蹤之台中建案粉專，可於本機執行 <code>npm run add-page -- "&lt;Meta網址&gt;" --category taichung_project</code> 加入追蹤。';
      }

      emptyCmds.classList.add('hidden');
      btnLoadPreview.classList.add('hidden');
      btnEmptyReset.classList.remove('hidden');
    }
    return;
  }

  emptyEl.classList.add('hidden');
  state.filteredAds = filtered;
  state.renderedCardCount = 0;
  grid.innerHTML = '';
  appendNextCardBatch(INITIAL_CARD_BATCH);
}

/* --- Detail Modal --- */
function openDetailModal(adId) {
  const ad = getAdById(adId);
  if (!ad) return;
  state.modalAdId = adId;
  state.modalSlideIndex = state.cardSlides.get(adId) || 0;
  renderModalContent(ad);
  document.getElementById('detail-modal').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

let noteSaveTimer = null;
function scheduleSaveUserState(delayMs = 150) {
  if (noteSaveTimer !== null) clearTimeout(noteSaveTimer);
  noteSaveTimer = setTimeout(() => {
    noteSaveTimer = null;
    saveUserState();
  }, delayMs);
}

function flushPendingUserStateSave() {
  if (noteSaveTimer !== null) {
    clearTimeout(noteSaveTimer);
    noteSaveTimer = null;
    saveUserState();
  }
}

function closeDetailModal() {
  flushPendingUserStateSave();
  state.modalAdId = null;
  document.getElementById('detail-modal').classList.add('hidden');
  document.getElementById('modal-stage').innerHTML = '';
  document.body.style.overflow = '';
}

function renderModalContent(ad) {
  const projName = ad.project_name || ad.page_name || '未命名建案';
  const images = Array.isArray(ad.images) ? ad.images : [];
  const slideIdx = Math.min(state.modalSlideIndex, Math.max(0, images.length - 1));

  document.getElementById('modal-title').textContent = projName;
  document.getElementById('modal-badges').innerHTML = `
    <span class="tag ${ad.status === 'active' ? 'tag--district' : ''}">${ad.status === 'active' ? '投放中' : '已下架'}</span>
    ${ad.district ? `<span class="tag tag--district">${escapeHtml(ad.district)}</span>` : ''}
    ${ad.zone ? `<span class="tag">${escapeHtml(ad.zone)}</span>` : ''}
    ${ad.primary_appeal ? `<span class="tag tag--appeal">${escapeHtml(ad.primary_appeal)}</span>` : ''}
  `;

  // Stage rendering (uncropped object-fit: contain + zero-bandwidth lazy video)
  const stage = document.getElementById('modal-stage');
  const origLink = document.getElementById('modal-original-link');
  const navEl = document.getElementById('modal-carousel-nav');

  if (ad.media_type === 'video' || ad.video_url || ad.video_poster_url) {
    const poster = ad.video_poster_url || images[0] || '';
    if (ad.video_url) {
      stage.innerHTML = `<video class="media-video" controls playsinline preload="metadata" poster="${escapeHtml(poster)}"><source src="${escapeHtml(ad.video_url)}" type="video/mp4" /></video>`;
      origLink.href = ad.video_url;
      origLink.textContent = '開新分頁看原影片 ↗';
      origLink.classList.remove('hidden');
    } else if (poster) {
      stage.innerHTML = `<img src="${escapeHtml(poster)}" alt="${escapeHtml(projName)} 影片封面" />`;
      origLink.href = poster;
      origLink.textContent = '開新分頁看原圖 ↗';
      origLink.classList.remove('hidden');
    } else {
      stage.innerHTML = '<div class="media-placeholder">此影片未附帶本機檔案，請點擊下方前往 Meta 檔案庫檢視。</div>';
      origLink.classList.add('hidden');
    }
    navEl.innerHTML = '';
  } else if (images.length > 0) {
    const activeImg = images[slideIdx];
    stage.innerHTML = `<img src="${escapeHtml(activeImg)}" alt="${escapeHtml(projName)} 廣告原圖 ${slideIdx + 1}" />`;
    origLink.href = activeImg;
    origLink.textContent = '開新分頁看原圖 ↗';
    origLink.classList.remove('hidden');

    if (images.length > 1) {
      navEl.innerHTML = images
        .map(
          (_, i) =>
            `<button type="button" class="btn btn--sm ${i === slideIdx ? 'btn--primary' : 'btn--outline'} js-modal-slide" data-idx="${i}">圖 ${i + 1}</button>`,
        )
        .join('');
    } else {
      navEl.innerHTML = '';
    }
  } else {
    stage.innerHTML = '<div class="media-placeholder">無圖片檔案</div>';
    origLink.classList.add('hidden');
    navEl.innerHTML = '';
  }

  document.getElementById('modal-ai-summary').textContent =
    ad.ai_summary || '（無 AI 摘要）';

  const details = [
    ['建商／代銷', ad.developer || '—'],
    ['粉專名稱', ad.page_name || '—'],
    ['行政區／重劃區', [ad.district, ad.zone].filter(Boolean).join(' · ') || '—'],
    ['房型規劃', (ad.room_types || []).join('、') || '—'],
    ['價格／付款亮點', ad.price_highlight || '—'],
    ['CTA 行動呼籲', ad.cta_type || ad.cta_text || '—'],
    ['次要訴求', (ad.secondary_appeals || []).join('、') || '無'],
    ['多版本 / 投放天數', `×${Math.max(1, Number(ad.collation_count) || 1)} 版本 · ${Number(ad.running_days) || 1} 天`],
    ['上線 / 下架日期', `${ad.start_date || '—'} ～ ${ad.end_date || '投放中'}`],
    ['投放平台', (ad.platforms || []).map((p) => PLATFORM_META[p]?.label || p).join(' / ') || '—'],
  ];

  document.getElementById('modal-detail-grid').innerHTML = details
    .map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`)
    .join('');

  document.getElementById('modal-link-title').textContent = ad.link_title || '';
  document.getElementById('modal-ad-body').textContent = ad.body || '（0 字純圖影前導廣告）';

  // Favorites & Notes
  const isFav = Boolean(state.userState.favorites[ad.ad_archive_id]);
  const favBtn = document.getElementById('modal-fav-btn');
  favBtn.textContent = isFav ? '★ 已收藏' : '☆ 加入收藏';
  favBtn.classList.toggle('btn--fav-active', isFav);

  document.getElementById('modal-note-input').value = state.userState.notes[ad.ad_archive_id] || '';
  document.getElementById('modal-save-indicator').textContent = '自動儲存至本機瀏覽器';

  document.getElementById('modal-ad-lib-link').href =
    ad.ad_library_url || `https://www.facebook.com/ads/library/?id=${encodeURIComponent(ad.ad_archive_id)}`;

  const projLink = document.getElementById('modal-project-link');
  projLink.href = buildProjectShareUrl(projName, ad.page_id);
  projLink.dataset.project = projName;
  projLink.dataset.pageId = ad.page_id || '';
}

/* --- UTF-8 BOM CSV Export --- */
function exportFilteredCsv() {
  const rows = getFilteredAds();
  if (rows.length === 0) {
    showToast('目前篩選結果為 0 筆，無可匯出資料');
    return;
  }

  const headers = [
    'Ad Archive ID',
    '建案名稱',
    '建商/代銷',
    '粉專名稱',
    'Page ID',
    '狀態',
    '行政區',
    '重劃區',
    '核心訴求',
    '次要訴求',
    '房型',
    '價格亮點',
    'CTA類型',
    '投放平台',
    '上線日期',
    '下架日期',
    '投放天數',
    '多版本數',
    'AI摘要',
    '廣告文案',
    '已收藏',
    '個人筆記',
    'Meta檔案庫網址',
  ];

  const escapeCsv = (val) => {
    const str = val === null || val === undefined ? '' : String(val);
    return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };

  const csvLines = [
    headers.map(escapeCsv).join(','),
    ...rows.map((ad) =>
      [
        ad.ad_archive_id,
        ad.project_name,
        ad.developer,
        ad.page_name,
        ad.page_id,
        ad.status === 'ended' ? '已下架' : '投放中',
        ad.district,
        ad.zone,
        ad.primary_appeal,
        (ad.secondary_appeals || []).join(' / '),
        (ad.room_types || []).join(' / '),
        ad.price_highlight,
        ad.cta_type,
        (ad.platforms || []).map((p) => PLATFORM_META[p]?.label || p).join(' / '),
        ad.start_date,
        ad.end_date || '',
        ad.running_days,
        ad.collation_count || 1,
        ad.ai_summary,
        ad.body,
        state.userState.favorites[ad.ad_archive_id] ? '是' : '否',
        state.userState.notes[ad.ad_archive_id] || '',
        ad.ad_library_url,
      ]
        .map(escapeCsv)
        .join(','),
    ),
  ];

  const bomCsv = `\uFEFF${csvLines.join('\r\n')}\r\n`;
  const blob = new Blob([bomCsv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
  a.href = url;
  a.download = `taichung-new-housing-ads-${today}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(`已匯出 ${rows.length} 筆素材（UTF-8 BOM CSV）`);
}

/* --- Render Zero-Dropdown Pill Chips Filter Rows --- */
function getScopePillsData() {
  const adsRef = getAllAds();
  const f = state.filters;
  const now = new Date();
  const nowMs = now.getTime();
  const key = `${f.status}::${f.project}::${f.pageId}`;
  if (
    state.pillScopeCache.adsRef === adsRef &&
    state.pillScopeCache.key === key &&
    state.pillScopeCache.data &&
    Math.abs(nowMs - (state.pillScopeCache.computedAtMs || 0)) < 30_000
  ) {
    return state.pillScopeCache.data;
  }

  const { index: freshnessIndex } = getFreshnessData(now);
  const projectEarliestMs = freshnessIndex?.projectEarliestMs;

  let scopeCount = 0;
  let today24hCount = 0;
  let recent3dCount = 0;
  let debutProjectCount = 0;
  const appealCounts = new Map(APPEAL_CATEGORIES.map((ap) => [ap, 0]));
  const distCounts = new Map();
  const platCounts = new Map(CORE_PLATFORM_KEYS.map((k) => [k, 0]));

  for (const ad of adsRef) {
    if (f.status === 'active' && ad.status !== 'active') continue;
    if (f.status === 'ended' && ad.status !== 'ended') continue;
    if ((f.project || f.pageId) && !matchesProjectScope(ad, f.project, f.pageId)) {
      continue;
    }
    scopeCount += 1;

    if (isAdNewToday(ad, now)) today24hCount += 1;
    if (isAdRecent3Days(ad, now)) recent3dCount += 1;
    if (isDebutProjectAd(ad, projectEarliestMs, now)) debutProjectCount += 1;

    const uniqueAppeals = new Set([ad.primary_appeal, ...(ad.secondary_appeals || [])].filter(Boolean));
    for (const ap of uniqueAppeals) {
      appealCounts.set(ap, (appealCounts.get(ap) || 0) + 1);
    }

    if (ad.district) {
      distCounts.set(ad.district, (distCounts.get(ad.district) || 0) + 1);
    }

    for (const p of ad.platforms || []) {
      platCounts.set(p, (platCounts.get(p) || 0) + 1);
    }
  }

  const sortedAppeals = Array.from(appealCounts.entries()).sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    const idxA = APPEAL_CATEGORIES.indexOf(a[0]);
    const idxB = APPEAL_CATEGORIES.indexOf(b[0]);
    return (idxA === -1 ? 999 : idxA) - (idxB === -1 ? 999 : idxB);
  });

  const sortedDistricts = Array.from(distCounts.entries()).sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return TAICHUNG_DISTRICTS.indexOf(a[0]) - TAICHUNG_DISTRICTS.indexOf(b[0]);
  });

  const data = {
    scopeCount,
    freshCounts: {
      today_24h: today24hCount,
      recent_3d: recent3dCount,
      debut_project: debutProjectCount,
    },
    sortedAppeals,
    distCounts,
    sortedDistricts,
    platCounts,
  };
  state.pillScopeCache = { adsRef, key, data, computedAtMs: nowMs };
  return data;
}

function renderPillFilters() {
  const { scopeCount, freshCounts, sortedAppeals, distCounts, sortedDistricts, platCounts } =
    getScopePillsData();
  const f = state.filters;

  const freshEl = document.getElementById('pill-group-freshness');
  if (freshEl) {
    const freshOptions = [
      ['today_24h', FRESHNESS_LABELS.today_24h, freshCounts.today_24h],
      ['recent_3d', FRESHNESS_LABELS.recent_3d, freshCounts.recent_3d],
      ['debut_project', FRESHNESS_LABELS.debut_project, freshCounts.debut_project],
    ];
    const allFreshBtn = `
      <button type="button" class="pill-chip pill-chip--fresh${!f.freshness ? ' is-selected' : ''}" data-pill-freshness="">
        全部 <span class="pill-chip__count">(${scopeCount})</span>
      </button>
    `;
    const freshBtns = freshOptions
      .map(([key, label, count]) => {
        const selected = f.freshness === key ? ' is-selected' : '';
        const zeroClass = count === 0 ? ' is-zero' : '';
        return `
          <button type="button" class="pill-chip pill-chip--fresh${selected}${zeroClass}" data-pill-freshness="${escapeHtml(key)}">
            ${escapeHtml(label)} <span class="pill-chip__count">(${count})</span>
          </button>
        `;
      })
      .join('');
    freshEl.innerHTML = allFreshBtn + freshBtns;
  }

  const appealsEl = document.getElementById('pill-group-appeals');
  if (appealsEl) {
    const allBtn = `
      <button type="button" class="pill-chip${!f.appeal ? ' is-selected' : ''}" data-pill-appeal="">
        全部 <span class="pill-chip__count">(${scopeCount})</span>
      </button>
    `;
    const itemBtns = sortedAppeals
      .map(([name, count]) => {
        const selected = f.appeal === name ? ' is-selected' : '';
        const zeroClass = count === 0 ? ' is-zero' : '';
        return `
          <button type="button" class="pill-chip${selected}${zeroClass}" data-pill-appeal="${escapeHtml(name)}">
            ${escapeHtml(name)} <span class="pill-chip__count">(${count})</span>
          </button>
        `;
      })
      .join('');
    appealsEl.innerHTML = allBtn + itemBtns;
  }

  // 2. Taichung Districts Pill Chips (only active districts with count > 0, plus currently selected district if any)
  const districtRows =
    f.district && !distCounts.has(f.district)
      ? [...sortedDistricts, [f.district, 0]]
      : sortedDistricts;

  const districtsEl = document.getElementById('pill-group-districts');
  if (districtsEl) {
    const allDistBtn = `
      <button type="button" class="pill-chip pill-chip--teal${!f.district ? ' is-selected' : ''}" data-pill-district="">
        全部 <span class="pill-chip__count">(${scopeCount})</span>
      </button>
    `;
    const distBtns = districtRows
      .map(([name, count]) => {
        const selected = f.district === name ? ' is-selected' : '';
        const zeroClass = count === 0 ? ' is-zero' : '';
        return `
          <button type="button" class="pill-chip pill-chip--teal${selected}${zeroClass}" data-pill-district="${escapeHtml(name)}">
            ${escapeHtml(name)} <span class="pill-chip__count">(${count})</span>
          </button>
        `;
      })
      .join('');
    districtsEl.innerHTML = allDistBtn + distBtns;
  }

  // 3. Platforms Pill Chips (全部 + Facebook, Instagram, Threads + any additional platforms present)
  const platEntries = Array.from(platCounts.entries()).filter(
    ([key, count]) => CORE_PLATFORM_KEYS.includes(key) || count > 0 || f.platform === key,
  );

  const platformsEl = document.getElementById('pill-group-platforms');
  if (platformsEl) {
    const allPlatBtn = `
      <button type="button" class="pill-chip pill-chip--ink${!f.platform ? ' is-selected' : ''}" data-pill-platform="">
        全部 <span class="pill-chip__count">(${scopeCount})</span>
      </button>
    `;
    const platBtns = platEntries
      .map(([key, count]) => {
        const label = PLATFORM_META[key]?.label || key;
        const selected = f.platform === key ? ' is-selected' : '';
        const zeroClass = count === 0 ? ' is-zero' : '';
        return `
          <button type="button" class="pill-chip pill-chip--ink${selected}${zeroClass}" data-pill-platform="${escapeHtml(key)}">
            ${escapeHtml(label)} <span class="pill-chip__count">(${count})</span>
          </button>
        `;
      })
      .join('');
    platformsEl.innerHTML = allPlatBtn + platBtns;
  }
}

/* --- Sync Controls & Render All --- */
function syncControlValues() {
  const input = document.getElementById('filter-search');
  if (input) {
    input.value = state.filters.search;
  }
  searchController?.syncExternal(state.filters.search);

  for (const btn of document.querySelectorAll('.segmented__btn[data-status]')) {
    btn.classList.toggle('is-active', btn.dataset.status === state.filters.status);
  }
  for (const btn of document.querySelectorAll('.segmented__btn[data-sort]')) {
    btn.classList.toggle('is-active', btn.dataset.sort === state.filters.sort);
  }
}

function renderAll() {
  syncControlValues();
  renderStatusBar();
  renderProjectBanner();
  renderFreshBanner();
  renderKpis();
  renderCharts();
  renderPillFilters();
  renderCards();
}

function bindEvents() {
  const searchInput = document.getElementById('filter-search');
  const suggestMenu = document.getElementById('search-suggest-menu');
  const searchWrap = document.getElementById('search-wrap');

  // IME-safe debounced search input
  searchController = createSearchInputController({
    debounceMs: 120,
    clearDebounceMs: 50,
    onComposingChange: (composing) => {
      if (composing) {
        hideSearchSuggestions();
      }
    },
    onPreviewQuery: (val) => {
      renderSearchSuggestionPopover(val);
    },
    onSearch: (val) => {
      state.filters.search = val;
      renderCards();
    },
  });

  searchInput.addEventListener('focus', () => {
    state.isSearchFocused = true;
    renderSearchSuggestionPopover(searchInput.value);
  });

  searchInput.addEventListener('blur', () => {
    state.isSearchFocused = false;
    setTimeout(() => {
      if (!state.isSearchFocused) {
        hideSearchSuggestions();
      }
    }, 120);
  });

  searchInput.addEventListener('compositionstart', () => {
    searchController.handleCompositionStart();
  });

  searchInput.addEventListener('compositionend', (e) => {
    searchController.handleCompositionEnd(e.target.value);
  });

  searchInput.addEventListener('input', (e) => {
    searchController.handleInput(e.target.value, { isComposing: Boolean(e.isComposing) });
  });

  searchInput.addEventListener('keydown', (e) => {
    const total = state.currentSuggestions.length;
    if (e.key === 'ArrowDown' && total > 0) {
      e.preventDefault();
      const nextIdx = state.activeSuggestIndex < 0 ? 0 : state.activeSuggestIndex + 1;
      updateActiveSuggestionHighlight(nextIdx);
      return;
    }
    if (e.key === 'ArrowUp' && total > 0) {
      e.preventDefault();
      const nextIdx = state.activeSuggestIndex <= 0 ? total - 1 : state.activeSuggestIndex - 1;
      updateActiveSuggestionHighlight(nextIdx);
      return;
    }
    if (e.key === 'Enter') {
      if (searchController.isComposing() || e.isComposing) return;
      if (state.activeSuggestIndex >= 0 && state.currentSuggestions[state.activeSuggestIndex]) {
        e.preventDefault();
        selectSearchSuggestion(state.activeSuggestIndex);
        return;
      }
      hideSearchSuggestions();
      searchController.commitNow(searchInput.value);
      return;
    }
    if (e.key === 'Escape' && total > 0) {
      e.stopPropagation();
      hideSearchSuggestions();
    }
  });

  suggestMenu?.addEventListener('mousedown', (e) => {
    if (e.target.closest('[data-suggest-idx]')) {
      e.preventDefault();
    }
  });

  suggestMenu?.addEventListener('click', (e) => {
    const itemBtn = e.target.closest('[data-suggest-idx]');
    if (!itemBtn) return;
    const idx = Number(itemBtn.dataset.suggestIdx);
    if (!Number.isNaN(idx)) {
      selectSearchSuggestion(idx);
    }
  });

  document.addEventListener('mousedown', (e) => {
    if (searchWrap && !searchWrap.contains(e.target)) {
      state.isSearchFocused = false;
      hideSearchSuggestions();
    }
  });

  // Progressive batch loading & IntersectionObserver infinite scroll
  const loadMoreBtn = document.getElementById('btn-load-more-cards');
  const loadMoreBar = document.getElementById('cards-load-more');
  loadMoreBtn?.addEventListener('click', () => {
    appendNextCardBatch(LOAD_MORE_CARD_BATCH);
  });
  if (loadMoreBar && typeof IntersectionObserver !== 'undefined') {
    loadMoreObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && state.renderedCardCount < state.filteredAds.length) {
            appendNextCardBatch(LOAD_MORE_CARD_BATCH);
          }
        }
      },
      { rootMargin: '800px 0px' },
    );
  }

  // Status segmented buttons
  document.querySelectorAll('.segmented__btn[data-status]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filters.status = btn.dataset.status;
      renderAll();
    });
  });

  // Sort segmented buttons
  document.querySelectorAll('.segmented__btn[data-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filters.sort = btn.dataset.sort;
      syncControlValues();
      renderCards();
    });
  });

  // KPI strip quick filters
  document.querySelectorAll('.kpi-card').forEach((card) => {
    card.addEventListener('click', () => {
      const action = card.dataset.kpiAction;
      if (action === 'active' || action === 'ended' || action === 'all') {
        state.filters.status = action;
      } else if (action === 'longest') {
        state.filters.status = 'active';
        state.filters.sort = 'longest';
      }
      renderAll();
      document.querySelector('.library-section')?.scrollIntoView({ behavior: 'smooth' });
    });
  });

  // Reset filters
  const resetAllFilters = () => {
    state.filters = {
      search: '',
      status: 'active',
      district: '',
      platform: '',
      appeal: '',
      freshness: '',
      sort: 'newest',
      favoritesOnly: false,
      project: '',
      pageId: '',
    };
    hideSearchSuggestions();
    clearFreshnessUrlParam();
    pushProjectUrl('', '');
    renderAll();
  };
  document.getElementById('btn-reset-filters').addEventListener('click', resetAllFilters);
  document.getElementById('btn-empty-reset').addEventListener('click', resetAllFilters);
  document.getElementById('btn-relax-filters')?.addEventListener('click', () => {
    state.filters.status = 'all';
    state.filters.district = '';
    state.filters.platform = '';
    state.filters.appeal = '';
    state.filters.freshness = '';
    state.filters.favoritesOnly = false;
    state.filters.project = '';
    state.filters.pageId = '';
    clearFreshnessUrlParam();
    pushProjectUrl('', '');
    renderAll();
  });

  // Favorites filter toggle & CSV export
  document.getElementById('btn-toggle-favorites').addEventListener('click', () => {
    state.filters.favoritesOnly = !state.filters.favoritesOnly;
    renderAll();
  });
  document.getElementById('btn-export-csv').addEventListener('click', exportFilteredCsv);

  // Preview mode toggle
  document.getElementById('btn-load-preview').addEventListener('click', () => {
    state.previewMode = true;
    state.filters.status = 'all';
    rebuildDatasetCaches();
    renderAll();
    scheduleSearchIndexWarmup(getAllAds());
    showToast('已載入離線範例資料預覽完整儀表板介面');
  });
  document.getElementById('btn-exit-preview').addEventListener('click', () => {
    state.previewMode = false;
    rebuildDatasetCaches();
    resetAllFilters();
    scheduleSearchIndexWarmup(getAllAds());
  });

  // Project banner actions
  document.getElementById('btn-clear-project').addEventListener('click', () => {
    state.filters.project = '';
    state.filters.pageId = '';
    pushProjectUrl('', '');
    renderAll();
  });
  document.getElementById('btn-copy-project-link').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      showToast('已複製建案專屬分享連結');
    } catch {
      showToast('請從網址列複製連結');
    }
  });

  // Delegated click handlers across charts, pill chips, active filter chips, and cards
  document.addEventListener('click', (e) => {
    // Today discovery summary strip buttons
    const freshStatBtn = e.target.closest('[data-fresh-stat]');
    if (freshStatBtn) {
      const val = freshStatBtn.dataset.freshStat || '';
      const willActivate = Boolean(val && state.filters.freshness !== val);
      state.filters.freshness = willActivate ? val : '';
      if (willActivate && state.filters.status === 'ended') {
        state.filters.status = 'active';
      }
      if (!state.filters.freshness) clearFreshnessUrlParam();
      renderAll();
      if (willActivate) {
        document.querySelector('.library-section')?.scrollIntoView({ behavior: 'smooth' });
      }
      return;
    }

    // Pill chip: Freshness (toggleable)
    const pillFreshness = e.target.closest('[data-pill-freshness]');
    if (pillFreshness) {
      const val = pillFreshness.dataset.pillFreshness;
      state.filters.freshness = val === '' || state.filters.freshness === val ? '' : val;
      if (!state.filters.freshness) clearFreshnessUrlParam();
      renderAll();
      return;
    }

    // Pill chip: Core Appeal (toggleable, synced bidirectionally with Appeals chart)
    const pillAppeal = e.target.closest('[data-pill-appeal]');
    if (pillAppeal) {
      const val = pillAppeal.dataset.pillAppeal;
      state.filters.appeal = val === '' || state.filters.appeal === val ? '' : val;
      renderAll();
      return;
    }

    // Pill chip: Taichung District (toggleable, synced bidirectionally with District chart)
    const pillDistrict = e.target.closest('[data-pill-district]');
    if (pillDistrict) {
      const val = pillDistrict.dataset.pillDistrict;
      state.filters.district = val === '' || state.filters.district === val ? '' : val;
      renderAll();
      return;
    }

    // Pill chip: Platform (toggleable, synced bidirectionally with Platform chart)
    const pillPlatform = e.target.closest('[data-pill-platform]');
    if (pillPlatform) {
      const val = pillPlatform.dataset.pillPlatform;
      state.filters.platform = val === '' || state.filters.platform === val ? '' : val;
      renderAll();
      return;
    }

    const appealBtn = e.target.closest('[data-chart-appeal]');
    if (appealBtn) {
      const val = appealBtn.dataset.chartAppeal;
      state.filters.appeal = state.filters.appeal === val ? '' : val;
      renderAll();
      return;
    }

    const distBtn = e.target.closest('[data-chart-district]');
    if (distBtn) {
      const val = distBtn.dataset.chartDistrict;
      state.filters.district = state.filters.district === val ? '' : val;
      renderAll();
      return;
    }

    const platBtn = e.target.closest('[data-chart-platform]');
    if (platBtn) {
      const val = platBtn.dataset.chartPlatform;
      state.filters.platform = state.filters.platform === val ? '' : val;
      renderAll();
      return;
    }

    const clearChip = e.target.closest('[data-clear-chip]');
    if (clearChip) {
      const key = clearChip.dataset.clearChip;
      if (key === 'project') {
        state.filters.project = '';
        state.filters.pageId = '';
        pushProjectUrl('', '');
      } else if (key === 'favoritesOnly') {
        state.filters.favoritesOnly = false;
      } else if (key === 'freshness') {
        state.filters.freshness = '';
        clearFreshnessUrlParam();
      } else {
        state.filters[key] = '';
      }
      renderAll();
      return;
    }

    // Shareable project link click (SPA navigation + shareable URL!)
    const projLink = e.target.closest('.js-project-link');
    if (projLink && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      if (projLink.classList.contains('project-hit-pill')) {
        state.filters.search = '';
        state.filters.district = '';
        state.filters.platform = '';
        state.filters.appeal = '';
        state.filters.freshness = '';
        state.filters.favoritesOnly = false;
        clearFreshnessUrlParam();
      } else if (projLink.closest('#fresh-banner')) {
        state.filters.freshness = '';
        clearFreshnessUrlParam();
      }
      state.filters.project = projLink.dataset.project || '';
      state.filters.pageId = projLink.dataset.pageId || '';
      state.filters.status = 'all';
      hideSearchSuggestions();
      pushProjectUrl(state.filters.project, state.filters.pageId);
      renderAll();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    // Inline ad copy expand/collapse (same-page without opening modal)
    const copyToggleBtn = e.target.closest('.js-toggle-copy');
    if (copyToggleBtn) {
      const id = copyToggleBtn.dataset.adId;
      const ad = getAdById(id);
      const wrap = copyToggleBtn.closest('.ad-card__copy-wrap');
      const willExpand = !state.expandedCopyIds.has(id);
      if (willExpand) {
        state.expandedCopyIds.add(id);
      } else {
        state.expandedCopyIds.delete(id);
      }
      if (wrap && ad) {
        const bodyText = String(ad.body || '').trim();
        const titleText = String(ad.link_title || '').trim();
        wrap.innerHTML = `
          ${titleText && (willExpand || !bodyText) ? `<p class="ad-card__copy-headline">${escapeHtml(titleText)}</p>` : ''}
          ${bodyText ? `<p class="ad-card__copy${willExpand ? ' is-expanded' : ''}">${escapeHtml(bodyText)}</p>` : ''}
          <button
            type="button"
            class="copy-toggle-btn js-toggle-copy"
            data-ad-id="${escapeHtml(id)}"
            aria-expanded="${willExpand ? 'true' : 'false'}"
          >${willExpand ? '收合內文 ▴' : '展開完整內文 ▾'}</button>
        `;
      } else {
        renderCards();
      }
      return;
    }

    // Card favorite toggle (in-place DOM update)
    const favBtn = e.target.closest('.js-toggle-fav');
    if (favBtn) {
      const id = favBtn.dataset.adId;
      if (state.userState.favorites[id]) {
        delete state.userState.favorites[id];
      } else {
        state.userState.favorites[id] = true;
      }
      saveUserState();
      renderStatusBar();
      if (state.filters.favoritesOnly) {
        renderCards();
      } else {
        updateCardFavInDom(id);
      }
      return;
    }

    // Card carousel slide switcher (in-place DOM update)
    const slideBtn = e.target.closest('.js-card-slide');
    if (slideBtn) {
      const id = slideBtn.dataset.adId;
      const dir = Number(slideBtn.dataset.dir) || 1;
      const ad = getAdById(id);
      const len = ad?.images?.length || 1;
      const cur = state.cardSlides.get(id) || 0;
      state.cardSlides.set(id, (cur + dir + len) % len);
      updateCardSlideInDom(id);
      return;
    }

    // Zero-bandwidth click-to-load video player!
    const playBtn = e.target.closest('.js-play-lazy-video');
    if (playBtn) {
      const videoUrl = playBtn.dataset.videoUrl;
      const posterUrl = playBtn.dataset.posterUrl;
      const adId = playBtn.dataset.adId;
      if (!videoUrl) {
        // Preview or poster-only video -> open detail modal
        openDetailModal(adId);
        return;
      }
      const mediaBox = playBtn.closest('.ad-card__media');
      if (mediaBox) {
        const video = document.createElement('video');
        video.className = 'media-video';
        video.controls = true;
        video.autoplay = true;
        video.playsInline = true;
        if (posterUrl) video.poster = posterUrl;
        video.src = videoUrl;
        mediaBox.innerHTML = '';
        mediaBox.appendChild(video);
      }
      return;
    }

    // Open detail modal
    const modalTrigger = e.target.closest('.js-open-modal');
    if (modalTrigger) {
      openDetailModal(modalTrigger.dataset.adId);
      return;
    }

    // Modal carousel button
    const modalSlide = e.target.closest('.js-modal-slide');
    if (modalSlide && state.modalAdId) {
      state.modalSlideIndex = Number(modalSlide.dataset.idx) || 0;
      const ad = getAdById(state.modalAdId);
      if (ad) renderModalContent(ad);
    }
  });

  // Modal internal handlers
  document.getElementById('btn-close-modal').addEventListener('click', closeDetailModal);
  document.getElementById('detail-modal').addEventListener('click', (e) => {
    if (e.target.id === 'detail-modal') closeDetailModal();
  });

  document.getElementById('modal-fav-btn').addEventListener('click', () => {
    if (!state.modalAdId) return;
    const id = state.modalAdId;
    if (state.userState.favorites[id]) {
      delete state.userState.favorites[id];
    } else {
      state.userState.favorites[id] = true;
    }
    saveUserState();
    const ad = getAdById(id);
    if (ad) renderModalContent(ad);
    renderStatusBar();
    if (state.filters.favoritesOnly) {
      renderCards();
    } else {
      updateCardFavInDom(id);
    }
  });

  document.getElementById('modal-note-input').addEventListener('input', (e) => {
    if (!state.modalAdId) return;
    const id = state.modalAdId;
    const text = e.target.value.trim();
    if (text) {
      state.userState.notes[id] = e.target.value;
    } else {
      delete state.userState.notes[id];
    }
    scheduleSaveUserState(150);
    document.getElementById('modal-save-indicator').textContent = '✓ 已自動儲存';
    updateCardNoteInDom(id);
  });

  document.getElementById('modal-project-link').addEventListener('click', (e) => {
    e.preventDefault();
    const el = e.currentTarget;
    state.filters.project = el.dataset.project || '';
    state.filters.pageId = el.dataset.pageId || '';
    state.filters.status = 'all';
    closeDetailModal();
    pushProjectUrl(state.filters.project, state.filters.pageId);
    renderAll();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // Coverage Audit CLI Modal
  document.getElementById('btn-open-audit').addEventListener('click', () => {
    renderAuditModalContent();
    document.getElementById('audit-modal').classList.remove('hidden');
  });
  document.getElementById('btn-close-audit').addEventListener('click', () => {
    document.getElementById('audit-modal').classList.add('hidden');
  });
  document.getElementById('audit-modal').addEventListener('click', (e) => {
    if (e.target.id === 'audit-modal') {
      document.getElementById('audit-modal').classList.add('hidden');
    }
  });
  document.getElementById('btn-copy-audit-cmd').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText('npm run audit');
      showToast('已複製指令：npm run audit');
    } catch {
      showToast('指令：npm run audit');
    }
  });

  // Keyboard Escape + browser back/forward
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideSearchSuggestions();
      closeDetailModal();
      document.getElementById('audit-modal').classList.add('hidden');
    }
  });
  window.addEventListener('popstate', () => {
    syncFiltersFromUrl();
    renderAll();
  });
}

async function init() {
  syncFiltersFromUrl();
  bindEvents();

  try {
    const [adsRes, metaRes] = await Promise.all([
      fetch('./data/ads.json', { cache: 'no-cache' }),
      fetch('./data/meta.json', { cache: 'no-cache' }),
    ]);
    if (adsRes.ok) {
      const parsedAds = await adsRes.json();
      state.realAds = Array.isArray(parsedAds) ? parsedAds.map(normalizeAdAppeals) : [];
    }
    if (metaRes.ok) {
      state.meta = await metaRes.json();
    }
  } catch (err) {
    console.warn('Failed to load static JSON files:', err);
  }

  rebuildDatasetCaches();
  renderAll();
  scheduleSearchIndexWarmup(getAllAds());
}

export {
  normalizeSearchText,
  stripSearchPunctuation,
  deriveDeveloperStem,
  parseDirectSearchIdentifiers,
  filterAdsList,
  findMatchingPendingPages,
  createSearchInputController,
  buildSearchSuggestionCatalog,
  getSearchSuggestions,
  sliceCardBatch,
  getAdObservedTimestampMs,
  getAdProjectKey,
  buildFreshnessIndex,
  isAdNewToday,
  isAdRecent3Days,
  isDebutProjectAd,
  computeTodayDiscoverySummary,
};

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  init();
}

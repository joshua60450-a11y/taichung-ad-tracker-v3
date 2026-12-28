import { PLATFORM_LABELS } from '../config/constants.js';
import { mergeUniqueTexts, normalizeForMatch, stripMetaPlaceholders } from '../utils/text.js';
import { normalizeMetaDate } from '../utils/time.js';

/**
 * Meta Ad Library SSR JSON & `/api/graphql` Response Parser.
 *
 * Capabilities:
 * - Compatible with both `snake_case` and `camelCase` Meta schema variants.
 * - Recursively locates ad nodes inside SSR HTML `<script type="application/json">` blocks
 *   and `/api/graphql` JSON responses (including newline-delimited multi-JSON responses).
 * - Properly expands `collated_results` / `collatedResults` and preserves `collation_count`.
 * - Merges carousel `cards` and `extra_texts` / `extra_images` / `extra_videos` while filtering Lead Form boilerplate.
 * - Extracts search pagination `has_next_page` strictly from ad-search containers.
 * - Strips Meta dynamic template placeholders `{{...}}`.
 */

const LEAD_FORM_LABEL_RE =
  /^(?:Full name|Phone number|Email|City|Phone|Name|Inbox URL|姓名|名字|貴賓姓名|電話|手機|聯絡電話|聯繫電話|居住地|居住區域|居住地區|目前居住地區|所在城市|電子郵件|方便聯繫時間|聯繫時間|聯絡時間|方便聯絡時間|方便聯絡時段|方便聯絡的時段|方便連絡的時間|方便連繫時間|希望專人聯絡時間|希望專人聯絡時段|僅假日方便|購屋用途|需求坪數|需求房型|房型需求|需求房)[？?:：]?$/i;

const LEAD_FORM_BOILERPLATE_RE =
  /請留下您的聯絡資訊|請留下您的基本資料|請輸入您的基本資料|資料將做為預約賞屋使用[，,]?\s*請填寫正確資訊|^如何稱呼您[？?]?$|^您的手機號碼[？?]?$|^查看.+粉絲專頁$|我們將派專員與您聯繫|也歡迎您點擊下方按鈕前往官方網站了解更多|預約資訊填妥送出後[，,]?\s*請靜候專人回電|的條款與條件[。.]?$|隱私權?政策|隱私權?聲明|Visit\s+.+?'s\s+Privacy|個人資料蒐集聲明|表單已成功提交|您的預約資料已送出|感謝您的預約[，,]?\s*請靜待專人|感謝[你您][，,]?\s*已提交表單|感謝[你您][，,]?\s*已收到您的預約[。.]?$|[你您](?:現在)?可(?:以)?瀏覽我們的網站或離開表單|請在下方輸入您的資料|請留下聯絡資訊[，,]?\s*將請專人與您聯繫|我們將使用您的聯絡資料為您|Terms and Conditions for\s+|'s Privacy Policy|^請問(?:您的?)?(?:購屋用途|購屋預算|需求坪數|需求房型|現居地|居住的?區域)|^在下方提供資料以深入瞭解[。.]?$|^(?:將有專[人員]與您聯[繫絡]|我們將盡快與[你您]聯[繫絡])[。.!！]?$/i;

const HOUSING_COPY_GUARD_RE =
  /(?:04-[23]|接待會館|接待中心|\d+[~～\-]\d+坪|預約專線|洽詢專線)/;
const LEGAL_POLICY_GUARD_RE = /一、個人資料之蒐集目的|個人資料保護法/;

/**
 * Returns true if `text` is a Meta Instant/Lead Form UI boilerplate line rather than real ad copy.
 */
export function isMetaLeadFormBoilerplate(text) {
  const norm = normalizeForMatch(text || '');
  if (!norm) return false;
  if (HOUSING_COPY_GUARD_RE.test(norm) && !LEGAL_POLICY_GUARD_RE.test(norm)) {
    return false;
  }
  return LEAD_FORM_LABEL_RE.test(norm) || LEAD_FORM_BOILERPLATE_RE.test(norm);
}

/**
 * Strips Meta Instant/Lead Form boilerplate fragments (including multi-line privacy policies
 * matched from `extraTexts`) and standalone boilerplate lines from an ad's merged `body`.
 */
export function stripLeadFormBoilerplateFromBody(body, extraTexts = []) {
  let cleaned = typeof body === 'string' ? body : '';
  if (!cleaned) return '';

  const bpExtras = (Array.isArray(extraTexts) ? extraTexts : [])
    .filter((t) => typeof t === 'string' && isMetaLeadFormBoilerplate(t))
    .sort((a, b) => b.length - a.length);

  for (const bp of bpExtras) {
    const trimmedBp = bp.trim();
    if (!trimmedBp) continue;
    if (cleaned.includes(trimmedBp)) {
      cleaned = cleaned.split(trimmedBp).join('\n');
    }
  }

  return cleaned
    .split(/\r?\n/)
    .filter((line) => !isMetaLeadFormBoilerplate(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const AD_SEARCH_CONTAINER_KEYS = new Set([
  'search_results_connection',
  'searchResultsConnection',
  'ad_library_search_results',
  'adLibrarySearchResults',
]);

const RATE_LIMIT_ERROR_CODES = new Set([1675004, 1675013, 1675007, 4, 17, 32, 613, 368]);
const RATE_LIMIT_MESSAGE_RE =
  /rate\s*limit|temporarily\s*blocked|too\s*many\s*requests|請稍後再試|暫時遭到封鎖/i;

function parseJsonPayloads(responseText) {
  if (typeof responseText !== 'string' || !responseText.trim()) return [];
  const cleaned = responseText.replace(/^\s*for\s*\(\s*;\s*;\s*\)\s*;\s*/, '').trim();
  const parsedObjects = [];

  try {
    parsedObjects.push(JSON.parse(cleaned));
  } catch {
    for (const line of cleaned.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue;
      try {
        parsedObjects.push(JSON.parse(trimmed));
      } catch {
        // Ignore non-JSON line
      }
    }
  }
  return parsedObjects;
}

function objectContainsAdSearchData(root) {
  const visited = new WeakSet();
  function walk(node) {
    if (!node || typeof node !== 'object') return false;
    if (visited.has(node)) return false;
    visited.add(node);
    if (Array.isArray(node)) {
      return node.some((item) => walk(item));
    }
    if (pick(node, 'ad_archive_id', 'adArchiveID', 'adArchiveId') !== undefined) {
      return true;
    }
    for (const [k, v] of Object.entries(node)) {
      if (AD_SEARCH_CONTAINER_KEYS.has(k) && v && typeof v === 'object') {
        return true;
      }
      if (v && typeof v === 'object' && walk(v)) {
        return true;
      }
    }
    return false;
  }
  return walk(root);
}

/**
 * Inspects Meta `/api/graphql` JSON / NDJSON response payloads for silent HTTP 200
 * rate limits (e.g. `code: 1675004` "Rate limit exceeded") or critical GraphQL errors.
 *
 * @returns {{ isRateLimited: boolean, hasCriticalError: boolean, code: number | null, message: string | null }}
 */
export function detectGraphQLRateLimitOrError(responseText) {
  const parsedObjects = parseJsonPayloads(responseText);
  if (parsedObjects.length === 0) {
    return { isRateLimited: false, hasCriticalError: false, code: null, message: null };
  }

  let isRateLimited = false;
  let sawCritical = false;
  let code = null;
  let message = null;
  let hasSearchData = false;

  for (const obj of parsedObjects) {
    if (!obj || typeof obj !== 'object') continue;
    if (!hasSearchData && objectContainsAdSearchData(obj)) {
      hasSearchData = true;
    }

    if (Array.isArray(obj.errors)) {
      for (const err of obj.errors) {
        if (!err || typeof err !== 'object') continue;
        const rawCode = err.code;
        const errCode =
          typeof rawCode === 'number'
            ? rawCode
            : rawCode !== undefined && rawCode !== null && rawCode !== '' && Number.isFinite(Number(rawCode))
              ? Number(rawCode)
              : null;
        const errMsg = String(err.message || err.description || err.summary || '').trim();
        const severity = String(err.severity || '').toUpperCase();

        if ((errCode !== null && RATE_LIMIT_ERROR_CODES.has(errCode)) || RATE_LIMIT_MESSAGE_RE.test(errMsg)) {
          isRateLimited = true;
          if (code === null && errCode !== null) code = errCode;
          if (!message && errMsg) message = errMsg;
        } else {
          if (severity === 'CRITICAL') sawCritical = true;
          if (code === null && errCode !== null) code = errCode;
          if (!message && errMsg) message = errMsg;
        }
      }
    }

    if (obj.error !== undefined && obj.error !== null) {
      if (typeof obj.error === 'object') {
        const rawCode = obj.error.code;
        const errCode =
          typeof rawCode === 'number'
            ? rawCode
            : rawCode !== undefined && rawCode !== null && rawCode !== '' && Number.isFinite(Number(rawCode))
              ? Number(rawCode)
              : null;
        const errMsg = String(
          obj.error.message || obj.error.description || obj.error.summary || obj.errorDescription || obj.errorSummary || '',
        ).trim();
        const severity = String(obj.error.severity || '').toUpperCase();
        if ((errCode !== null && RATE_LIMIT_ERROR_CODES.has(errCode)) || RATE_LIMIT_MESSAGE_RE.test(errMsg)) {
          isRateLimited = true;
          if (code === null && errCode !== null) code = errCode;
          if (!message && errMsg) message = errMsg;
        } else {
          if (severity === 'CRITICAL') sawCritical = true;
          if (code === null && errCode !== null) code = errCode;
          if (!message && errMsg) message = errMsg;
        }
      } else {
        const errCode =
          typeof obj.error === 'number'
            ? obj.error
            : /^\d+$/.test(String(obj.error).trim())
              ? Number(String(obj.error).trim())
              : null;
        const errMsg = String(
          obj.errorDescription || obj.errorSummary || (typeof obj.error === 'string' ? obj.error : ''),
        ).trim();
        if ((errCode !== null && RATE_LIMIT_ERROR_CODES.has(errCode)) || RATE_LIMIT_MESSAGE_RE.test(errMsg)) {
          isRateLimited = true;
          if (code === null && errCode !== null) code = errCode;
          if (!message && errMsg) message = errMsg;
        } else if (errCode !== null || errMsg) {
          if (code === null && errCode !== null) code = errCode;
          if (!message && errMsg) message = errMsg;
        }
      }
    } else if (obj.errorSummary || obj.errorDescription) {
      const errMsg = String(obj.errorDescription || obj.errorSummary || '').trim();
      if (RATE_LIMIT_MESSAGE_RE.test(errMsg)) {
        isRateLimited = true;
        if (!message) message = errMsg;
      } else if (!message && errMsg) {
        message = errMsg;
      }
    }
  }

  return {
    isRateLimited,
    hasCriticalError: (sawCritical || isRateLimited) && !hasSearchData,
    code,
    message,
  };
}

function nodeContainsAdRecordHint(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 3) return false;
  if (Array.isArray(node)) {
    return node.some((item) => nodeContainsAdRecordHint(item, depth + 1));
  }
  if (
    pick(node, 'ad_archive_id', 'adArchiveID', 'adArchiveId', 'collated_results', 'collatedResults') !==
    undefined
  ) {
    return true;
  }
  if (node.node && typeof node.node === 'object') {
    return nodeContainsAdRecordHint(node.node, depth + 1);
  }
  return false;
}

function inspectPaginationContainers(parsedObjects) {
  let hasSearchConnection = false;
  let foundTrue = false;
  let foundFalse = false;
  let totalCount = null;
  const visited = new WeakSet();

  function walk(node, parentKey = '') {
    if (!node || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walk(item, parentKey);
      return;
    }

    const isNamedAdContainer = AD_SEARCH_CONTAINER_KEYS.has(parentKey);
    const edges = pick(node, 'edges');
    const collated = pick(node, 'collated_results', 'collatedResults');
    const hasAdEdges =
      (Array.isArray(edges) && edges.some((e) => nodeContainsAdRecordHint(e))) ||
      (Array.isArray(collated) && collated.some((c) => nodeContainsAdRecordHint(c)));

    if (isNamedAdContainer || hasAdEdges) {
      hasSearchConnection = true;
      const rawCount = pick(node, 'count', 'total_count', 'totalCount');
      if (typeof rawCount === 'number' && Number.isFinite(rawCount) && (totalCount === null || isNamedAdContainer)) {
        totalCount = rawCount;
      }

      const pageInfo = pick(node, 'page_info', 'pageInfo');
      if (pageInfo && typeof pageInfo === 'object') {
        const hasNext = pick(pageInfo, 'has_next_page', 'hasNextPage');
        if (hasNext === true) {
          foundTrue = true;
        } else if (hasNext === false) {
          foundFalse = true;
        }
      }
    }

    for (const [k, v] of Object.entries(node)) {
      if (v && typeof v === 'object') {
        walk(v, k);
      }
    }
  }

  for (const obj of parsedObjects) {
    walk(obj, '');
  }

  return {
    hasSearchConnection,
    hasNextPage: foundTrue ? true : foundFalse ? false : null,
    totalCount,
  };
}

/**
 * Strictly extracts pagination `has_next_page` ONLY from Meta Ad Library ad-search result
 * connection containers (never from unrelated sub-connections in the GraphQL payload).
 *
 * Returns `true` if any ad-search container reports has_next_page=true,
 * `false` if ad-search containers exist and report false, or `null` if none are present.
 */
export function extractSearchPaginationHasNextPage(responseText) {
  const parsedObjects = parseJsonPayloads(responseText);
  if (parsedObjects.length === 0) return null;
  return inspectPaginationContainers(parsedObjects).hasNextPage;
}

/** Picks the first defined non-null property from an object among candidate keys. */
function pick(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) {
      return obj[key];
    }
  }
  return undefined;
}

/** Extracts text string whether field is a plain string or `{ text: "..." }` object. */
function extractTextValue(val) {
  if (!val) return '';
  if (typeof val === 'string') return stripMetaPlaceholders(val);
  if (typeof val === 'object') {
    if (typeof val.text === 'string') return stripMetaPlaceholders(val.text);
    if (typeof val.markup === 'string') return stripMetaPlaceholders(val.markup);
    if (typeof val.value === 'string') return stripMetaPlaceholders(val.value);
  }
  return '';
}

/** Normalizes publisher platform names into canonical uppercase keys. */
export function normalizePlatforms(rawPlatforms) {
  if (!Array.isArray(rawPlatforms)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawPlatforms) {
    const upper = String(item || '')
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    if (!upper) continue;
    const canonical =
      upper === 'FB' ? 'FACEBOOK' : upper === 'IG' ? 'INSTAGRAM' : upper;
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

/** Maps canonical platform keys to UI display labels. */
export function formatPlatformLabels(platforms) {
  return (platforms || []).map((p) => PLATFORM_LABELS[p] || p);
}

/**
 * Checks whether an arbitrary JS object looks like a raw Meta Ad Library ad record.
 */
function isRawAdRecord(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  const archiveId = pick(node, 'ad_archive_id', 'adArchiveID', 'adArchiveId');
  const pageId = pick(node, 'page_id', 'pageID', 'pageId');
  const snapshot = pick(node, 'snapshot', 'ad_snapshot', 'adSnapshot');
  return Boolean(archiveId && (pageId || snapshot));
}

/**
 * Recursively walks a parsed JSON tree to extract all raw Meta ad records
 * (expanding `collated_results` / `collatedResults` while preserving collation counts).
 */
export function extractRawAdRecordsFromObject(root) {
  const results = [];
  const visited = new WeakSet();

  function walk(node, inheritedCollationCount = null) {
    if (!node || typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, inheritedCollationCount);
      }
      return;
    }

    // Check for collation container (e.g., { collated_results: [...], collation_count: 4 })
    const collated = pick(node, 'collated_results', 'collatedResults');
    const ownCollationCount = pick(node, 'collation_count', 'collationCount');
    const numericCollation =
      typeof ownCollationCount === 'number' && ownCollationCount > 0
        ? ownCollationCount
        : Array.isArray(collated) && collated.length > 0
          ? collated.length
          : inheritedCollationCount;

    if (Array.isArray(collated) && collated.length > 0) {
      for (const item of collated) {
        if (item && typeof item === 'object') {
          walk(item, numericCollation);
        }
      }
      // Continue walking other keys except collated_results to avoid duplicate work
    }

    if (isRawAdRecord(node)) {
      results.push({
        raw: node,
        collationCount:
          typeof ownCollationCount === 'number' && ownCollationCount > 0
            ? ownCollationCount
            : numericCollation || 1,
      });
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'collated_results' || key === 'collatedResults') continue;
      if (value && typeof value === 'object') {
        walk(value, inheritedCollationCount);
      }
    }
  }

  walk(root, null);
  return results;
}

/**
 * Normalizes a single raw Meta ad record into the tracker's canonical internal ad schema.
 */
export function normalizeRawAdRecord(raw, collationCountOverride = null) {
  const adArchiveId = String(pick(raw, 'ad_archive_id', 'adArchiveID', 'adArchiveId') || '').trim();
  if (!adArchiveId) return null;

  const snapshot = pick(raw, 'snapshot', 'ad_snapshot', 'adSnapshot') || {};
  const pageId = String(
    pick(raw, 'page_id', 'pageID', 'pageId') ||
      pick(snapshot, 'page_id', 'pageID', 'pageId') ||
      '',
  ).trim();
  const pageName = stripMetaPlaceholders(
    String(
      pick(raw, 'page_name', 'pageName') ||
        pick(snapshot, 'page_name', 'pageName') ||
        '',
    ),
  );

  const collationCountRaw = pick(raw, 'collation_count', 'collationCount');
  const collationCount = Math.max(
    1,
    Number(collationCountRaw) || Number(collationCountOverride) || 1,
  );

  const isActiveRaw = pick(raw, 'is_active', 'isActive');
  const startDate = normalizeMetaDate(
    pick(raw, 'start_date', 'startDate', 'start_date_formatted', 'startDateFormatted'),
  );
  const endDate = normalizeMetaDate(
    pick(raw, 'end_date', 'endDate', 'end_date_formatted', 'endDateFormatted'),
  );
  const platforms = normalizePlatforms(
    pick(raw, 'publisher_platform', 'publisherPlatform', 'publisher_platforms', 'publisherPlatforms') ||
      [],
  );

  // Extract top-level snapshot fields
  const snapshotBody = extractTextValue(pick(snapshot, 'body', 'ad_body', 'adBody'));
  const snapshotTitle = extractTextValue(pick(snapshot, 'title', 'link_title', 'linkTitle'));
  const snapshotCaption = extractTextValue(pick(snapshot, 'caption', 'link_caption', 'linkCaption'));
  const snapshotLinkDesc = extractTextValue(
    pick(snapshot, 'link_description', 'linkDescription'),
  );
  const snapshotCtaText = extractTextValue(pick(snapshot, 'cta_text', 'ctaText'));
  const linkUrl = String(pick(snapshot, 'link_url', 'linkUrl') || '').trim();
  const pageProfileUri = String(
    pick(snapshot, 'page_profile_uri', 'pageProfileUri', 'page_profile_picture_url', 'pageProfilePictureUrl') ||
      '',
  ).trim();

  // Extract extra_texts (dynamic creative / multi-text variations)
  const rawExtraTexts = pick(snapshot, 'extra_texts', 'extraTexts') || [];
  const extraTexts = [];
  if (Array.isArray(rawExtraTexts)) {
    for (const t of rawExtraTexts) {
      const cleaned = extractTextValue(t);
      if (cleaned) extraTexts.push(cleaned);
    }
  }

  const VIDEO_URL_KEYS = [
    'video_hd_url',
    'videoHdUrl',
    'video_sd_url',
    'videoSdUrl',
    'video_url',
    'videoUrl',
    'url',
    'watermarked_video_hd_url',
    'watermarkedVideoHdUrl',
    'watermarked_video_sd_url',
    'watermarkedVideoSdUrl',
  ];
  const VIDEO_POSTER_KEYS = [
    'video_preview_image_url',
    'videoPreviewImageUrl',
    'preview_image_url',
    'poster_url',
    'posterUrl',
  ];
  const CARD_IMAGE_URL_KEYS = [
    'original_image_url',
    'originalImageUrl',
    'resized_image_url',
    'resizedImageUrl',
    'image_url',
    'imageUrl',
    'watermarked_resized_image_url',
    'watermarkedResizedImageUrl',
  ];
  const IMAGE_URL_KEYS = [...CARD_IMAGE_URL_KEYS, 'url'];

  // Extract carousel / DCO cards
  const rawCards = pick(snapshot, 'cards', 'carousel_cards', 'carouselCards') || [];
  const cards = [];
  const cardCtaTexts = [];
  const imageUrls = [];
  const imageFallbackUrls = [];
  const videoUrls = [];
  const videoPosterUrls = [];

  const cleanHttpUrl = (url) => {
    if (typeof url !== 'string') return '';
    const cleaned = url.trim();
    return /^https?:\/\//i.test(cleaned) ? cleaned : '';
  };

  const pushUnique = (arr, url) => {
    const cleaned = cleanHttpUrl(url);
    if (cleaned && !arr.includes(cleaned)) arr.push(cleaned);
  };

  const collectUrlsByKeys = (obj, keys) => {
    const out = [];
    if (!obj || typeof obj !== 'object') return out;
    for (const key of keys) {
      pushUnique(out, obj[key]);
    }
    return out;
  };

  const addImageSlot = (candidates) => {
    if (!Array.isArray(candidates) || candidates.length === 0) return '';
    const primary = candidates[0];
    const fallbacks = candidates.slice(1);
    const existingIdx = imageUrls.indexOf(primary);
    if (existingIdx >= 0) {
      const targetFallbacks = imageFallbackUrls[existingIdx];
      for (const fb of fallbacks) {
        if (fb && fb !== primary && !targetFallbacks.includes(fb)) {
          targetFallbacks.push(fb);
        }
      }
    } else {
      imageUrls.push(primary);
      imageFallbackUrls.push(fallbacks.filter((fb) => fb && fb !== primary));
    }
    return primary;
  };

  const addVideoEntry = (vidObj) => {
    if (!vidObj || typeof vidObj !== 'object') return { videoUrl: '', posterUrl: '' };
    const vidCandidates = collectUrlsByKeys(vidObj, VIDEO_URL_KEYS);
    for (const u of vidCandidates) pushUnique(videoUrls, u);
    const posterCandidates = collectUrlsByKeys(vidObj, VIDEO_POSTER_KEYS);
    for (const u of posterCandidates) pushUnique(videoPosterUrls, u);
    return {
      videoUrl: vidCandidates[0] || '',
      posterUrl: posterCandidates[0] || '',
    };
  };

  if (Array.isArray(rawCards)) {
    for (const card of rawCards) {
      if (!card || typeof card !== 'object') continue;
      const cardTitle = extractTextValue(pick(card, 'title', 'link_title', 'linkTitle'));
      const cardBody = extractTextValue(pick(card, 'body', 'text'));
      const cardCaption = extractTextValue(pick(card, 'caption', 'link_caption', 'linkCaption'));
      const cardLinkDesc = extractTextValue(
        pick(card, 'link_description', 'linkDescription'),
      );
      const cardCta = extractTextValue(pick(card, 'cta_text', 'ctaText'));
      if (cardCta) cardCtaTexts.push(cardCta);

      const cardImageCandidates = collectUrlsByKeys(card, CARD_IMAGE_URL_KEYS);
      const cardImage = addImageSlot(cardImageCandidates);
      const { videoUrl: cardVideo, posterUrl: cardVideoPoster } = addVideoEntry(card);
      const cardLinkUrl = String(pick(card, 'link_url', 'linkUrl') || '').trim();

      cards.push({
        title: cardTitle,
        body: cardBody,
        caption: cardCaption,
        link_description: cardLinkDesc,
        image_url: cardImage,
        video_url: cardVideo,
        video_poster_url: cardVideoPoster,
        link_url: cardLinkUrl,
      });
    }
  }

  // Extract snapshot images & extra_images
  const rawImages = [
    ...(Array.isArray(pick(snapshot, 'images')) ? pick(snapshot, 'images') : []),
    ...(Array.isArray(pick(snapshot, 'extra_images', 'extraImages'))
      ? pick(snapshot, 'extra_images', 'extraImages')
      : []),
  ];
  for (const img of rawImages) {
    if (typeof img === 'string') {
      const cleaned = cleanHttpUrl(img);
      if (cleaned) addImageSlot([cleaned]);
    } else if (img && typeof img === 'object') {
      addImageSlot(collectUrlsByKeys(img, IMAGE_URL_KEYS));
    }
  }

  // Extract snapshot videos & extra_videos
  const rawVideos = [
    ...(Array.isArray(pick(snapshot, 'videos')) ? pick(snapshot, 'videos') : []),
    ...(Array.isArray(pick(snapshot, 'extra_videos', 'extraVideos'))
      ? pick(snapshot, 'extra_videos', 'extraVideos')
      : []),
  ];
  for (const vid of rawVideos) {
    addVideoEntry(vid);
  }

  // Fallback for reshared posts when top-level snapshot body/images/videos are empty
  const reshared = pick(snapshot, 'root_reshared_post', 'rootResharedPost');
  let resharedBody = '';
  if (reshared && typeof reshared === 'object') {
    if (!snapshotBody) {
      resharedBody = extractTextValue(
        pick(reshared, 'body', 'ad_body', 'adBody', 'text', 'message'),
      );
    }
    if (imageUrls.length === 0) {
      const resharedImages = [
        ...(Array.isArray(pick(reshared, 'images')) ? pick(reshared, 'images') : []),
        ...(Array.isArray(pick(reshared, 'extra_images', 'extraImages'))
          ? pick(reshared, 'extra_images', 'extraImages')
          : []),
      ];
      for (const img of resharedImages) {
        if (typeof img === 'string') {
          const cleaned = cleanHttpUrl(img);
          if (cleaned) addImageSlot([cleaned]);
        } else if (img && typeof img === 'object') {
          addImageSlot(collectUrlsByKeys(img, IMAGE_URL_KEYS));
        }
      }
    }
    if (videoUrls.length === 0) {
      const resharedVideos = [
        ...(Array.isArray(pick(reshared, 'videos')) ? pick(reshared, 'videos') : []),
        ...(Array.isArray(pick(reshared, 'extra_videos', 'extraVideos'))
          ? pick(reshared, 'extra_videos', 'extraVideos')
          : []),
      ];
      for (const vid of resharedVideos) {
        addVideoEntry(vid);
      }
    }
  }

  // Merge body text from top-level snapshot, non-boilerplate extra_texts, and carousel cards cleanly
  const cleanExtraTexts = extraTexts.filter((t) => !isMetaLeadFormBoilerplate(t));
  const mergedBody = mergeUniqueTexts([
    snapshotBody || resharedBody,
    ...cleanExtraTexts,
    ...cards.map((c) => c.body),
  ]);

  const mergedLinkTitle = mergeUniqueTexts(
    [snapshotTitle, ...cards.map((c) => c.title)],
    ' | ',
  );

  const mergedLinkCaption = mergeUniqueTexts(
    [snapshotCaption, ...cards.map((c) => c.caption)],
    ' | ',
  );

  const mergedLinkDesc = mergeUniqueTexts(
    [snapshotLinkDesc, ...cards.map((c) => c.link_description)],
    ' | ',
  );

  const ctaText = snapshotCtaText || cardCtaTexts[0] || '';

  const mediaType =
    videoUrls.length > 0
      ? 'video'
      : cards.length > 1 || imageUrls.length > 1
        ? 'carousel'
        : imageUrls.length > 0
          ? 'image'
          : 'unknown';

  return {
    ad_archive_id: adArchiveId,
    page_id: pageId,
    page_name: pageName,
    status: isActiveRaw === false ? 'ended' : 'active',
    is_active: isActiveRaw !== false,
    start_date: startDate,
    end_date: isActiveRaw === false ? endDate : null,
    collation_count: collationCount,
    platforms,
    body: mergedBody,
    link_title: mergedLinkTitle,
    link_caption: mergedLinkCaption,
    link_description: mergedLinkDesc,
    cta_text: ctaText,
    link_url: linkUrl || cards.find((c) => c.link_url)?.link_url || '',
    page_profile_uri: pageProfileUri,
    extra_texts: extraTexts,
    cards,
    media_type: mediaType,
    source_image_urls: imageUrls,
    source_image_fallback_urls: imageFallbackUrls,
    source_video_urls: videoUrls,
    source_video_poster_urls: videoPosterUrls,
    ad_library_url: `https://www.facebook.com/ads/library/?id=${encodeURIComponent(adArchiveId)}`,
    page_library_url: pageId
      ? `https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=TW&view_all_page_id=${encodeURIComponent(pageId)}`
      : '',
  };
}

/**
 * Merges a newly observed normalized ad record into an existing one (preserving max
 * collation_count and richest text/media/platform metadata).
 */
export function mergeNormalizedAd(existing, incoming) {
  if (!existing) return incoming;
  if (!incoming) return existing;

  existing.collation_count = Math.max(
    Number(existing.collation_count) || 1,
    Number(incoming.collation_count) || 1,
  );

  if (!existing.page_id && incoming.page_id) existing.page_id = incoming.page_id;
  if (!existing.page_name && incoming.page_name) existing.page_name = incoming.page_name;
  if (!existing.start_date && incoming.start_date) existing.start_date = incoming.start_date;
  if (!existing.body && incoming.body) existing.body = incoming.body;
  if (!existing.link_title && incoming.link_title) existing.link_title = incoming.link_title;
  if (!existing.link_caption && incoming.link_caption) existing.link_caption = incoming.link_caption;
  if (!existing.link_description && incoming.link_description) {
    existing.link_description = incoming.link_description;
  }
  if (!existing.cta_text && incoming.cta_text) existing.cta_text = incoming.cta_text;
  if (!existing.link_url && incoming.link_url) existing.link_url = incoming.link_url;
  if (!existing.page_profile_uri && incoming.page_profile_uri) {
    existing.page_profile_uri = incoming.page_profile_uri;
  }
  if (!existing.page_library_url && incoming.page_library_url) {
    existing.page_library_url = incoming.page_library_url;
  }

  const unionStrings = (base = [], extra = []) => {
    const out = Array.isArray(base) ? [...base] : [];
    for (const item of Array.isArray(extra) ? extra : []) {
      if (item && !out.includes(item)) out.push(item);
    }
    return out;
  };

  const mergeImageSlots = (
    baseUrls = [],
    baseFallbacks = [],
    extraUrls = [],
    extraFallbacks = [],
  ) => {
    const urls = [];
    const fallbacks = [];
    const idxByUrl = new Map();

    const addList = (listUrls, listFallbacks) => {
      const safeUrls = Array.isArray(listUrls) ? listUrls : [];
      const safeFallbacks = Array.isArray(listFallbacks) ? listFallbacks : [];
      for (let i = 0; i < safeUrls.length; i += 1) {
        const primary = safeUrls[i];
        if (!primary) continue;
        const fbList = Array.isArray(safeFallbacks[i]) ? safeFallbacks[i] : [];
        let idx = idxByUrl.get(primary);
        if (idx === undefined) {
          idx = urls.length;
          idxByUrl.set(primary, idx);
          urls.push(primary);
          fallbacks.push([]);
        }
        for (const fb of fbList) {
          if (fb && fb !== primary && !fallbacks[idx].includes(fb)) {
            fallbacks[idx].push(fb);
          }
        }
      }
    };

    addList(baseUrls, baseFallbacks);
    addList(extraUrls, extraFallbacks);
    return { urls, fallbacks };
  };

  const mergedImages = mergeImageSlots(
    existing.source_image_urls,
    existing.source_image_fallback_urls,
    incoming.source_image_urls,
    incoming.source_image_fallback_urls,
  );
  existing.source_image_urls = mergedImages.urls;
  existing.source_image_fallback_urls = mergedImages.fallbacks;
  existing.source_video_urls = unionStrings(existing.source_video_urls, incoming.source_video_urls);
  existing.source_video_poster_urls = unionStrings(
    existing.source_video_poster_urls,
    incoming.source_video_poster_urls,
  );
  existing.platforms = unionStrings(existing.platforms, incoming.platforms);
  existing.extra_texts = unionStrings(existing.extra_texts, incoming.extra_texts);

  if ((!existing.cards || existing.cards.length === 0) && incoming.cards?.length > 0) {
    existing.cards = incoming.cards;
  }

  if (existing.media_type === 'unknown') {
    existing.media_type =
      existing.source_video_urls.length > 0
        ? 'video'
        : (existing.cards?.length || 0) > 1 || existing.source_image_urls.length > 1
          ? 'carousel'
          : existing.source_image_urls.length > 0
            ? 'image'
            : 'unknown';
  }

  return existing;
}

/**
 * Parses a `/api/graphql` HTTP response body (handles Meta's `for (;;);` prefix and NDJSON chunks).
 * Returns deduplicated normalized ad records.
 */
export function parseGraphQLResponseText(responseText) {
  const parsedObjects = parseJsonPayloads(responseText);
  if (parsedObjects.length === 0) return [];
  return deduplicateNormalizedAds(parsedObjects);
}

/**
 * Parses initial SSR HTML from Meta Ad Library page, extracting embedded `<script type="application/json">`
 * payloads along with ad-search pagination metadata (`hasSearchConnection`, `hasNextPage`, `totalCount`).
 * Properly detects 0-ad pages whose `search_results_connection` has `edges: []` and no `ad_archive_id`.
 */
export function parseSsrHtmlWithMeta(html) {
  if (typeof html !== 'string' || !html) {
    return { ads: [], hasSearchConnection: false, hasNextPage: null, totalCount: null };
  }
  const parsedObjects = [];
  const scriptRe = /<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRe.exec(html)) !== null) {
    const content = match[1].trim();
    if (
      !content ||
      (!content.includes('ad_archive_id') &&
        !content.includes('adArchiveID') &&
        !content.includes('adArchiveId') &&
        !content.includes('search_results_connection') &&
        !content.includes('searchResultsConnection') &&
        !content.includes('ad_library_search_results') &&
        !content.includes('adLibrarySearchResults'))
    ) {
      continue;
    }
    try {
      parsedObjects.push(JSON.parse(content));
    } catch {
      // Ignore malformed script tag
    }
  }
  const { hasSearchConnection, hasNextPage, totalCount } =
    inspectPaginationContainers(parsedObjects);
  return {
    ads: deduplicateNormalizedAds(parsedObjects),
    hasSearchConnection,
    hasNextPage,
    totalCount,
  };
}

/**
 * Parses initial SSR HTML from Meta Ad Library page, extracting embedded `<script type="application/json">`
 * payloads and normalizing all ad records found.
 */
export function parseSsrHtml(html) {
  return parseSsrHtmlWithMeta(html).ads;
}

/**
 * Deduplicates and merges normalized ad records by `ad_archive_id` (keeping max collation_count and richest media/text).
 */
export function deduplicateNormalizedAds(parsedObjects) {
  const byId = new Map();

  for (const obj of parsedObjects) {
    const rawEntries = extractRawAdRecordsFromObject(obj);
    for (const { raw, collationCount } of rawEntries) {
      const normalized = normalizeRawAdRecord(raw, collationCount);
      if (!normalized) continue;
      const existing = byId.get(normalized.ad_archive_id);
      if (!existing) {
        byId.set(normalized.ad_archive_id, normalized);
      } else {
        mergeNormalizedAd(existing, normalized);
      }
    }
  }

  return Array.from(byId.values());
}

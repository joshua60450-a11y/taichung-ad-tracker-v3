import { chromium } from 'playwright';
import {
  deduplicateNormalizedAds,
  parseGraphQLResponseText,
  parseSsrHtml,
} from './graphql-parser.js';

/**
 * Meta Ad Library Playwright Crawler.
 *
 * Key guarantees:
 * 1. Intercepts BOTH initial SSR HTML JSON AND all `/api/graphql` network responses.
 * 2. Scrolls using `window.scrollTo(0, document.body.scrollHeight)` until end-of-results.
 * 3. Strictly determines `reachedEnd === true` ONLY when end-of-results indicators are verified
 *    OR scrollHeight + ad count genuinely stabilize without network/rate-limit errors.
 *    Downstream lifecycle reconciliation MUST refuse to mark ads `ended` unless `reachedEnd === true`.
 */

const END_OF_RESULTS_SELECTORS_AND_TEXT = [
  'End of results',
  '結果已到底',
  '沒有更多結果',
  '沒有相符的結果',
  'No results found',
  '沒有廣告符合你的搜尋條件',
];

const RATE_LIMIT_OR_BLOCK_SIGNALS = [
  'You’re Temporarily Blocked',
  'You are temporarily blocked',
  '你暫時遭到封鎖',
  '請稍後再試',
  'Something went wrong',
  '發生錯誤',
];

/**
 * Builds a Meta Ad Library URL for either a specific `view_all_page_id` or keyword search.
 */
export function buildAdLibraryUrl({
  pageId = null,
  query = null,
  activeStatus = 'active',
  country = 'TW',
  searchType = null,
}) {
  const params = new URLSearchParams({
    active_status: activeStatus,
    ad_type: 'all',
    country,
    media_type: 'all',
  });
  if (pageId) {
    params.set('view_all_page_id', String(pageId));
    params.set('search_type', 'page');
  } else if (query) {
    const trimmed = String(query).trim();
    params.set('q', trimmed);
    // Single contiguous Chinese brand/project names MUST use keyword_exact_phrase;
    // keyword_unordered splits 2-char names (e.g. 親家 -> 親 + 家) and returns thousands of unrelated spam ads.
    const resolvedType =
      searchType || (/\s/.test(trimmed) ? 'keyword_unordered' : 'keyword_exact_phrase');
    params.set('search_type', resolvedType);
  }
  return `https://www.facebook.com/ads/library/?${params.toString()}`;
}

/**
 * Creates a reusable Playwright Chromium browser + context configured for Taiwan locale.
 */
export async function launchCrawlerBrowser({ headless = true } = {}) {
  const browser = await chromium.launch({
    headless,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-setuid-sandbox',
    ],
  });
  const context = await browser.newContext({
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    viewport: { width: 1440, height: 960 },
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  return { browser, context };
}

/**
 * Crawls a single Meta Ad Library page (either by `pageId` or search `query`).
 *
 * @returns {Promise<{
 *   ads: Array<object>,
 *   reachedEnd: boolean,
 *   endReason: string,
 *   scrollCount: number,
 *   graphqlResponses: number,
 *   error: string | null,
 *   url: string
 * }>}
 */
export async function crawlAdLibraryTarget(
  context,
  {
    pageId = null,
    query = null,
    activeStatus = 'active',
    maxScrolls = 80,
    scrollWaitMs = 1800,
    stagnantLimit = 4,
  },
) {
  const url = buildAdLibraryUrl({ pageId, query, activeStatus });
  let page;
  try {
    page = await context.newPage();
  } catch (err) {
    return {
      ads: [],
      reachedEnd: false,
      endReason: 'browser_closed',
      scrollCount: 0,
      graphqlResponses: 0,
      error: err.message,
      url,
    };
  }

  const capturedById = new Map();
  let graphqlResponses = 0;
  let sawRateLimit = false;
  let lastGraphqlAt = Date.now();
  let hasNextPageSignal = null;

  const mergeAds = (ads) => {
    for (const ad of ads) {
      if (!ad?.ad_archive_id) continue;
      if (pageId && ad.page_id && ad.page_id !== String(pageId)) continue;
      const existing = capturedById.get(ad.ad_archive_id);
      if (!existing) {
        capturedById.set(ad.ad_archive_id, ad);
      } else {
        existing.collation_count = Math.max(existing.collation_count, ad.collation_count);
      }
    }
  };

  // Intercept /api/graphql network responses
  page.on('response', async (response) => {
    try {
      const reqUrl = response.url();
      if (!reqUrl.includes('/api/graphql')) return;
      if (response.status() === 429) {
        sawRateLimit = true;
        return;
      }
      if (response.status() >= 400) return;

      const text = await response.text();
      graphqlResponses += 1;
      lastGraphqlAt = Date.now();

      // Detect GraphQL page_info.has_next_page === false if present
      if (/"has_next_page"\s*:\s*false/i.test(text) || /"hasNextPage"\s*:\s*false/i.test(text)) {
        hasNextPageSignal = false;
      } else if (/"has_next_page"\s*:\s*true/i.test(text) || /"hasNextPage"\s*:\s*true/i.test(text)) {
        hasNextPageSignal = true;
      }

      const ads = parseGraphQLResponseText(text);
      mergeAds(ads);
    } catch {
      // Response body may be unavailable if navigation closed; ignore safely
    }
  });

  let reachedEnd = false;
  let endReason = 'incomplete';
  let scrollCount = 0;
  let error = null;

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForTimeout(2500);

    // 1. Parse initial SSR JSON from HTML
    const initialHtml = await page.content();
    mergeAds(parseSsrHtml(initialHtml));

    // Check if blocked or rate-limited right away
    const initialText = await page.evaluate(() => document.body?.innerText || '');
    if (RATE_LIMIT_OR_BLOCK_SIGNALS.some((s) => initialText.includes(s))) {
      sawRateLimit = true;
      return {
        ads: Array.from(capturedById.values()),
        reachedEnd: false,
        endReason: 'rate_limited',
        scrollCount: 0,
        graphqlResponses,
        error: 'Meta Ad Library returned rate-limit or block notice',
        url,
      };
    }

    // 2. Scroll to bottom repeatedly using `window.scrollTo(0, document.body.scrollHeight)`
    let lastScrollHeight = 0;
    let lastAdCount = capturedById.size;
    let stagnantRounds = 0;

    for (let i = 0; i < maxScrolls; i += 1) {
      if (sawRateLimit) {
        reachedEnd = false;
        endReason = 'rate_limited';
        break;
      }

      const pageState = await page.evaluate((endTexts) => {
        const bodyText = document.body?.innerText || '';
        const hasEndMarker = endTexts.some((t) => bodyText.includes(t));
        const hasSpinner = Boolean(
          document.querySelector('[role="progressbar"], [aria-label*="Loading"], [aria-label*="載入"]'),
        );
        return {
          scrollHeight: document.body?.scrollHeight || 0,
          hasEndMarker,
          hasSpinner,
        };
      }, END_OF_RESULTS_SELECTORS_AND_TEXT);

      if (pageState.hasEndMarker && !pageState.hasSpinner) {
        reachedEnd = true;
        endReason = 'end_marker_detected';
        break;
      }

      if (hasNextPageSignal === false && !pageState.hasSpinner && i >= 1) {
        reachedEnd = true;
        endReason = 'graphql_has_next_page_false';
        break;
      }

      // Mandatory scrolling method: window.scrollTo(0, document.body.scrollHeight)
      await page.evaluate(() => {
        window.scrollTo(0, document.body.scrollHeight);
      });
      scrollCount += 1;
      await page.waitForTimeout(scrollWaitMs);

      const nextScrollHeight = await page.evaluate(() => document.body?.scrollHeight || 0);
      const nextAdCount = capturedById.size;

      if (nextScrollHeight === lastScrollHeight && nextAdCount === lastAdCount) {
        stagnantRounds += 1;
        // Wait a little extra if a GraphQL request just arrived
        if (Date.now() - lastGraphqlAt < scrollWaitMs) {
          await page.waitForTimeout(1000);
        }
        if (stagnantRounds >= stagnantLimit) {
          // Verify no spinner and no rate-limit before declaring reachedEnd
          const finalCheck = await page.evaluate(
            ({ endTexts, blockTexts }) => {
              const text = document.body?.innerText || '';
              return {
                hasEndMarker: endTexts.some((t) => text.includes(t)),
                hasBlock: blockTexts.some((t) => text.includes(t)),
                hasSpinner: Boolean(document.querySelector('[role="progressbar"]')),
              };
            },
            {
              endTexts: END_OF_RESULTS_SELECTORS_AND_TEXT,
              blockTexts: RATE_LIMIT_OR_BLOCK_SIGNALS,
            },
          );
          if (finalCheck.hasBlock) {
            sawRateLimit = true;
            reachedEnd = false;
            endReason = 'rate_limited';
          } else if (!finalCheck.hasSpinner) {
            reachedEnd = true;
            endReason = finalCheck.hasEndMarker ? 'end_marker_detected' : 'scroll_stabilized';
          } else {
            reachedEnd = false;
            endReason = 'spinner_stuck';
          }
          break;
        }
      } else {
        stagnantRounds = 0;
        lastScrollHeight = nextScrollHeight;
        lastAdCount = nextAdCount;
      }
    }

    if (!reachedEnd && endReason === 'incomplete' && scrollCount >= maxScrolls) {
      endReason = 'max_scrolls_reached';
    }
  } catch (err) {
    error = err.message;
    reachedEnd = false;
    endReason = 'navigation_error';
  } finally {
    await page.close().catch(() => {});
  }

  return {
    ads: deduplicateNormalizedAds([]).concat(Array.from(capturedById.values())),
    reachedEnd,
    endReason,
    scrollCount,
    graphqlResponses,
    error,
    url,
  };
}

import { chromium } from 'playwright';
import {
  detectAuthExpiredOnPage,
  inspectStorageStateFile,
  isContextAuthenticated,
} from './fb-auth.js';
import {
  detectGraphQLRateLimitOrError,
  extractSearchPaginationHasNextPage,
  mergeNormalizedAd,
  parseGraphQLResponseText,
  parseSsrHtmlWithMeta,
} from './graphql-parser.js';

/**
 * Meta Ad Library Playwright Crawler.
 *
 * Key guarantees:
 * 1. Intercepts BOTH initial SSR HTML JSON AND all `/api/graphql` network responses.
 * 2. Fast-paths single-page and 0-ad results directly from SSR `has_next_page: false` with 0 scrolls.
 * 3. Scrolls using `window.scrollTo(0, document.body.scrollHeight)` until end-of-results.
 * 4. Detects silent HTTP 200 GraphQL rate limits (e.g. `code: 1675004`) and stalled pagination
 *    (`has_next_page === true` without progress), strictly refusing to mark `reachedEnd = true`.
 *    Downstream lifecycle reconciliation MUST refuse to mark ads `ended` unless `reachedEnd === true`.
 */

const END_OF_RESULTS_SELECTORS_AND_TEXT = [
  'End of results',
  '結果已到底',
  '沒有更多結果',
  '沒有相符的結果',
  'No results found',
  'No ads match your search criteria',
  '沒有廣告符合你的搜尋條件',
];

const HARD_BLOCK_SIGNALS = [
  'You’re Temporarily Blocked',
  'You are temporarily blocked',
  '你暫時遭到封鎖',
];

const RATE_LIMIT_OR_BLOCK_SIGNALS = [
  ...HARD_BLOCK_SIGNALS,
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
    params.set('is_targeted_country', 'false');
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
 * Creates a reusable Playwright Chromium browser + context configured for Taiwan locale,
 * matching Chrome User-Agent version dynamically and blocking heavy media/font/telemetry assets.
 * Optionally attaches a local authenticated Facebook storageState when valid.
 */
export async function launchCrawlerBrowser({
  headless = true,
  blockHeavyAssets = true,
  executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined,
  storageStatePath = null,
} = {}) {
  const launchOpts = {
    headless,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-setuid-sandbox',
    ],
  };
  if (executablePath) {
    launchOpts.executablePath = executablePath;
  }

  const browser = await chromium.launch(launchOpts);
  const rawVersion = String(browser.version?.() || '').trim();
  const chromeVersion =
    rawVersion.replace(/^HeadlessChrome\//i, '').match(/\d+(?:\.\d+){1,3}/)?.[0] || '131.0.0.0';
  const platformToken =
    process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64';

  const contextOpts = {
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    viewport: { width: 1440, height: 960 },
    userAgent: `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`,
  };

  let loadedAuth = false;
  if (storageStatePath && inspectStorageStateFile(storageStatePath).valid) {
    contextOpts.storageState = storageStatePath;
    loadedAuth = true;
  }

  const context = await browser.newContext(contextOpts);

  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  if (blockHeavyAssets !== false) {
    await context.route('**/*', (route) => {
      const req = route.request();
      const resourceType = req.resourceType();
      const reqUrl = req.url();
      if (
        resourceType === 'media' ||
        resourceType === 'font' ||
        resourceType === 'image' ||
        reqUrl.includes('/ajax/bz')
      ) {
        return route.abort();
      }
      return route.continue();
    });
  }

  return { browser, context, authenticated: loadedAuth };
}

/**
 * Crawls a single Meta Ad Library page (either by `pageId` or search `query`).
 *
 * @returns {Promise<{
 *   ads: Array<object>,
 *   reachedEnd: boolean,
 *   endReason: string,
 *   authExpired: boolean,
 *   scrollCount: number,
 *   graphqlResponses: number,
 *   expectedTotalCount: number | null,
 *   rateLimitCode: number | null,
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
    country = 'TW',
    maxScrolls = 80,
    scrollWaitMs = 1800,
    initialWaitMs = 2500,
    stagnantLimit = 4,
    expectAuth = false,
  },
) {
  const url = buildAdLibraryUrl({ pageId, query, activeStatus, country });
  let page;
  try {
    page = await context.newPage();
  } catch (err) {
    return {
      ads: [],
      reachedEnd: false,
      endReason: 'browser_closed',
      authExpired: false,
      scrollCount: 0,
      graphqlResponses: 0,
      expectedTotalCount: null,
      rateLimitCode: null,
      error: err.message,
      url,
    };
  }

  const capturedById = new Map();
  let graphqlResponses = 0;
  let sawRateLimit = false;
  let rateLimitCode = null;
  let rateLimitError = null;
  let lastCriticalGraphqlError = null;
  let sawGraphqlHttpError = false;
  let lastGraphqlHttpError = null;
  let sawValidSearchConnection = false;
  let expectedTotalCount = null;
  let lastGraphqlAt = Date.now();
  let hasNextPageSignal = null;
  let lastDocumentStatus = null;
  const pendingResponseTasks = new Set();

  const flushPendingResponses = async () => {
    while (pendingResponseTasks.size > 0) {
      await Promise.allSettled([...pendingResponseTasks]);
    }
  };

  const readStableContent = async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await page.waitForLoadState?.('domcontentloaded', { timeout: 15_000 }).catch(() => {});
        return await page.content();
      } catch (err) {
        if (
          /navigating|Execution context was destroyed/i.test(err?.message || '') &&
          attempt < 4
        ) {
          await page.waitForTimeout(Math.min(400, Math.max(10, initialWaitMs)));
          continue;
        }
        throw err;
      }
    }
    return '';
  };

  const mergeAds = (ads) => {
    for (const ad of ads) {
      if (!ad?.ad_archive_id) continue;
      if (pageId && ad.page_id && String(ad.page_id) !== String(pageId)) continue;
      const existing = capturedById.get(ad.ad_archive_id);
      if (!existing) {
        capturedById.set(ad.ad_archive_id, ad);
      } else {
        mergeNormalizedAd(existing, ad);
      }
    }
  };

  // Intercept /api/graphql network responses (and track main document status for rd_challenge redirects)
  page.on('response', (response) => {
    const reqUrl = response.url();
    const req = response.request?.();
    if (req?.resourceType?.() === 'document') {
      lastDocumentStatus = response.status();
    }
    if (!reqUrl.includes('/api/graphql')) return;

    const friendlyName = req?.headers?.()['x-fb-friendly-name'] || '';
    const postData = req?.postData?.() || '';
    if (
      friendlyName === 'AdLibraryFilterContextProviderQuery' ||
      postData.includes('AdLibraryFilterContextProviderQuery')
    ) {
      return;
    }

    const task = (async () => {
      try {
        if (response.status() === 429) {
          sawRateLimit = true;
          rateLimitCode = 429;
          rateLimitError = 'HTTP 429 from /api/graphql';
          return;
        }
        if (response.status() >= 400) {
          sawGraphqlHttpError = true;
          lastGraphqlHttpError = `HTTP ${response.status()} from /api/graphql`;
          return;
        }

        const text = await response.text();
        const gqlErr = detectGraphQLRateLimitOrError(text);
        if (gqlErr.isRateLimited) {
          sawRateLimit = true;
          rateLimitCode = gqlErr.code ?? rateLimitCode;
          rateLimitError = gqlErr.message || 'Meta GraphQL rate limit exceeded';
          return;
        }
        if (gqlErr.hasCriticalError) {
          lastCriticalGraphqlError =
            gqlErr.message || `GraphQL critical error (code=${gqlErr.code ?? 'unknown'})`;
          return;
        }

        graphqlResponses += 1;
        lastGraphqlAt = Date.now();

        // Strictly detect ad-search container page_info.has_next_page
        const pageHasNext = extractSearchPaginationHasNextPage(text);
        if (pageHasNext !== null) {
          hasNextPageSignal = pageHasNext;
          sawValidSearchConnection = true;
        }

        const ads = parseGraphQLResponseText(text);
        if (ads.length > 0) {
          sawValidSearchConnection = true;
        }
        mergeAds(ads);
      } catch {
        // Response body may be unavailable if navigation closed; ignore safely
      }
    })();

    pendingResponseTasks.add(task);
    task.finally(() => {
      pendingResponseTasks.delete(task);
    });
  });

  let reachedEnd = false;
  let endReason = 'incomplete';
  let scrollCount = 0;
  let error = null;

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });

    // 1. Parse initial SSR JSON immediately; wait only if Meta served an initial 403 rd_challenge redirect or client-only hydration
    let ssr = parseSsrHtmlWithMeta(await readStableContent());
    if (!ssr.hasSearchConnection || lastDocumentStatus === 403) {
      const waitBudgetMs = lastDocumentStatus === 403 ? Math.max(initialWaitMs, 5000) : initialWaitMs;
      const pollMs = Math.min(400, Math.max(5, initialWaitMs));
      const deadline = Date.now() + waitBudgetMs;
      while (!ssr.hasSearchConnection && Date.now() < deadline) {
        await page.waitForTimeout(pollMs);
        ssr = parseSsrHtmlWithMeta(await readStableContent());
      }
    }

    mergeAds(ssr.ads);
    if (ssr.hasSearchConnection) {
      sawValidSearchConnection = true;
      if (ssr.totalCount !== null) {
        expectedTotalCount = ssr.totalCount;
      }
      if (hasNextPageSignal === null && ssr.hasNextPage !== null) {
        hasNextPageSignal = ssr.hasNextPage;
      }
    }

    await flushPendingResponses();

    // Check if authenticated session expired before trusting 0-ad / SSR fast-paths
    const initialText = await page.evaluate(() => document.body?.innerText || '');
    if (expectAuth) {
      const hasAuthCookies = await isContextAuthenticated(context);
      const currentUrl = typeof page.url === 'function' ? page.url() : url;
      if (
        detectAuthExpiredOnPage({
          url: currentUrl,
          bodyText: initialText,
          hasAuthCookies,
        })
      ) {
        return {
          ads: [],
          reachedEnd: false,
          endReason: 'auth_expired',
          authExpired: true,
          scrollCount: 0,
          graphqlResponses,
          expectedTotalCount: null,
          rateLimitCode: null,
          error: 'Facebook authenticated session expired or requires checkpoint',
          url,
        };
      }
    }

    const initialHardBlock = HARD_BLOCK_SIGNALS.some((s) => initialText.includes(s));
    const initialSoftBlock =
      !sawValidSearchConnection && RATE_LIMIT_OR_BLOCK_SIGNALS.some((s) => initialText.includes(s));

    if (sawRateLimit || initialHardBlock || initialSoftBlock) {
      sawRateLimit = true;
      return {
        ads: Array.from(capturedById.values()),
        reachedEnd: false,
        endReason: 'rate_limited',
        authExpired: false,
        scrollCount: 0,
        graphqlResponses,
        expectedTotalCount,
        rateLimitCode,
        error: rateLimitError || 'Meta Ad Library returned rate-limit or block notice',
        url,
      };
    }

    const hasZeroCountMismatch =
      expectedTotalCount !== null && expectedTotalCount > 0 && capturedById.size === 0;

    // SSR fast-path: single-page or 0-ad results already confirmed complete by SSR!
    if (
      sawValidSearchConnection &&
      hasNextPageSignal === false &&
      !sawRateLimit &&
      !sawGraphqlHttpError &&
      !hasZeroCountMismatch
    ) {
      return {
        ads: Array.from(capturedById.values()),
        reachedEnd: true,
        endReason: 'ssr_has_next_page_false',
        authExpired: false,
        scrollCount: 0,
        graphqlResponses,
        expectedTotalCount,
        rateLimitCode: null,
        error: null,
        url,
      };
    }

    // 2. Scroll to bottom repeatedly using `window.scrollTo(0, document.body.scrollHeight)`
    let lastScrollHeight = 0;
    let lastAdCount = capturedById.size;
    let stagnantRounds = 0;

    for (let i = 0; i < maxScrolls; i += 1) {
      await flushPendingResponses();

      if (sawRateLimit) {
        reachedEnd = false;
        endReason = 'rate_limited';
        error = rateLimitError || 'Meta Ad Library rate limit exceeded';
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

      const zeroMismatchNow =
        expectedTotalCount !== null && expectedTotalCount > 0 && capturedById.size === 0;

      if (pageState.hasEndMarker && !pageState.hasSpinner && !zeroMismatchNow && !(sawGraphqlHttpError && capturedById.size === 0)) {
        reachedEnd = true;
        endReason = 'end_marker_detected';
        break;
      }

      if (hasNextPageSignal === false && !pageState.hasSpinner && !zeroMismatchNow && !(sawGraphqlHttpError && capturedById.size === 0)) {
        await page.waitForTimeout(250);
        await flushPendingResponses();
        if (sawRateLimit) {
          reachedEnd = false;
          endReason = 'rate_limited';
          error = rateLimitError || 'Meta Ad Library rate limit exceeded';
          break;
        }
        const zeroMismatchAfterWait =
          expectedTotalCount !== null && expectedTotalCount > 0 && capturedById.size === 0;
        if (hasNextPageSignal === false && !zeroMismatchAfterWait && !(sawGraphqlHttpError && capturedById.size === 0)) {
          reachedEnd = true;
          endReason = 'graphql_has_next_page_false';
          break;
        }
      }

      // Mandatory scrolling method: window.scrollTo(0, document.body.scrollHeight)
      await page.evaluate(() => {
        window.scrollTo(0, document.body.scrollHeight);
      });
      scrollCount += 1;
      await page.waitForTimeout(scrollWaitMs);
      await flushPendingResponses();

      if (sawRateLimit) {
        reachedEnd = false;
        endReason = 'rate_limited';
        error = rateLimitError || 'Meta Ad Library rate limit exceeded';
        break;
      }

      const nextScrollHeight = await page.evaluate(() => document.body?.scrollHeight || 0);
      const nextAdCount = capturedById.size;

      if (nextScrollHeight === lastScrollHeight && nextAdCount === lastAdCount) {
        stagnantRounds += 1;
        // Wait a little extra if a GraphQL request just arrived
        if (Date.now() - lastGraphqlAt < scrollWaitMs) {
          await page.waitForTimeout(1000);
          await flushPendingResponses();
        }
        if (stagnantRounds >= stagnantLimit) {
          await flushPendingResponses();
          // Verify no spinner and no rate-limit before declaring reachedEnd
          const finalCheck = await page.evaluate(
            ({ endTexts, hardBlockTexts, blockTexts }) => {
              const text = document.body?.innerText || '';
              return {
                hasEndMarker: endTexts.some((t) => text.includes(t)),
                hasHardBlock: hardBlockTexts.some((t) => text.includes(t)),
                hasSoftBlock: blockTexts.some((t) => text.includes(t)),
                hasSpinner: Boolean(
                  document.querySelector('[role="progressbar"], [aria-label*="Loading"], [aria-label*="載入"]'),
                ),
              };
            },
            {
              endTexts: END_OF_RESULTS_SELECTORS_AND_TEXT,
              hardBlockTexts: HARD_BLOCK_SIGNALS,
              blockTexts: RATE_LIMIT_OR_BLOCK_SIGNALS,
            },
          );
          const zeroMismatchFinal =
            expectedTotalCount !== null && expectedTotalCount > 0 && capturedById.size === 0;
          if (
            sawRateLimit ||
            finalCheck.hasHardBlock ||
            (!sawValidSearchConnection && finalCheck.hasSoftBlock)
          ) {
            sawRateLimit = true;
            reachedEnd = false;
            endReason = 'rate_limited';
            error = rateLimitError || 'Meta Ad Library returned rate-limit or block notice';
          } else if (finalCheck.hasSpinner) {
            reachedEnd = false;
            endReason = 'spinner_stuck';
          } else if (sawGraphqlHttpError && capturedById.size === 0) {
            reachedEnd = false;
            endReason = 'graphql_http_error';
            error = lastGraphqlHttpError || 'GraphQL returned HTTP error with 0 ads captured';
          } else if (zeroMismatchFinal) {
            reachedEnd = false;
            endReason = 'expected_count_mismatch';
            error = `Meta reported count=${expectedTotalCount} but 0 ads were parsed`;
          } else if (hasNextPageSignal === true && !finalCheck.hasEndMarker) {
            reachedEnd = false;
            endReason = 'pagination_stalled';
            error =
              lastCriticalGraphqlError ||
              'Pagination stalled while Meta still reported has_next_page=true';
          } else if (!sawValidSearchConnection && capturedById.size === 0 && !finalCheck.hasEndMarker) {
            reachedEnd = false;
            endReason = 'search_connection_missing';
            error =
              lastCriticalGraphqlError ||
              'No valid Ad Library search connection or end marker observed';
          } else {
            reachedEnd = true;
            endReason = finalCheck.hasEndMarker ? 'end_marker_detected' : 'scroll_stabilized';
          }
          break;
        }
      } else {
        stagnantRounds = 0;
        lastScrollHeight = nextScrollHeight;
        lastAdCount = nextAdCount;
      }
    }

    if (!reachedEnd && endReason === 'incomplete') {
      await flushPendingResponses();
      const zeroMismatchPost =
        expectedTotalCount !== null && expectedTotalCount > 0 && capturedById.size === 0;
      if (sawRateLimit) {
        endReason = 'rate_limited';
        error = rateLimitError || 'Meta Ad Library rate limit exceeded';
      } else if (sawGraphqlHttpError && capturedById.size === 0) {
        endReason = 'graphql_http_error';
        error = lastGraphqlHttpError || 'GraphQL returned HTTP error with 0 ads captured';
      } else if (zeroMismatchPost) {
        endReason = 'expected_count_mismatch';
        error = `Meta reported count=${expectedTotalCount} but 0 ads were parsed`;
      } else if (hasNextPageSignal === false) {
        const hasSpinner = await page.evaluate(() =>
          Boolean(
            document.querySelector('[role="progressbar"], [aria-label*="Loading"], [aria-label*="載入"]'),
          ),
        );
        if (!hasSpinner) {
          reachedEnd = true;
          endReason = 'graphql_has_next_page_false';
        }
      }
      if (!reachedEnd && endReason === 'incomplete' && scrollCount >= maxScrolls) {
        endReason = 'max_scrolls_reached';
      }
    }
  } catch (err) {
    error = err.message;
    reachedEnd = false;
    endReason = 'navigation_error';
  } finally {
    await flushPendingResponses().catch(() => {});
    await page.close().catch(() => {});
  }

  return {
    ads: Array.from(capturedById.values()),
    reachedEnd,
    endReason,
    authExpired: false,
    scrollCount,
    graphqlResponses,
    expectedTotalCount,
    rateLimitCode,
    error,
    url,
  };
}

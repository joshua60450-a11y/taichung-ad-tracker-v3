import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { crawlAdLibraryTarget } from '../src/crawler/meta-ad-library.js';

function createMockContext({
  html = '<html><body></body></html>',
  bodyText = '',
  scrollHeight = 1200,
  hasSpinner = false,
  onScroll = null,
} = {}) {
  const listeners = new Map();
  let currentHtml = html;
  let currentBodyText = bodyText;
  let currentScrollHeight = scrollHeight;
  let currentHasSpinner = hasSpinner;
  let scrollCalls = 0;

  const page = {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
    },
    emitResponse({ url = 'https://www.facebook.com/api/graphql/', status = 200, text = '', delayMs = 0 }) {
      const response = {
        url: () => url,
        status: () => status,
        text: async () => {
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          return text;
        },
      };
      for (const fn of listeners.get('response') || []) {
        fn(response);
      }
    },
    async goto() {},
    async waitForTimeout(ms) {
      if (ms > 0) await new Promise((r) => setTimeout(r, Math.min(ms, 20)));
    },
    async content() {
      return currentHtml;
    },
    async evaluate(fn, arg) {
      const fnStr = fn.toString();
      if (fnStr.includes('window.scrollTo')) {
        scrollCalls += 1;
        if (onScroll) {
          onScroll(scrollCalls, {
            emitResponse: (opts) => page.emitResponse(opts),
            setBodyText: (t) => {
              currentBodyText = t;
            },
            setScrollHeight: (h) => {
              currentScrollHeight = h;
            },
            setHasSpinner: (s) => {
              currentHasSpinner = s;
            },
            setHtml: (h) => {
              currentHtml = h;
            },
          });
        }
        return undefined;
      }
      if (fnStr.includes('hasHardBlock')) {
        return {
          hasEndMarker: arg.endTexts.some((t) => currentBodyText.includes(t)),
          hasHardBlock: arg.hardBlockTexts.some((t) => currentBodyText.includes(t)),
          hasSoftBlock: arg.blockTexts.some((t) => currentBodyText.includes(t)),
          hasSpinner: currentHasSpinner,
        };
      }
      if (fnStr.includes('hasEndMarker')) {
        return {
          scrollHeight: currentScrollHeight,
          hasEndMarker: arg.some((t) => currentBodyText.includes(t)),
          hasSpinner: currentHasSpinner,
        };
      }
      if (fnStr.includes('progressbar')) {
        return currentHasSpinner;
      }
      if (fnStr.includes('document.body?.innerText')) {
        return currentBodyText;
      }
      if (fnStr.includes('document.body?.scrollHeight')) {
        return currentScrollHeight;
      }
      return undefined;
    },
    async close() {},
  };

  return {
    page,
    context: {
      newPage: async () => page,
    },
  };
}

function makeSsrHtml({ count, hasNextPage, ads = [] }) {
  const payload = {
    data: {
      ad_library_main: {
        search_results_connection: {
          count,
          page_info: { end_cursor: hasNextPage ? 'CURSOR_NEXT' : '', has_next_page: hasNextPage },
          edges: ads.map((ad) => ({ node: { collated_results: [ad] } })),
        },
      },
    },
  };
  return `<!doctype html><html><body><script type="application/json">${JSON.stringify(payload)}</script></body></html>`;
}

describe('Meta Ad Library Crawler Reliability & Fast-Paths', () => {
  it('fast-paths single-page and 0-ad SSR pages with has_next_page=false in 0 scrolls', async () => {
    const singleMock = createMockContext({
      html: makeSsrHtml({
        count: 2,
        hasNextPage: false,
        ads: [
          { ad_archive_id: '111', page_id: '145376481997044', snapshot: { body: { text: '測試廣告A' } } },
          { ad_archive_id: '222', page_id: '145376481997044', snapshot: { body: { text: '測試廣告B' } } },
        ],
      }),
    });
    const resSingle = await crawlAdLibraryTarget(singleMock.context, {
      pageId: '145376481997044',
      scrollWaitMs: 5,
      initialWaitMs: 5,
    });
    assert.equal(resSingle.reachedEnd, true);
    assert.equal(resSingle.endReason, 'ssr_has_next_page_false');
    assert.equal(resSingle.scrollCount, 0);
    assert.equal(resSingle.expectedTotalCount, 2);
    assert.equal(resSingle.ads.length, 2);

    const zeroMock = createMockContext({
      html: makeSsrHtml({ count: 0, hasNextPage: false, ads: [] }),
      bodyText: 'No ads match your search criteria',
    });
    const resZero = await crawlAdLibraryTarget(zeroMock.context, {
      pageId: '378382575351446',
      scrollWaitMs: 5,
      initialWaitMs: 5,
    });
    assert.equal(resZero.reachedEnd, true);
    assert.equal(resZero.endReason, 'ssr_has_next_page_false');
    assert.equal(resZero.scrollCount, 0);
    assert.equal(resZero.expectedTotalCount, 0);
    assert.equal(resZero.ads.length, 0);
  });

  it('detects silent HTTP 200 GraphQL code 1675004 rate limit and strictly refuses reachedEnd=true', async () => {
    const mock = createMockContext({
      html: makeSsrHtml({
        count: 50,
        hasNextPage: true,
        ads: [
          { ad_archive_id: '301', page_id: '366726684110100', snapshot: { body: { text: '廣告1' } } },
        ],
      }),
      bodyText: '大陸建設・丽格 ~50 results',
      onScroll(scrollNum, ctrl) {
        if (scrollNum === 1) {
          ctrl.emitResponse({
            status: 200,
            text: JSON.stringify({
              errors: [{ message: 'Rate limit exceeded', severity: 'CRITICAL', code: 1675004 }],
              extensions: { is_final: true },
            }),
          });
        }
      },
    });

    const res = await crawlAdLibraryTarget(mock.context, {
      pageId: '366726684110100',
      maxScrolls: 10,
      scrollWaitMs: 5,
      initialWaitMs: 5,
      stagnantLimit: 2,
    });
    assert.equal(res.reachedEnd, false);
    assert.equal(res.endReason, 'rate_limited');
    assert.equal(res.rateLimitCode, 1675004);
    assert.match(res.error || '', /Rate limit exceeded/i);
  });

  it('returns pagination_stalled (reachedEnd=false) when has_next_page=true stalls without end marker', async () => {
    const mock = createMockContext({
      html: makeSsrHtml({
        count: 50,
        hasNextPage: true,
        ads: [
          { ad_archive_id: '401', page_id: '366726684110100', snapshot: { body: { text: '廣告1' } } },
        ],
      }),
      bodyText: '大陸建設・丽格 ~50 results',
    });

    const res = await crawlAdLibraryTarget(mock.context, {
      pageId: '366726684110100',
      maxScrolls: 10,
      scrollWaitMs: 5,
      initialWaitMs: 5,
      stagnantLimit: 2,
    });
    assert.equal(res.reachedEnd, false);
    assert.equal(res.endReason, 'pagination_stalled');
  });

  it('awaits slow async /api/graphql responses before finishing pagination cleanly', async () => {
    const mock = createMockContext({
      html: makeSsrHtml({
        count: 2,
        hasNextPage: true,
        ads: [
          { ad_archive_id: '501', page_id: '999000', snapshot: { body: { text: '第一頁廣告' } } },
        ],
      }),
      onScroll(scrollNum, ctrl) {
        if (scrollNum === 1) {
          ctrl.setScrollHeight(2400);
          ctrl.emitResponse({
            status: 200,
            delayMs: 35,
            text: `for (;;);${JSON.stringify({
              data: {
                ad_library_main: {
                  search_results_connection: {
                    page_info: { end_cursor: '', has_next_page: false },
                    edges: [
                      {
                        node: {
                          collated_results: [
                            {
                              ad_archive_id: '502',
                              page_id: '999000',
                              snapshot: { body: { text: '第二頁延遲抵達廣告' } },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            })}`,
          });
        }
      },
    });

    const res = await crawlAdLibraryTarget(mock.context, {
      pageId: '999000',
      maxScrolls: 5,
      scrollWaitMs: 5,
      initialWaitMs: 5,
    });
    assert.equal(res.reachedEnd, true);
    assert.equal(res.endReason, 'graphql_has_next_page_false');
    assert.deepEqual(
      res.ads.map((a) => a.ad_archive_id).sort(),
      ['501', '502'],
    );
  });

  it('does not falsely trigger rate_limited when benign ad copy contains "發生錯誤" on a valid search_results_connection page', async () => {
    const mock = createMockContext({
      html: makeSsrHtml({
        count: 1,
        hasNextPage: false,
        ads: [
          {
            ad_archive_id: '601',
            page_id: '777888',
            snapshot: { body: { text: '買房不要選錯建商，避免發生錯誤後悔莫及！' } },
          },
        ],
      }),
      bodyText: '買房不要選錯建商，避免發生錯誤後悔莫及！',
    });

    const res = await crawlAdLibraryTarget(mock.context, {
      pageId: '777888',
      scrollWaitMs: 5,
      initialWaitMs: 5,
    });
    assert.equal(res.reachedEnd, true);
    assert.equal(res.endReason, 'ssr_has_next_page_false');
    assert.equal(res.ads.length, 1);
  });

  it('recovers cleanly from Meta initial 403 rd_challenge redirect and navigating page.content()', async () => {
    const listeners = new Map();
    let contentCalls = 0;
    const finalHtml = makeSsrHtml({
      count: 1,
      hasNextPage: false,
      ads: [
        {
          ad_archive_id: '801',
          page_id: '145376481997044',
          snapshot: { body: { text: '精銳 WORLD 測試廣告' } },
        },
      ],
    });

    const page = {
      on(event, handler) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(handler);
      },
      async goto() {
        for (const fn of listeners.get('response') || []) {
          fn({
            url: () => 'https://www.facebook.com/ads/library/',
            status: () => 403,
            request: () => ({ resourceType: () => 'document' }),
          });
        }
      },
      async waitForLoadState() {},
      async waitForTimeout(ms) {
        if (ms > 0) await new Promise((r) => setTimeout(r, Math.min(ms, 10)));
      },
      async content() {
        contentCalls += 1;
        if (contentCalls === 1) {
          throw new Error('page.content: Unable to retrieve content because the page is navigating and changing the content.');
        }
        if (contentCalls === 2) {
          return '<html><body>challenge page</body></html>';
        }
        for (const fn of listeners.get('response') || []) {
          fn({
            url: () => 'https://www.facebook.com/ads/library/',
            status: () => 200,
            request: () => ({ resourceType: () => 'document' }),
          });
        }
        return finalHtml;
      },
      async evaluate() {
        return '精銳 WORLD';
      },
      async close() {},
    };

    const res = await crawlAdLibraryTarget(
      { newPage: async () => page },
      {
        pageId: '145376481997044',
        scrollWaitMs: 5,
        initialWaitMs: 10,
      },
    );
    assert.equal(res.reachedEnd, true);
    assert.equal(res.endReason, 'ssr_has_next_page_false');
    assert.equal(res.scrollCount, 0);
    assert.equal(res.ads.length, 1);
    assert.equal(res.ads[0].ad_archive_id, '801');
  });

  it('includes is_targeted_country=false on view_all_page_id URLs', async () => {
    const { buildAdLibraryUrl } = await import('../src/crawler/meta-ad-library.js');
    const urlStr = buildAdLibraryUrl({ pageId: '375790539845148', country: 'ALL' });
    const parsed = new URL(urlStr);
    assert.equal(parsed.searchParams.get('view_all_page_id'), '375790539845148');
    assert.equal(parsed.searchParams.get('search_type'), 'page');
    assert.equal(parsed.searchParams.get('country'), 'ALL');
    assert.equal(parsed.searchParams.get('is_targeted_country'), 'false');
  });

  it('refuses reachedEnd=true when Meta reports count>0 with 0 parsed ads (SSR & scroll)', async () => {
    const mock = createMockContext({
      html: makeSsrHtml({ count: 3, hasNextPage: false, ads: [] }),
      bodyText: '3 results',
    });
    const res = await crawlAdLibraryTarget(mock.context, {
      pageId: '375790539845148',
      scrollWaitMs: 5,
      initialWaitMs: 5,
      maxScrolls: 6,
      stagnantLimit: 2,
    });
    assert.equal(res.reachedEnd, false);
    assert.equal(res.endReason, 'expected_count_mismatch');
    assert.equal(res.ads.length, 0);
    assert.ok(res.error?.includes('count=3'));
  });

  it('refuses reachedEnd=true on HTTP>=400 /api/graphql error or missing search connection with 0 ads', async () => {
    const httpErrMock = createMockContext({
      html: '<html><body>Ad Library</body></html>',
      bodyText: 'Ad Library',
      onScroll(call, { emitResponse }) {
        if (call === 1) {
          emitResponse({ status: 500, text: '{}' });
        }
      },
    });
    const httpErrRes = await crawlAdLibraryTarget(httpErrMock.context, {
      pageId: '375790539845148',
      scrollWaitMs: 5,
      initialWaitMs: 5,
      maxScrolls: 6,
      stagnantLimit: 2,
    });
    assert.equal(httpErrRes.reachedEnd, false);
    assert.equal(httpErrRes.endReason, 'graphql_http_error');
    assert.ok(httpErrRes.error?.includes('HTTP 500'));

    const missingConnMock = createMockContext({
      html: '<html><body>Ad Library</body></html>',
      bodyText: 'Ad Library',
    });
    const missingConnRes = await crawlAdLibraryTarget(missingConnMock.context, {
      pageId: '375790539845148',
      scrollWaitMs: 5,
      initialWaitMs: 5,
      maxScrolls: 6,
      stagnantLimit: 2,
    });
    assert.equal(missingConnRes.reachedEnd, false);
    assert.equal(missingConnRes.endReason, 'search_connection_missing');
  });
});


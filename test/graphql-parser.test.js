import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractSearchPaginationHasNextPage,
  isMetaLeadFormBoilerplate,
  parseGraphQLResponseText,
  parseSsrHtml,
} from '../src/crawler/graphql-parser.js';

describe('Meta Ad Library SSR JSON & /api/graphql Parser', () => {
  it('parses snake_case GraphQL payload with for(;;); prefix, expands collated_results, records collation_count, merges cards + extra_texts, and strips {{...}} placeholders', () => {
    const graphqlBody = `for (;;);${JSON.stringify({
      data: {
        ad_library_main: {
          search_results_connection: {
            edges: [
              {
                node: {
                  collation_count: 5,
                  collated_results: [
                    {
                      ad_archive_id: '123456789012345',
                      page_id: '108372615294012',
                      page_name: '精銳WORLD',
                      is_active: true,
                      start_date: 1764547200,
                      publisher_platform: ['FACEBOOK', 'INSTAGRAM', 'THREADS'],
                      snapshot: {
                        body: { text: '台中西屯中科特區 {{product.name}} 全新公開！' },
                        title: '預約賞屋 {{ad.title}}',
                        caption: 'jingruei.com.tw',
                        cta_text: '立即預約',
                        extra_texts: [
                          { text: '35-40坪三房雙面採光' },
                          { text: '台中西屯中科特區  全新公開！' }, // duplicate after placeholder strip
                        ],
                        cards: [
                          {
                            title: '卡1：格局優勢 {{product.brand}}',
                            body: '零走道浪費設計',
                            original_image_url: 'https://cdn.example.com/card1.jpg',
                          },
                          {
                            title: '卡2：付款優惠',
                            body: '首付88萬起輕鬆成家',
                            resized_image_url: 'https://cdn.example.com/card2.jpg',
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    })}`;

    const ads = parseGraphQLResponseText(graphqlBody);
    assert.equal(ads.length, 1);
    const ad = ads[0];
    assert.equal(ad.ad_archive_id, '123456789012345');
    assert.equal(ad.page_id, '108372615294012');
    assert.equal(ad.collation_count, 5);
    assert.deepEqual(ad.platforms, ['FACEBOOK', 'INSTAGRAM', 'THREADS']);
    assert.equal(ad.media_type, 'carousel');
    assert.equal(ad.source_image_urls.length, 2);
    assert.ok(!ad.body.includes('{{'), 'Must strip {{...}} placeholders from body');
    assert.ok(!ad.link_title.includes('{{'), 'Must strip {{...}} placeholders from link_title');
    assert.ok(ad.body.includes('35-40坪三房雙面採光'), 'Must merge extra_texts');
    assert.ok(ad.body.includes('零走道浪費設計'), 'Must merge carousel card bodies');
    assert.ok(ad.body.includes('首付88萬起輕鬆成家'));
  });

  it('parses camelCase SSR HTML embedded <script type="application/json"> with video assets', () => {
    const payload = {
      require: [
        [
          'RelayPrefetchedStreamCache',
          'next',
          [],
          {
            __bbox: {
              result: {
                data: {
                  collatedResults: [
                    {
                      adArchiveID: '999888777666555',
                      pageID: '200012345678',
                      pageName: '國泰MOST+',
                      isActive: true,
                      startDate: 1765000000,
                      collationCount: 3,
                      publisherPlatform: ['FB', 'IG'],
                      adSnapshot: {
                        adBody: { text: '' }, // 0-text pure video teaser!
                        videos: [
                          {
                            videoHdUrl: 'https://video.example.com/teaser.mp4',
                            videoPreviewImageUrl: 'https://img.example.com/poster.jpg',
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      ],
    };

    const html = `<!doctype html><html><body><script type="application/json">${JSON.stringify(payload)}</script></body></html>`;
    const ads = parseSsrHtml(html);

    assert.equal(ads.length, 1);
    const ad = ads[0];
    assert.equal(ad.ad_archive_id, '999888777666555');
    assert.equal(ad.page_id, '200012345678');
    assert.equal(ad.collation_count, 3);
    assert.deepEqual(ad.platforms, ['FACEBOOK', 'INSTAGRAM']);
    assert.equal(ad.body, '');
    assert.equal(ad.media_type, 'video');
    assert.deepEqual(ad.source_video_urls, ['https://video.example.com/teaser.mp4']);
    assert.deepEqual(ad.source_video_poster_urls, ['https://img.example.com/poster.jpg']);
  });

  it('extractSearchPaginationHasNextPage ignores unrelated sub-connections and reads ad-search page_info accurately', () => {
    // 1. Unrelated sub-connection returning has_next_page: false -> must return null
    const unrelatedPayload = JSON.stringify({
      data: {
        advertiser_info: {
          page_history: { page_info: { has_next_page: false }, edges: [{ node: { name: 'x' } }] },
        },
      },
    });
    assert.equal(extractSearchPaginationHasNextPage(unrelatedPayload), null);

    // 2. Main search_results_connection has_next_page: true alongside a nested false sub-connection -> must return true
    const mixedPayload = `for (;;);${JSON.stringify({
      data: {
        ad_library_main: {
          search_results_connection: {
            page_info: { has_next_page: true },
            edges: [
              {
                node: {
                  collated_results: [
                    {
                      ad_archive_id: '111',
                      page_id: '222',
                      snapshot: { cards: [], page_info: { has_next_page: false } },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    })}`;
    assert.equal(extractSearchPaginationHasNextPage(mixedPayload), true);

    // 3. Ad search connection genuinely reporting has_next_page: false -> must return false
    const finalPagePayload = JSON.stringify({
      data: {
        ad_library_main: {
          search_results_connection: {
            page_info: { has_next_page: false },
            edges: [],
          },
        },
      },
    });
    assert.equal(extractSearchPaginationHasNextPage(finalPagePayload), false);
  });

  it('strips Meta Lead Form boilerplate from extra_texts while preserving genuine DCO copy', () => {
    assert.equal(isMetaLeadFormBoilerplate('請留下您的聯絡資訊'), true);
    assert.equal(
      isMetaLeadFormBoilerplate('預約資訊填妥送出後，請靜候專人回電是否完成預約。'),
      true,
    );
    assert.equal(isMetaLeadFormBoilerplate('Full name'), true);
    assert.equal(isMetaLeadFormBoilerplate('姓名'), true);
    assert.equal(isMetaLeadFormBoilerplate('櫻花建設台中高鐵新案的條款與條件'), true);
    assert.equal(isMetaLeadFormBoilerplate('35-40坪三房雙面採光'), false);

    const graphqlBody = JSON.stringify({
      data: {
        ad_library_main: {
          search_results_connection: {
            edges: [
              {
                node: {
                  ad_archive_id: '1672365004263262',
                  page_id: '1041404702385652',
                  page_name: '櫻花建設台中高鐵新案',
                  snapshot: {
                    body: { text: '' },
                    extra_texts: [
                      { text: '請留下您的聯絡資訊' },
                      { text: '預約資訊填妥送出後，請靜候專人回電是否完成預約。' },
                      { text: '姓名' },
                      { text: '電話' },
                      { text: 'Email' },
                      { text: '櫻花建設台中高鐵新案的條款與條件' },
                      { text: '查看櫻花建設台中高鐵新案的隱私政策。' },
                      { text: '您的預約資料已送出' },
                      { text: '台中高鐵特區雙面採光三房' },
                    ],
                  },
                },
              },
            ],
          },
        },
      },
    });

    const ads = parseGraphQLResponseText(graphqlBody);
    assert.equal(ads.length, 1);
    assert.equal(ads[0].body, '台中高鐵特區雙面採光三房');
  });
});

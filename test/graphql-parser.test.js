import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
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
});

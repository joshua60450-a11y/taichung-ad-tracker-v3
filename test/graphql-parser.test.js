import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectGraphQLRateLimitOrError,
  extractSearchPaginationHasNextPage,
  isMetaLeadFormBoilerplate,
  mergeNormalizedAd,
  parseGraphQLResponseText,
  parseSsrHtml,
  parseSsrHtmlWithMeta,
  stripLeadFormBoilerplateFromBody,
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

  it('strips Meta Lead Form boilerplate from extra_texts while preserving genuine DCO copy and 0800 hotlines', () => {
    assert.equal(isMetaLeadFormBoilerplate('請留下您的聯絡資訊'), true);
    assert.equal(
      isMetaLeadFormBoilerplate('預約資訊填妥送出後，請靜候專人回電是否完成預約。'),
      true,
    );
    assert.equal(isMetaLeadFormBoilerplate('Full name'), true);
    assert.equal(isMetaLeadFormBoilerplate('姓名'), true);
    assert.equal(isMetaLeadFormBoilerplate('櫻花建設台中高鐵新案的條款與條件'), true);
    assert.equal(isMetaLeadFormBoilerplate('購屋用途'), true);
    assert.equal(isMetaLeadFormBoilerplate('需求坪數'), true);
    assert.equal(isMetaLeadFormBoilerplate('Inbox URL'), true);
    assert.equal(isMetaLeadFormBoilerplate('感謝您，已提交表單。'), true);
    assert.equal(isMetaLeadFormBoilerplate('Terms and Conditions for 鉅森匯'), true);
    assert.equal(isMetaLeadFormBoilerplate("鉅森匯's Privacy Policy."), true);
    assert.equal(
      isMetaLeadFormBoilerplate(
        '我們將使用您的聯絡資料為您註冊看屋服務，並持續向您提供該區域其他待售房屋的相關資訊。',
      ),
      true,
    );
    assert.equal(isMetaLeadFormBoilerplate('35-40坪三房雙面採光'), false);
    assert.equal(
      isMetaLeadFormBoilerplate(
        '將由專人盡快與您聯繫，若沒有接到電話，可致電查詢：0800-623-888',
      ),
      false,
    );
    assert.equal(
      isMetaLeadFormBoilerplate(
        '◆ 北屯機捷Ｘ好市多，核心雙首排\n區域旗艦級，探索先入場，專人先款待',
      ),
      false,
    );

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
                      { text: 'Inbox URL' },
                      { text: '購屋用途' },
                      { text: '需求坪數' },
                      { text: '感謝您，已提交表單。' },
                      { text: 'Terms and Conditions for 鉅森匯' },
                      { text: "鉅森匯's Privacy Policy." },
                      {
                        text: '我們將使用您的聯絡資料為您註冊看屋服務，並持續向您提供該區域其他待售房屋的相關資訊。',
                      },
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

  it('detectGraphQLRateLimitOrError detects silent HTTP 200 code 1675004, NDJSON rate limits, critical errors, and benign payloads', () => {
    const rateLimitPayload = JSON.stringify({
      errors: [{ message: 'Rate limit exceeded', severity: 'CRITICAL', code: 1675004 }],
      extensions: { is_final: true },
    });
    const r1 = detectGraphQLRateLimitOrError(rateLimitPayload);
    assert.deepEqual(r1, {
      isRateLimited: true,
      hasCriticalError: true,
      code: 1675004,
      message: 'Rate limit exceeded',
    });

    const ndjsonMixed = [
      JSON.stringify({
        data: {
          ad_library_main: {
            search_results_connection: {
              edges: [{ node: { collated_results: [{ ad_archive_id: '111', page_id: '222' }] } }],
            },
          },
        },
      }),
      JSON.stringify({
        errors: [{ message: 'Too many requests; rate limit hit', code: 613, severity: 'CRITICAL' }],
      }),
    ].join('\n');
    const r2 = detectGraphQLRateLimitOrError(`for (;;);${ndjsonMixed}`);
    assert.equal(r2.isRateLimited, true);
    assert.equal(r2.code, 613);

    const benignPayload = JSON.stringify({
      data: {
        ad_library_main: {
          dynamic_filter_options: { content_languages: [{ count: 1, key: 'zh' }] },
        },
      },
    });
    assert.deepEqual(detectGraphQLRateLimitOrError(benignPayload), {
      isRateLimited: false,
      hasCriticalError: false,
      code: null,
      message: null,
    });

    const criticalNonRateLimit = JSON.stringify({
      errors: [{ message: 'Query timeout', severity: 'CRITICAL', code: 1357001 }],
    });
    assert.deepEqual(detectGraphQLRateLimitOrError(criticalNonRateLimit), {
      isRateLimited: false,
      hasCriticalError: true,
      code: 1357001,
      message: 'Query timeout',
    });
  });

  it('parseSsrHtmlWithMeta detects single-page, 0-ad (without ad_archive_id), and multi-page SSR metadata accurately', () => {
    const singlePagePayload = {
      require: [
        [
          'RelayPrefetchedStreamCache',
          'next',
          [],
          {
            __bbox: {
              result: {
                data: {
                  ad_library_main: {
                    search_results_connection: {
                      count: 2,
                      page_info: { end_cursor: '', has_next_page: false },
                      edges: [
                        {
                          node: {
                            collated_results: [
                              { ad_archive_id: '101', page_id: '145376481997044', snapshot: {} },
                              { ad_archive_id: '102', page_id: '145376481997044', snapshot: {} },
                            ],
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        ],
      ],
    };
    const resSingle = parseSsrHtmlWithMeta(
      `<script type="application/json">${JSON.stringify(singlePagePayload)}</script>`,
    );
    assert.equal(resSingle.ads.length, 2);
    assert.equal(resSingle.hasSearchConnection, true);
    assert.equal(resSingle.hasNextPage, false);
    assert.equal(resSingle.totalCount, 2);

    // 0-ad page with NO ad_archive_id anywhere in HTML and unrelated ad_library_page_info.page_info
    const zeroAdPayload = {
      require: [
        [
          'RelayPrefetchedStreamCache',
          'next',
          [],
          {
            __bbox: {
              result: {
                data: {
                  ad_library_main: {
                    search_results_connection: {
                      count: 0,
                      edges: [],
                      page_info: { end_cursor: '', has_next_page: false },
                    },
                  },
                  ad_library_page_info: {
                    page_info: { related_pages: [], has_blank_ads: false, hidden_ads: 0 },
                  },
                },
              },
            },
          },
        ],
      ],
    };
    const resZero = parseSsrHtmlWithMeta(
      `<script type="application/json">${JSON.stringify(zeroAdPayload)}</script>`,
    );
    assert.equal(resZero.ads.length, 0);
    assert.equal(resZero.hasSearchConnection, true);
    assert.equal(resZero.hasNextPage, false);
    assert.equal(resZero.totalCount, 0);

    const multiPagePayload = {
      data: {
        ad_library_main: {
          search_results_connection: {
            count: 50,
            page_info: { end_cursor: 'CURSOR_1', has_next_page: true },
            edges: [
              {
                node: {
                  collated_results: [
                    { ad_archive_id: '201', page_id: '366726684110100', snapshot: {} },
                  ],
                },
              },
            ],
          },
        },
      },
    };
    const resMulti = parseSsrHtmlWithMeta(
      `<script type="application/json">${JSON.stringify(multiPagePayload)}</script>`,
    );
    assert.equal(resMulti.ads.length, 1);
    assert.equal(resMulti.hasSearchConnection, true);
    assert.equal(resMulti.hasNextPage, true);
    assert.equal(resMulti.totalCount, 50);
  });

  it('mergeNormalizedAd preserves richest body/media/platforms/collation_count across duplicate captures', () => {
    const initial = {
      ad_archive_id: '777',
      page_id: '888',
      page_name: '',
      collation_count: 1,
      platforms: ['FACEBOOK'],
      body: '',
      link_title: '',
      cta_text: '',
      media_type: 'unknown',
      source_image_urls: [],
      source_video_urls: [],
      source_video_poster_urls: [],
      extra_texts: [],
      cards: [],
    };
    const richer = {
      ad_archive_id: '777',
      page_id: '888',
      page_name: '大陸建設・丽格',
      collation_count: 4,
      platforms: ['FACEBOOK', 'INSTAGRAM'],
      body: '七期夏綠地園道首排',
      link_title: '預約鑑賞',
      cta_text: 'Learn more',
      media_type: 'image',
      source_image_urls: ['https://cdn.example.com/a.jpg'],
      source_video_urls: [],
      source_video_poster_urls: [],
      extra_texts: ['147坪傳世經典'],
      cards: [{ title: '卡1', body: '主臥景觀' }],
    };

    const merged = mergeNormalizedAd(initial, richer);
    assert.equal(merged.collation_count, 4);
    assert.equal(merged.page_name, '大陸建設・丽格');
    assert.equal(merged.body, '七期夏綠地園道首排');
    assert.equal(merged.link_title, '預約鑑賞');
    assert.equal(merged.cta_text, 'Learn more');
    assert.deepEqual(merged.platforms, ['FACEBOOK', 'INSTAGRAM']);
    assert.deepEqual(merged.source_image_urls, ['https://cdn.example.com/a.jpg']);
    assert.equal(merged.cards.length, 1);
    assert.equal(merged.media_type, 'image');
  });

  it('captures DCO/carousel watermarked media fallbacks, card cta_text, and root_reshared_post fallbacks', () => {
    const payload = {
      data: {
        ad_library_main: {
          search_results_connection: {
            edges: [
              {
                node: {
                  collated_results: [
                    {
                      ad_archive_id: '555111',
                      page_id: '999',
                      snapshot: {
                        body: { text: 'DCO 測試文案' },
                        cta_text: '',
                        cards: [
                          {
                            title: '卡1',
                            cta_text: '立即預約',
                            watermarked_resized_image_url: 'https://cdn.example.com/wm1.jpg',
                          },
                          {
                            title: '卡2',
                            watermarked_video_hd_url: 'https://cdn.example.com/wm2.mp4',
                          },
                        ],
                      },
                    },
                    {
                      ad_archive_id: '555222',
                      page_id: '999',
                      snapshot: {
                        body: { text: '' },
                        images: [],
                        videos: [],
                        root_reshared_post: {
                          body: { text: '轉分享建案貼文：台中北屯機捷特區' },
                          images: [{ original_image_url: 'https://cdn.example.com/reshared.jpg' }],
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    };

    const ads = parseGraphQLResponseText(JSON.stringify(payload));
    assert.equal(ads.length, 2);

    const dco = ads.find((a) => a.ad_archive_id === '555111');
    assert.equal(dco.cta_text, '立即預約');
    assert.deepEqual(dco.source_image_urls, ['https://cdn.example.com/wm1.jpg']);
    assert.deepEqual(dco.source_video_urls, ['https://cdn.example.com/wm2.mp4']);
    assert.equal(dco.media_type, 'video');

    const reshared = ads.find((a) => a.ad_archive_id === '555222');
    assert.equal(reshared.body, '轉分享建案貼文：台中北屯機捷特區');
    assert.deepEqual(reshared.source_image_urls, ['https://cdn.example.com/reshared.jpg']);
    assert.equal(reshared.media_type, 'image');
  });

  it('stripLeadFormBoilerplateFromBody removes multi-line privacy policies and form prompts while protecting mixed consent+housing copy', () => {
    const mixedHousingCopy =
      '本人已知悉個人資料蒐集聲明事項並同意透過電話、簡訊或郵件方式與我聯絡。鼎佳建設｜北屯正核心．成屋新案｜38~48坪 ▌立即預約：04-2293-2288 ▌接待會館：北屯區興安路二段106號';
    assert.equal(isMetaLeadFormBoilerplate(mixedHousingCopy), false);

    assert.equal(isMetaLeadFormBoilerplate('請問需求坪數？'), true);
    assert.equal(isMetaLeadFormBoilerplate('在下方提供資料以深入瞭解。'), true);
    assert.equal(isMetaLeadFormBoilerplate('感謝您，已收到您的預約'), true);

    const privacyPolicyBlock =
      '一、個人資料之蒐集目的與類別\n本公司將因您購買本公司相關產品取得您的資料。\n二、個人資料保護法聲明\n瀏覽遠雄房地產的隱私政策';
    const rawBody = [
      '七期罕見千坪大基地，精準25~38坪',
      '在下方提供資料以深入瞭解。',
      '請問需求坪數？',
      '購屋用途',
      'Full name',
      'Phone number',
      '感謝您，已收到您的預約',
      privacyPolicyBlock,
    ].join('\n');

    const cleaned = stripLeadFormBoilerplateFromBody(rawBody, [
      privacyPolicyBlock,
      '請問需求坪數？',
      '購屋用途',
    ]);
    assert.equal(cleaned, '七期罕見千坪大基地，精準25~38坪');
  });

  it('strips newly observed Meta Lead Form prompts while preserving genuine Taichung housing copy', () => {
    const rawBody = [
      '【豐禾大哲】大雅正核心 精裝交付 1-2房',
      '接待會館：中清路三段1208號 預約鑑賞：(04)2238-6060',
      '請輸入您的基本資料',
      '資料將做為預約賞屋使用，請填寫正確資訊',
      '如何稱呼您？',
      '您的手機號碼？',
      '查看豐禾建設粉絲專頁',
      '我們將派專員與您聯繫，再請留意陌生來電',
      '也歡迎您點擊下方按鈕前往官方網站了解更多',
    ].join('\n');

    const cleaned = stripLeadFormBoilerplateFromBody(rawBody);
    assert.equal(
      cleaned,
      '【豐禾大哲】大雅正核心 精裝交付 1-2房\n接待會館：中清路三段1208號 預約鑑賞：(04)2238-6060',
    );
  });

  it('extracts ALL distinct video URLs in priority order across cards, snapshot.videos, extra_videos, and resharedVideos', () => {
    const payload = {
      data: {
        ad_library_main: {
          search_results_connection: {
            edges: [
              {
                node: {
                  collated_results: [
                    {
                      ad_archive_id: '880001',
                      page_id: '100',
                      snapshot: {
                        cards: [
                          {
                            title: '卡1',
                            video_hd_url: 'https://cdn.example/card-hd.mp4',
                            video_sd_url: 'https://cdn.example/card-sd.mp4',
                            video_url: 'https://cdn.example/card-url.mp4',
                            watermarked_video_hd_url: 'https://cdn.example/card-wm-hd.mp4',
                            watermarked_video_sd_url: 'https://cdn.example/card-wm-sd.mp4',
                            video_preview_image_url: 'https://cdn.example/card-poster-1.jpg',
                            poster_url: 'https://cdn.example/card-poster-2.jpg',
                          },
                        ],
                        videos: [
                          {
                            videoHdUrl: 'https://cdn.example/vid-hd.mp4',
                            videoSdUrl: 'https://cdn.example/vid-sd.mp4',
                            url: 'https://cdn.example/vid-url.mp4',
                            videoPreviewImageUrl: 'https://cdn.example/vid-poster.jpg',
                          },
                        ],
                        extra_videos: [
                          {
                            video_hd_url: 'https://cdn.example/vid-hd.mp4', // duplicate
                            watermarked_video_sd_url: 'https://cdn.example/extra-wm-sd.mp4',
                          },
                        ],
                      },
                    },
                    {
                      ad_archive_id: '880002',
                      page_id: '100',
                      snapshot: {
                        videos: [],
                        root_reshared_post: {
                          videos: [
                            {
                              video_hd_url: 'https://cdn.example/rs-hd.mp4',
                              video_sd_url: 'https://cdn.example/rs-sd.mp4',
                              watermarked_video_hd_url: 'https://cdn.example/rs-wm-hd.mp4',
                              watermarked_video_sd_url: 'https://cdn.example/rs-wm-sd.mp4',
                              preview_image_url: 'https://cdn.example/rs-poster.jpg',
                            },
                          ],
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    };

    const ads = parseGraphQLResponseText(JSON.stringify(payload));
    const main = ads.find((a) => a.ad_archive_id === '880001');
    assert.deepEqual(main.source_video_urls, [
      'https://cdn.example/card-hd.mp4',
      'https://cdn.example/card-sd.mp4',
      'https://cdn.example/card-url.mp4',
      'https://cdn.example/card-wm-hd.mp4',
      'https://cdn.example/card-wm-sd.mp4',
      'https://cdn.example/vid-hd.mp4',
      'https://cdn.example/vid-sd.mp4',
      'https://cdn.example/vid-url.mp4',
      'https://cdn.example/extra-wm-sd.mp4',
    ]);
    assert.equal(main.cards[0].video_url, 'https://cdn.example/card-hd.mp4');
    assert.deepEqual(main.source_video_poster_urls, [
      'https://cdn.example/card-poster-1.jpg',
      'https://cdn.example/card-poster-2.jpg',
      'https://cdn.example/vid-poster.jpg',
    ]);

    const reshared = ads.find((a) => a.ad_archive_id === '880002');
    assert.deepEqual(reshared.source_video_urls, [
      'https://cdn.example/rs-hd.mp4',
      'https://cdn.example/rs-sd.mp4',
      'https://cdn.example/rs-wm-hd.mp4',
      'https://cdn.example/rs-wm-sd.mp4',
    ]);
    assert.deepEqual(reshared.source_video_poster_urls, ['https://cdn.example/rs-poster.jpg']);
  });

  it('keeps source_image_urls as 1 primary URL per slot with parallel source_image_fallback_urls across cards, images, extra_images, resharedImages, and mergeNormalizedAd', () => {
    const payload = {
      data: {
        ad_library_main: {
          search_results_connection: {
            edges: [
              {
                node: {
                  collated_results: [
                    {
                      ad_archive_id: '880003',
                      page_id: '100',
                      snapshot: {
                        cards: [
                          {
                            title: 'Slide 1',
                            original_image_url: 'https://cdn.example/c1-orig.jpg',
                            resized_image_url: 'https://cdn.example/c1-resized.jpg',
                            watermarked_resized_image_url: 'https://cdn.example/c1-wm.jpg',
                            link_url: 'https://project.example/should-not-be-image',
                          },
                          {
                            title: 'Slide 1 dup',
                            original_image_url: 'https://cdn.example/c1-orig.jpg',
                            image_url: 'https://cdn.example/c1-alt.jpg',
                          },
                        ],
                        images: [
                          {
                            original_image_url: 'https://cdn.example/img-orig.jpg',
                            resized_image_url: 'https://cdn.example/img-resized.jpg',
                            url: 'https://cdn.example/img-url.jpg',
                          },
                        ],
                        extra_images: [
                          {
                            original_image_url: 'https://cdn.example/extra-orig.jpg',
                            watermarked_resized_image_url: 'https://cdn.example/extra-wm.jpg',
                          },
                          'https://cdn.example/plain.jpg',
                        ],
                      },
                    },
                    {
                      ad_archive_id: '880004',
                      page_id: '100',
                      snapshot: {
                        images: [],
                        root_reshared_post: {
                          images: [
                            {
                              original_image_url: 'https://cdn.example/rs-orig.jpg',
                              resized_image_url: 'https://cdn.example/rs-resized.jpg',
                            },
                          ],
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    };

    const ads = parseGraphQLResponseText(JSON.stringify(payload));
    const ad = ads.find((a) => a.ad_archive_id === '880003');
    assert.deepEqual(ad.source_image_urls, [
      'https://cdn.example/c1-orig.jpg',
      'https://cdn.example/img-orig.jpg',
      'https://cdn.example/extra-orig.jpg',
      'https://cdn.example/plain.jpg',
    ]);
    assert.deepEqual(ad.source_image_fallback_urls, [
      [
        'https://cdn.example/c1-resized.jpg',
        'https://cdn.example/c1-wm.jpg',
        'https://cdn.example/c1-alt.jpg',
      ],
      ['https://cdn.example/img-resized.jpg', 'https://cdn.example/img-url.jpg'],
      ['https://cdn.example/extra-wm.jpg'],
      [],
    ]);

    const rs = ads.find((a) => a.ad_archive_id === '880004');
    assert.deepEqual(rs.source_image_urls, ['https://cdn.example/rs-orig.jpg']);
    assert.deepEqual(rs.source_image_fallback_urls, [['https://cdn.example/rs-resized.jpg']]);

    const merged = mergeNormalizedAd(
      {
        ad_archive_id: 'm1',
        source_image_urls: ['https://cdn.example/a-orig.jpg'],
        source_image_fallback_urls: [['https://cdn.example/a-resized.jpg']],
        source_video_urls: ['https://cdn.example/v-hd.mp4'],
        source_video_poster_urls: [],
        platforms: [],
        extra_texts: [],
        cards: [],
      },
      {
        ad_archive_id: 'm1',
        source_image_urls: ['https://cdn.example/a-orig.jpg', 'https://cdn.example/b-orig.jpg'],
        source_image_fallback_urls: [
          ['https://cdn.example/a-resized.jpg', 'https://cdn.example/a-wm.jpg'],
          ['https://cdn.example/b-resized.jpg'],
        ],
        source_video_urls: ['https://cdn.example/v-hd.mp4', 'https://cdn.example/v-sd.mp4'],
        source_video_poster_urls: [],
        platforms: [],
        extra_texts: [],
        cards: [],
      },
    );
    assert.deepEqual(merged.source_image_urls, [
      'https://cdn.example/a-orig.jpg',
      'https://cdn.example/b-orig.jpg',
    ]);
    assert.deepEqual(merged.source_image_fallback_urls, [
      ['https://cdn.example/a-resized.jpg', 'https://cdn.example/a-wm.jpg'],
      ['https://cdn.example/b-resized.jpg'],
    ]);
    assert.deepEqual(merged.source_video_urls, [
      'https://cdn.example/v-hd.mp4',
      'https://cdn.example/v-sd.mp4',
    ]);
  });
});

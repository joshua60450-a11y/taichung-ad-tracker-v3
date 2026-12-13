import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  deriveDeveloperStem,
  filterAdsList,
  findMatchingPendingPages,
  normalizeSearchText,
  stripSearchPunctuation,
} from '../web/app.js';

const BASE_FILTERS = {
  search: '',
  status: 'active',
  district: '',
  platform: '',
  appeal: '',
  sort: 'newest',
  favoritesOnly: false,
  project: '',
  pageId: '',
};

describe('Dashboard Search, Developer-Stem Aliases, URL Lookup & Pending Visibility', () => {
  it('matches composite developer-stem + project queries, punctuation variants, and CJK tails on fixtures', () => {
    const fixtureAds = [
      {
        ad_archive_id: 'ad_mrl',
        page_id: '532525489941330',
        page_name: '順天建設 MR.L',
        project_name: 'MR.L',
        developer: '順天建設',
        district: '南屯區',
        zone: '13期重劃區',
        status: 'active',
        start_date: '2026-12-01',
      },
      {
        ad_archive_id: 'ad_roam',
        page_id: '876954315507201',
        page_name: '順天建設 ROAM',
        project_name: 'ROAM',
        developer: '順天建設',
        district: '北屯區',
        zone: '十四期重劃區',
        status: 'active',
        start_date: '2026-12-02',
      },
      {
        ad_archive_id: 'ad_neverland',
        page_id: '839013465961461',
        page_name: '順天建設 Neverland 夢‧島',
        project_name: 'NEVERLAND夢．島',
        developer: '順天建設',
        district: '南屯區',
        zone: '',
        status: 'active',
        start_date: '2026-12-03',
      },
      {
        ad_archive_id: 'ad_qiyouxin',
        page_id: '225816292142975',
        page_name: '齊又新建設',
        project_name: '執善',
        developer: '齊又新建設',
        district: '南屯區',
        zone: '',
        status: 'active',
        start_date: '2026-12-04',
      },
      {
        ad_archive_id: 'ad_kunyue_ended',
        page_id: '110428302158576',
        page_name: '坤悅 君睿 - 八期公園水岸地標',
        project_name: '坤悅君睿',
        developer: '坤悅開發',
        district: '南屯區',
        zone: '八期重劃區',
        status: 'ended',
        start_date: '2026-11-20',
      },
    ];

    assert.equal(deriveDeveloperStem('順天建設'), '順天');
    assert.equal(deriveDeveloperStem('海悅國際開發股份有限公司'), '海悅');
    assert.equal(stripSearchPunctuation('NEVERLAND夢．島'), 'neverland夢島');
    assert.equal(normalizeSearchText('臺中北屯'), '台中北屯');

    assert.deepEqual(
      filterAdsList(fixtureAds, { ...BASE_FILTERS, search: '順天MR.L' }).map((a) => a.ad_archive_id),
      ['ad_mrl'],
    );
    assert.deepEqual(
      filterAdsList(fixtureAds, { ...BASE_FILTERS, search: '順天ROAM' }).map((a) => a.ad_archive_id),
      ['ad_roam'],
    );
    assert.deepEqual(
      filterAdsList(fixtureAds, { ...BASE_FILTERS, search: '順天夢島' }).map((a) => a.ad_archive_id),
      ['ad_neverland'],
    );
    assert.deepEqual(
      filterAdsList(fixtureAds, { ...BASE_FILTERS, search: '夢島' }).map((a) => a.ad_archive_id),
      ['ad_neverland'],
    );
    assert.deepEqual(
      filterAdsList(fixtureAds, { ...BASE_FILTERS, search: '齊又新執善' }).map((a) => a.ad_archive_id),
      ['ad_qiyouxin'],
    );

    // Direct Meta URL lookup ignores conflicting district and status=active filters!
    assert.deepEqual(
      filterAdsList(fixtureAds, {
        ...BASE_FILTERS,
        district: '北屯區',
        status: 'active',
        search:
          'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=ALL&view_all_page_id=110428302158576',
      }).map((a) => a.ad_archive_id),
      ['ad_kunyue_ended'],
    );
  });

  it('finds all published user-reported projects and pending pages in live web/data/ads.json and web/data/meta.json', () => {
    const ads = JSON.parse(fs.readFileSync(path.resolve('web/data/ads.json'), 'utf8'));
    const meta = JSON.parse(fs.readFileSync(path.resolve('web/data/meta.json'), 'utf8'));

    const expectedPublished = [
      { query: '順天MR.L', pageId: '532525489941330', minCount: 1 },
      { query: '順天ROAM', pageId: '876954315507201', minCount: 1 },
      { query: '順天夢島', pageId: '839013465961461', minCount: 1 },
      { query: '夢島', pageId: '839013465961461', minCount: 1 },
      { query: '坤悅君睿', pageId: '110428302158576', minCount: 1 },
      { query: '豐邑泊金灣', pageId: '486237674572485', minCount: 1 },
      { query: '和宜景美', pageId: '840864162451151', minCount: 1 },
      { query: '豐禾大哲', pageId: '104269965580584', minCount: 1 },
      { query: '鼎佳興境', pageId: '118828497989297', minCount: 1 },
      { query: '齊又新執善', pageId: '225816292142975', minCount: 1 },
    ];

    for (const item of expectedPublished) {
      const hits = filterAdsList(ads, { ...BASE_FILTERS, status: 'all', search: item.query });
      assert.ok(
        hits.some((a) => String(a.page_id) === item.pageId),
        `Expected search "${item.query}" to match page ${item.pageId}`,
      );
      assert.ok(hits.length >= item.minCount);
    }

    // URL paste finds 坤悅君睿 even with conflicting district filter
    const urlHits = filterAdsList(ads, {
      ...BASE_FILTERS,
      district: '和平區',
      search:
        'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=ALL&view_all_page_id=110428302158576',
    });
    assert.ok(urlHits.length >= 4);
    assert.ok(urlHits.every((a) => String(a.page_id) === '110428302158576'));

    // Pending pages metadata surfaces stuck projects cleanly
    assert.ok(Array.isArray(meta.pending_pages));
    const yxHits = findMatchingPendingPages('亞昕一緻', meta.pending_pages);
    assert.ok(yxHits.some((p) => p.page_id === '992622910610072'));

    const yxUrlHits = findMatchingPendingPages(
      'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=TW&id=1781825333067487&view_all_page_id=992622910610072',
      meta.pending_pages,
    );
    assert.ok(yxUrlHits.some((p) => p.page_id === '992622910610072'));

    const chHits = findMatchingPendingPages('長虹天韻', meta.pending_pages);
    assert.ok(chHits.some((p) => p.page_id === '375790539845148'));
  });
});

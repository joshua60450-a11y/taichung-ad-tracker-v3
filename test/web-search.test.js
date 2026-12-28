import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildFreshnessIndex,
  buildModalMissingVideoHtml,
  buildSearchSuggestionCatalog,
  computeTodayDiscoverySummary,
  createSearchInputController,
  deriveDeveloperStem,
  filterAdsList,
  findMatchingPendingPages,
  getAdMetaLibraryUrl,
  getAdObservedTimestampMs,
  getAdProjectKey,
  getAdStartDateMs,
  getSafeHttpUrl,
  getSearchSuggestions,
  isAdNewToday,
  isAdRecent3Days,
  isDebutProjectAd,
  normalizeSearchText,
  renderSingleCardHtml,
  sliceCardBatch,
  stripSearchPunctuation,
  syncFreshnessUrlParam,
} from '../web/app.js';

const BASE_FILTERS = {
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

  it('finds matching pending pages by text and Meta URL on fixtures regardless of live queue state', () => {
    const pendingFixture = [
      {
        page_id: '992622910610072',
        page_name: '亞昕一緻',
        project_name: '亞昕一緻',
        count: 2,
      },
      {
        page_id: '375790539845148',
        page_name: '長虹天韻 全新落成',
        project_name: '長虹天韻',
        count: 4,
      },
    ];

    const yxHits = findMatchingPendingPages('亞昕一緻', pendingFixture);
    assert.ok(yxHits.some((p) => p.page_id === '992622910610072'));

    const yxUrlHits = findMatchingPendingPages(
      'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=TW&id=1781825333067487&view_all_page_id=992622910610072',
      pendingFixture,
    );
    assert.ok(yxUrlHits.some((p) => p.page_id === '992622910610072'));

    const chHits = findMatchingPendingPages('長虹天韻', pendingFixture);
    assert.ok(chHits.some((p) => p.page_id === '375790539845148'));
  });

  it('finds all published user-reported projects and discoverable queued projects in live data', () => {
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

    // Tracked user-reported projects must remain discoverable in either published ads or pending_pages
    assert.ok(Array.isArray(meta.pending_pages));
    const trackedTargets = [
      { query: '亞昕一緻', pageId: '992622910610072' },
      { query: '長虹天韻', pageId: '375790539845148' },
      { query: '寶唐植未來', pageId: '595175873683310' },
    ];
    for (const target of trackedTargets) {
      const inPublished = filterAdsList(ads, {
        ...BASE_FILTERS,
        status: 'all',
        search: target.query,
      }).some((a) => String(a.page_id) === target.pageId);
      const inPending = findMatchingPendingPages(target.query, meta.pending_pages).some(
        (p) => String(p.page_id) === target.pageId,
      );
      assert.ok(
        inPublished || inPending,
        `Expected "${target.query}" (${target.pageId}) in published ads.json or meta.pending_pages`,
      );
    }
  });

  it('guards IME composition (macOS Bopomofo & Safari duplicate input), debounces rapid typing, and runs Meta URLs immediately', () => {
    const searches = [];
    const previews = [];
    const composingStates = [];
    const scheduled = [];
    let nextTimerId = 1;

    const controller = createSearchInputController({
      debounceMs: 120,
      clearDebounceMs: 50,
      onSearch: (val) => searches.push(val),
      onPreviewQuery: (val) => previews.push(val),
      onComposingChange: (flag) => composingStates.push(flag),
      schedule: (fn, delay) => {
        const id = nextTimerId++;
        scheduled.push({ id, fn, delay, cancelled: false });
        return id;
      },
      cancelSchedule: (id) => {
        const job = scheduled.find((s) => s.id === id);
        if (job) job.cancelled = true;
      },
    });

    // 1. IME composition sequence (macOS 注音): compositionstart -> intermediate phonetic keys -> compositionend
    controller.handleCompositionStart();
    assert.equal(controller.isComposing(), true);
    controller.handleInput('ㄈ', { isComposing: true });
    controller.handleInput('富ㄠˇ', { isComposing: true });
    controller.handleInput('寶ㄊㄤˊ', { isComposing: true });
    assert.deepEqual(searches, []);
    assert.deepEqual(previews, []);

    // Even if a browser fires a spurious input without event.isComposing while controller.isComposing() is true
    controller.handleInput('富', { isComposing: false });
    assert.deepEqual(searches, []);

    controller.handleCompositionEnd('富宇');
    assert.equal(controller.isComposing(), false);
    assert.deepEqual(composingStates, [true, false]);
    assert.deepEqual(searches, ['富宇']);

    // 2. Safari fires an extra input right after compositionend with the same value
    controller.handleInput('富宇', { isComposing: false });
    assert.deepEqual(searches, ['富宇']);

    // 3. Rapid non-IME typing coalesces into a single debounced call
    controller.handleInput('a');
    controller.handleInput('ab');
    controller.handleInput('abc');
    assert.deepEqual(searches, ['富宇']);
    const pendingJobs = scheduled.filter((j) => !j.cancelled);
    assert.equal(pendingJobs.length, 1);
    assert.equal(pendingJobs[0].delay, 120);
    pendingJobs[0].fn();
    assert.deepEqual(searches, ['富宇', 'abc']);

    // 4. External reset cancels any in-flight debounce timer cleanly
    controller.handleInput('順天');
    const inFlightJob = scheduled[scheduled.length - 1];
    assert.equal(inFlightJob.cancelled, false);
    controller.syncExternal('');
    assert.equal(inFlightJob.cancelled, true);

    // 5. Pasted Meta Ad Library URL runs immediately with 0 debounce
    const urlQuery =
      'https://www.facebook.com/ads/library/?active_status=active&view_all_page_id=595175873683310';
    controller.handleInput(urlQuery);
    assert.deepEqual(searches, ['富宇', 'abc', urlQuery]);
  });

  it('builds deduplicated search suggestion catalog and caps bounded suggestions to limit', () => {
    const ads = [
      { ad_archive_id: '1', page_id: 'p1', project_name: '富宇一緻', developer: '富宇建設', district: '北屯區' },
      { ad_archive_id: '2', page_id: 'p1', project_name: '富宇一緻', developer: '富宇建設', district: '北屯區' },
      { ad_archive_id: '3', page_id: 'p2', project_name: '富宇上和簡', developer: '富宇建設', district: '南屯區' },
      ...Array.from({ length: 55 }, (_, i) => ({
        ad_archive_id: `f_${i}`,
        page_id: `pf_${i}`,
        project_name: `富宇第${i + 1}案`,
        developer: '富宇建設',
        district: '西屯區',
      })),
      { ad_archive_id: 't1', page_id: 'pt1', project_name: '臺中之心', developer: '測試建設', district: '西屯區' },
    ];

    const catalog = buildSearchSuggestionCatalog(ads);
    // Deduplicates repeated ads for p1 and merges unique developers once
    assert.equal(
      catalog.filter((c) => c.kind === 'project' && c.pageId === 'p1').length,
      1,
    );
    assert.equal(
      catalog.filter((c) => c.kind === 'developer' && c.label === '富宇建設').length,
      1,
    );

    const capped = getSearchSuggestions(catalog, '富宇', 8);
    assert.equal(capped.length, 8);
    // Higher count developer/project matches surface cleanly
    assert.equal(capped[0].label, '富宇建設');
    assert.equal(capped[1].label, '富宇一緻');
    assert.equal(capped[1].count, 2);

    // 臺/台 normalization
    const twHits = getSearchSuggestions(catalog, '台中之心', 8);
    assert.ok(twHits.some((h) => h.label === '臺中之心'));

    // Empty and Meta URL queries return []
    assert.deepEqual(getSearchSuggestions(catalog, '   ', 8), []);
    assert.deepEqual(
      getSearchSuggestions(
        catalog,
        'https://www.facebook.com/ads/library/?view_all_page_id=595175873683310',
        8,
      ),
      [],
    );
  });

  it('uses WeakMap index cache while keeping dynamic user notes searchable and executes warm search across 3,500 ads under 50ms', () => {
    const adObj = {
      ad_archive_id: 'ad_cached_1',
      page_id: '595175873683310',
      page_name: '寶唐植未來',
      project_name: '寶唐植未來',
      developer: '寶唐建設',
      district: '大肚區',
      status: 'active',
      start_date: '2026-12-10',
      body: '大肚新案全新公開',
    };
    const dataset = [adObj];

    // First query warms WeakMap cache (note not present yet)
    assert.equal(
      filterAdsList(dataset, { ...BASE_FILTERS, search: 'vip客戶' }, { notes: {} }).length,
      0,
    );

    // Dynamically adding a user note later MUST match immediately without invalidating ad cache!
    const notes = { ad_cached_1: 'VIP客戶推薦必看' };
    assert.equal(
      filterAdsList(dataset, { ...BASE_FILTERS, search: 'vip客戶' }, { notes }).length,
      1,
    );

    // Multi-word query spanning ad field ('寶唐') + dynamic note ('必看')
    assert.equal(
      filterAdsList(dataset, { ...BASE_FILTERS, search: '寶唐 必看' }, { notes }).length,
      1,
    );

    // Editing/removing the note immediately updates match result
    assert.equal(
      filterAdsList(dataset, { ...BASE_FILTERS, search: '寶唐 必看' }, { notes: {} }).length,
      0,
    );

    // Performance benchmark across 3,500 realistic ad objects (exceeding live 3,157-ad scale)
    const bigAds = Array.from({ length: 3500 }, (_, i) => ({
      ad_archive_id: `bench_${i}`,
      page_id: `page_${i % 380}`,
      page_name: i % 50 === 0 ? '富宇上和簡' : `建案粉專 ${i}`,
      project_name: i % 50 === 0 ? '富宇上和簡' : `建案${i}`,
      developer: i % 50 === 0 ? '富宇建設' : `建商${i % 120}建設`,
      district: '北屯區',
      zone: '十四期重劃區',
      primary_appeal: '格局建材',
      secondary_appeals: ['商圈機能'],
      status: 'active',
      start_date: '2026-12-01',
      running_days: i % 90,
      collation_count: 1,
      body: `第 ${i} 筆台中新建案長篇廣告文案測試內容`,
    }));

    // Warm pass
    filterAdsList(bigAds, { ...BASE_FILTERS, search: '暖機查詢' });

    const startMs = performance.now();
    const benchHits = filterAdsList(bigAds, { ...BASE_FILTERS, search: '富宇上和簡' });
    const elapsedMs = performance.now() - startMs;

    assert.equal(benchHits.length, 70);
    assert.ok(
      elapsedMs < 50,
      `Expected warm filterAdsList across 3,500 ads to run < 50ms, took ${elapsedMs.toFixed(2)}ms`,
    );
  });

  it('slices progressive card batches accurately across 3,157 items', () => {
    const items = Array.from({ length: 3157 }, (_, i) => i);
    const first = sliceCardBatch(items, 0, 36);
    assert.equal(first.length, 36);
    assert.equal(first[0], 0);
    assert.equal(first[35], 35);

    const second = sliceCardBatch(items, 36, 36);
    assert.equal(second.length, 36);
    assert.equal(second[0], 36);

    const lastPartial = sliceCardBatch(items, 3132, 36);
    assert.equal(lastPartial.length, 25);
    assert.equal(lastPartial[24], 3156);

    assert.deepEqual(sliceCardBatch(items, 3157, 36), []);
  });
});

describe('Today New-Launch, Debut Project Freshness & UI Markup', () => {
  const NOW = new Date('2026-12-16T18:00:00+08:00');

  it('extracts observed timestamps with fallback order and computes project keys cleanly', () => {
    assert.equal(
      getAdObservedTimestampMs({
        first_seen_at: '2026-12-16T12:00:00+08:00',
        start_date: '2026-12-10',
        audited_at: '2026-12-11T00:00:00+08:00',
      }),
      Date.parse('2026-12-16T12:00:00+08:00'),
    );

    assert.equal(
      getAdObservedTimestampMs({
        first_seen_at: '',
        start_date: '2026-12-15',
        audited_at: '2026-12-16T09:00:00+08:00',
      }),
      Date.parse('2026-12-15T00:00:00+08:00'),
    );

    assert.equal(
      getAdObservedTimestampMs({
        first_seen_at: 'not-a-date',
        start_date: '',
        audited_at: '2026-12-16T09:30:00+08:00',
      }),
      Date.parse('2026-12-16T09:30:00+08:00'),
    );

    assert.ok(Number.isNaN(getAdObservedTimestampMs({})));
    assert.equal(
      getAdProjectKey({ page_id: 12345, project_name: '森嶼十四', page_name: '粉專名' }),
      '12345::森嶼十四',
    );
    assert.equal(
      getAdProjectKey({ page_id: '12345', page_name: '粉專名' }),
      '12345::粉專名',
    );
  });

  it('builds freshness index across active+ended ads, distinguishes debut vs old-project new ads, and computes summary', () => {
    const fixtureAds = [
      // Old project with an ended ad 20 days ago + a brand-new active ad 4 hours ago -> NOT debut!
      {
        ad_archive_id: 'old_ended',
        page_id: 'p_old',
        project_name: '老牌名宅',
        district: '西屯區',
        status: 'ended',
        start_date: '2026-11-20',
        first_seen_at: '2026-11-26T10:00:00+08:00',
      },
      {
        ad_archive_id: 'old_new_today',
        page_id: 'p_old',
        project_name: '老牌名宅',
        district: '西屯區',
        status: 'active',
        start_date: '2026-12-16',
        first_seen_at: '2026-12-16T14:00:00+08:00', // 4h ago
      },
      // Debut project A: two active ads, earliest 5h ago (newest debut project)
      {
        ad_archive_id: 'debut_a1',
        page_id: 'p_debut_a',
        project_name: '首發新案A',
        district: '北屯區',
        status: 'active',
        start_date: '2026-12-16',
        first_seen_at: '2026-12-16T13:00:00+08:00', // 5h ago
      },
      {
        ad_archive_id: 'debut_a2',
        page_id: 'p_debut_a',
        project_name: '首發新案A',
        district: '北屯區',
        status: 'active',
        start_date: '2026-12-16',
        first_seen_at: '2026-12-16T16:30:00+08:00', // 1.5h ago
      },
      // Debut project B: active ad 40h ago -> within 72h, NOT within 24h
      {
        ad_archive_id: 'debut_b1',
        page_id: 'p_debut_b',
        project_name: '首發新案B',
        district: '南屯區',
        status: 'active',
        start_date: '2026-12-15',
        first_seen_at: '2026-12-15T02:00:00+08:00', // 40h ago
      },
      // Ended-only debut project should NOT appear in active discovery summary
      {
        ad_archive_id: 'debut_ended_only',
        page_id: 'p_debut_ended',
        project_name: '秒下架案',
        district: '東區',
        status: 'ended',
        start_date: '2026-12-16',
        first_seen_at: '2026-12-16T15:00:00+08:00', // 3h ago
      },
      // Active stale ad (10 days ago)
      {
        ad_archive_id: 'stale_active',
        page_id: '999000111',
        project_name: '長青舊案',
        district: '烏日區',
        status: 'active',
        start_date: '2026-12-01',
        first_seen_at: '2026-12-06T12:00:00+08:00',
      },
    ];

    const { projectEarliestMs } = buildFreshnessIndex(fixtureAds, NOW);
    assert.equal(
      projectEarliestMs.get('p_old::老牌名宅'),
      Date.parse('2026-11-26T10:00:00+08:00'),
    );

    assert.equal(isAdNewToday(fixtureAds[1], NOW), true);
    assert.equal(isAdRecent3Days(fixtureAds[1], NOW), true);
    assert.equal(isDebutProjectAd(fixtureAds[1], projectEarliestMs, NOW), false);

    assert.equal(isAdNewToday(fixtureAds[4], NOW), false);
    assert.equal(isAdRecent3Days(fixtureAds[4], NOW), true);
    assert.equal(isDebutProjectAd(fixtureAds[4], projectEarliestMs, NOW), true);

    const summary = computeTodayDiscoverySummary(fixtureAds, NOW);
    assert.equal(summary.today24hCount, 3); // old_new_today + debut_a1 + debut_a2
    assert.equal(summary.recent3dCount, 4); // + debut_b1
    assert.equal(summary.debutAdsCount, 3); // debut_a1 + debut_a2 + debut_b1 (excludes old_new_today & ended)
    assert.equal(summary.debutProjects.length, 2);
    assert.deepEqual(summary.debutProjects[0], {
      projectName: '首發新案A',
      pageId: 'p_debut_a',
      district: '北屯區',
      adCount: 2,
      earliestMs: Date.parse('2026-12-16T13:00:00+08:00'),
    });
    assert.deepEqual(summary.debutProjects[1], {
      projectName: '首發新案B',
      pageId: 'p_debut_b',
      district: '南屯區',
      adCount: 1,
      earliestMs: Date.parse('2026-12-15T02:00:00+08:00'),
    });

    // filterAdsList freshness modes: old project adding a new ad today matches today_24h & recent_3d, NOT debut_project
    const todayHits = filterAdsList(
      fixtureAds,
      { ...BASE_FILTERS, freshness: 'today_24h' },
      { now: NOW },
    ).map((a) => a.ad_archive_id);
    assert.ok(todayHits.includes('old_new_today'));
    assert.ok(todayHits.includes('debut_a1'));
    assert.ok(todayHits.includes('debut_a2'));
    assert.equal(todayHits.length, 3);

    const recent3dHits = filterAdsList(
      fixtureAds,
      { ...BASE_FILTERS, freshness: 'recent_3d' },
      { now: NOW },
    ).map((a) => a.ad_archive_id);
    assert.ok(recent3dHits.includes('old_new_today'));
    assert.ok(recent3dHits.includes('debut_b1'));
    assert.equal(recent3dHits.length, 4);

    const debutHits = filterAdsList(
      fixtureAds,
      { ...BASE_FILTERS, freshness: 'debut_project' },
      { now: NOW },
    ).map((a) => a.ad_archive_id);
    assert.ok(!debutHits.includes('old_new_today'));
    assert.deepEqual(debutHits.sort(), ['debut_a1', 'debut_a2', 'debut_b1']);

    // Direct Meta URL lookup ignores freshness filter
    const urlHits = filterAdsList(
      fixtureAds,
      {
        ...BASE_FILTERS,
        freshness: 'debut_project',
        search: 'https://www.facebook.com/ads/library/?view_all_page_id=999000111',
      },
      { now: NOW },
    );
    assert.deepEqual(urlHits.map((a) => a.ad_archive_id), ['stale_active']);
  });

  it('breaks newest sort start_date ties using first_seen_at descending', () => {
    const ads = [
      {
        ad_archive_id: 'same_day_early',
        status: 'active',
        start_date: '2026-12-16',
        first_seen_at: '2026-12-16T09:00:00+08:00',
      },
      {
        ad_archive_id: 'prev_day_late',
        status: 'active',
        start_date: '2026-12-15',
        first_seen_at: '2026-12-16T22:00:00+08:00',
      },
      {
        ad_archive_id: 'same_day_latest_utc',
        status: 'active',
        start_date: '2026-12-16',
        first_seen_at: '2026-12-16T11:30:00Z', // 19:30+08:00
      },
      {
        ad_archive_id: 'same_day_mid',
        status: 'active',
        start_date: '2026-12-16',
        first_seen_at: '2026-12-16T15:00:00+08:00',
      },
      {
        ad_archive_id: 'same_day_no_ts',
        status: 'active',
        start_date: '2026-12-16',
      },
    ];

    const sortedIds = filterAdsList(ads, { ...BASE_FILTERS, sort: 'newest' }).map(
      (a) => a.ad_archive_id,
    );
    assert.deepEqual(sortedIds, [
      'same_day_latest_utc',
      'same_day_mid',
      'same_day_early',
      'same_day_no_ts',
      'prev_day_late',
    ]);
  });

  it('includes #fresh-banner, #pill-group-freshness, CLI track hint, and non-overlapping badge CSS', () => {
    const html = fs.readFileSync(path.resolve('web/index.html'), 'utf8');
    const css = fs.readFileSync(path.resolve('web/styles.css'), 'utf8');

    assert.ok(html.includes('id="fresh-banner"'));
    assert.ok(html.includes('id="pill-group-freshness"'));
    assert.ok(html.includes('npm run track --'));
    assert.ok(
      html.indexOf('id="project-banner"') < html.indexOf('id="fresh-banner"') &&
        html.indexOf('id="fresh-banner"') < html.indexOf('class="kpi-grid"'),
      'Expected #fresh-banner between #project-banner and .kpi-grid',
    );
    assert.ok(css.includes('.card-float-left'));
    assert.ok(css.includes('.card-float-left .status-badge-float'));
    assert.ok(css.includes('.fresh-badge-float--debut'));
    assert.ok(css.includes('.fresh-badge-float--today'));
  });
});

describe('P0-4 Freshness Guards, Debut Rename Exclusion, P1-2/P1-3 URL Sync & Issue #1 Media UX', () => {
  const NOW = new Date('2026-12-28T17:00:00+08:00');
  const DAY = 24 * 3600 * 1000;

  it('parses start_date as +08:00 and blocks backfilled old ads in today_24h, recent_3d, and debut_project', () => {
    assert.equal(getAdStartDateMs({ start_date: '2026-12-21' }), Date.parse('2026-12-21T00:00:00+08:00'));
    assert.equal(getAdStartDateMs({ start_date: '2026-12-21T08:30:00Z' }), Date.parse('2026-12-21T08:30:00Z'));
    assert.ok(Number.isNaN(getAdStartDateMs({ start_date: '' })));
    assert.ok(Number.isNaN(getAdStartDateMs({ start_date: 'invalid' })));

    const backfilledToday = {
      ad_archive_id: 'backfill_today',
      page_id: 'p_new1',
      project_name: '回溯舊案',
      status: 'active',
      start_date: '2026-12-10', // 18d old
      first_seen_at: '2026-12-28T12:00:00+08:00', // 5h ago
    };
    const eightDaysOldStart = {
      ad_archive_id: 'eight_d_start',
      page_id: 'p_new2',
      project_name: '八天前案',
      status: 'active',
      start_date: '2026-12-20', // > 7d old, <= 14d old
      first_seen_at: '2026-12-28T12:00:00+08:00',
    };
    const missingStart = {
      ad_archive_id: 'no_start',
      page_id: 'p_new3',
      project_name: '無起日新案',
      status: 'active',
      start_date: '',
      first_seen_at: '2026-12-28T12:00:00+08:00',
    };
    const freshAd = {
      ad_archive_id: 'fresh_ok',
      page_id: 'p_new4',
      project_name: '正宗新案',
      status: 'active',
      start_date: '2026-12-26',
      first_seen_at: '2026-12-28T12:00:00+08:00',
    };

    assert.equal(isAdNewToday(backfilledToday, NOW), false);
    assert.equal(isAdRecent3Days(backfilledToday, NOW), false);
    assert.equal(isAdNewToday(eightDaysOldStart, NOW), false);
    assert.equal(isAdRecent3Days(eightDaysOldStart, NOW), true);
    assert.equal(isAdNewToday(missingStart, NOW), true);
    assert.equal(isAdNewToday(freshAd, NOW), true);

    const fixture = [backfilledToday, eightDaysOldStart, missingStart, freshAd];
    const index = buildFreshnessIndex(fixture, NOW);
    assert.equal(isDebutProjectAd(backfilledToday, index, NOW), false);
    assert.equal(isDebutProjectAd(eightDaysOldStart, index, NOW), true);
    assert.equal(isDebutProjectAd(freshAd, index, NOW), true);
    // Backward-compatible Map argument still works
    assert.equal(isDebutProjectAd(backfilledToday, index.projectEarliestMs, NOW), false);
    assert.equal(isDebutProjectAd(freshAd, index.projectEarliestMs, NOW), true);
  });

  it('normalizes project punctuation keys and excludes Gemini rename variants on existing old pages', () => {
    assert.equal(
      getAdProjectKey({ page_id: '130362577664381', project_name: '坤悅‧泊岳' }),
      getAdProjectKey({ page_id: '130362577664381', project_name: '坤悅泊岳' }),
    );

    const ads = [
      // Punctuation variant of old project -> NOT debut
      {
        ad_archive_id: 'ky_old',
        page_id: 'p_ky',
        page_name: '坤悅泊岳',
        project_name: '坤悅‧泊岳',
        status: 'ended',
        start_date: '2026-11-10',
        first_seen_at: '2026-11-12T10:00:00+08:00',
      },
      {
        ad_archive_id: 'ky_new',
        page_id: 'p_ky',
        page_name: '坤悅泊岳',
        project_name: '坤悅泊岳',
        status: 'active',
        start_date: '2026-12-27',
        first_seen_at: '2026-12-28T10:00:00+08:00',
      },
      // Reordered dual-project rename variant on old page -> NOT debut
      {
        ad_archive_id: 'hy_old',
        page_id: 'p_hy',
        page_name: '惠宇建設',
        project_name: '惠宇仁平MY PARK / 惠宇洲際The Grand',
        status: 'active',
        start_date: '2026-11-15',
        first_seen_at: '2026-11-16T10:00:00+08:00',
      },
      {
        ad_archive_id: 'hy_rename',
        page_id: 'p_hy',
        page_name: '惠宇建設',
        project_name: '惠宇洲際The Grand ＆ 惠宇仁平MY PARK',
        status: 'active',
        start_date: '2026-12-27',
        first_seen_at: '2026-12-28T11:00:00+08:00',
      },
      // Substring & superset variants + page_name match -> NOT debut
      {
        ad_archive_id: 'kl_old',
        page_id: 'p_kl',
        page_name: '坤聯富原粹 豐原大3房',
        project_name: '坤聯富原粹',
        status: 'active',
        start_date: '2026-12-01',
        first_seen_at: '2026-12-10T10:00:00+08:00',
      },
      {
        ad_archive_id: 'kl_sub',
        page_id: 'p_kl',
        page_name: '坤聯富原粹 豐原大3房',
        project_name: '原粹',
        status: 'active',
        start_date: '2026-12-25',
        first_seen_at: '2026-12-28T10:00:00+08:00',
      },
      {
        ad_archive_id: 'ws_old',
        page_id: 'p_ws',
        page_name: '文商15',
        project_name: '綠美圖首席',
        status: 'active',
        start_date: '2026-12-05',
        first_seen_at: '2026-12-11T10:00:00+08:00',
      },
      {
        ad_archive_id: 'ws_pagename',
        page_id: 'p_ws',
        page_name: '文商15',
        project_name: '文商15',
        status: 'active',
        start_date: '2026-12-26',
        first_seen_at: '2026-12-28T10:00:00+08:00',
      },
      // Distinct new project on older multi-project page -> STILL debut
      {
        ad_archive_id: 'ag_old',
        page_id: 'p_agency',
        page_name: '海悅廣告 Hiyes.tw',
        project_name: '皇普14期新案',
        status: 'active',
        start_date: '2026-12-01',
        first_seen_at: '2026-12-10T10:00:00+08:00',
      },
      {
        ad_archive_id: 'ag_new',
        page_id: 'p_agency',
        page_name: '海悅廣告 Hiyes.tw',
        project_name: '寶石敦岳',
        status: 'active',
        start_date: '2026-12-25',
        first_seen_at: '2026-12-28T10:00:00+08:00',
      },
      // Distinct project sharing only 2-char builder prefix on older page -> STILL debut
      {
        ad_archive_id: 'mt_old',
        page_id: 'p_mt',
        page_name: '地產達人秀',
        project_name: '睦唐與樹',
        status: 'active',
        start_date: '2026-12-01',
        first_seen_at: '2026-12-15T10:00:00+08:00',
      },
      {
        ad_archive_id: 'mt_new',
        page_id: 'p_mt',
        page_name: '地產達人秀',
        project_name: '睦唐大隱德芳',
        status: 'active',
        start_date: '2026-12-25',
        first_seen_at: '2026-12-28T10:00:00+08:00',
      },
    ];

    const index = buildFreshnessIndex(ads, NOW);
    const debutIds = filterAdsList(ads, { ...BASE_FILTERS, freshness: 'debut_project' }, {
      now: NOW,
      freshnessIndex: index,
    }).map((a) => a.ad_archive_id);
    assert.deepEqual(debutIds.sort(), ['ag_new', 'mt_new']);

    const summary = computeTodayDiscoverySummary(ads, NOW, index);
    assert.equal(summary.debutAdsCount, 2);
    assert.equal(summary.debutProjects.length, 2);
  });

  it('enforces 0 stale start_date leaks in live web/data/ads.json freshness views', () => {
    const ads = JSON.parse(fs.readFileSync(path.resolve('web/data/ads.json'), 'utf8'));
    const meta = JSON.parse(fs.readFileSync(path.resolve('web/data/meta.json'), 'utf8'));
    const now = new Date(meta.last_updated);
    const nowMs = now.getTime();
    const index = buildFreshnessIndex(ads, now);
    const summary = computeTodayDiscoverySummary(ads, now, index);

    const todayList = filterAdsList(ads, { ...BASE_FILTERS, freshness: 'today_24h' }, { now, freshnessIndex: index });
    const recent3dList = filterAdsList(ads, { ...BASE_FILTERS, freshness: 'recent_3d' }, { now, freshnessIndex: index });
    const debutList = filterAdsList(ads, { ...BASE_FILTERS, freshness: 'debut_project' }, { now, freshnessIndex: index });

    assert.equal(todayList.length, summary.today24hCount);
    assert.equal(recent3dList.length, summary.recent3dCount);
    assert.equal(debutList.length, summary.debutAdsCount);

    assert.equal(
      todayList.filter((a) => {
        const s = getAdStartDateMs(a);
        return Number.isFinite(s) && nowMs - s > 7 * DAY;
      }).length,
      0,
    );
    assert.equal(
      recent3dList.filter((a) => {
        const s = getAdStartDateMs(a);
        return Number.isFinite(s) && nowMs - s > 14 * DAY;
      }).length,
      0,
    );
    assert.equal(
      debutList.filter((a) => {
        const s = getAdStartDateMs(a);
        return Number.isFinite(s) && nowMs - s > 14 * DAY;
      }).length,
      0,
    );
  });

  it('syncs ?freshness= bidirectionally via history.replaceState and clears all filters on #fresh-banner project clicks', () => {
    const origWindow = globalThis.window;
    const calls = [];
    const mockWindow = {
      location: { href: 'https://example.test/dashboard/?district=%E5%8C%97%E5%B1%AF%E5%8D%80' },
      history: {
        replaceState(_state, _title, nextUrl) {
          const href = String(nextUrl);
          calls.push(href);
          mockWindow.location.href = href;
        },
      },
    };
    globalThis.window = mockWindow;
    try {
      syncFreshnessUrlParam('debut_project');
      assert.equal(
        mockWindow.location.href,
        'https://example.test/dashboard/?district=%E5%8C%97%E5%B1%AF%E5%8D%80&freshness=debut_project',
      );
      syncFreshnessUrlParam('today_24h');
      assert.ok(mockWindow.location.href.includes('freshness=today_24h'));
      syncFreshnessUrlParam('invalid_value');
      assert.ok(!mockWindow.location.href.includes('freshness='));
      syncFreshnessUrlParam('recent_3d');
      assert.ok(mockWindow.location.href.includes('freshness=recent_3d'));
      syncFreshnessUrlParam('');
      assert.ok(!mockWindow.location.href.includes('freshness='));
      assert.ok(mockWindow.location.href.includes('district='));
      assert.ok(calls.length >= 4);
    } finally {
      if (origWindow === undefined) delete globalThis.window;
      else globalThis.window = origWindow;
    }

    const appSrc = fs.readFileSync(path.resolve('web/app.js'), 'utf8');
    assert.ok(!appSrc.includes('clearFreshnessUrlParam'), 'Expected clearFreshnessUrlParam to be replaced');
    assert.ok(
      (appSrc.match(/syncFreshnessUrlParam\(/g) || []).length >= 7,
      'Expected syncFreshnessUrlParam to be invoked across all freshness mutation sites',
    );
    assert.ok(
      appSrc.includes("if (projLink.classList.contains('project-hit-pill') || projLink.closest('#fresh-banner'))"),
      'Expected #fresh-banner project links to share full filter clearing with project-hit-pill',
    );
  });

  it('renders Issue #1 direct video play, missing-video Meta CTA, blank-image fallback, safe URLs, and resilient CSS', () => {
    assert.equal(getSafeHttpUrl('https://www.facebook.com/ads/library/?id=1'), 'https://www.facebook.com/ads/library/?id=1');
    assert.equal(getSafeHttpUrl('http://example.com/ad'), 'http://example.com/ad');
    assert.equal(getSafeHttpUrl('javascript:alert(1)'), '');
    assert.equal(getAdMetaLibraryUrl({ ad_archive_id: '999', ad_library_url: 'javascript:alert(1)' }), '');
    assert.equal(
      getAdMetaLibraryUrl({ ad_archive_id: '999', ad_library_url: '' }),
      'https://www.facebook.com/ads/library/?id=999',
    );

    // 1. Video ad WITH video_url: separate .ad-card__media-content from floating badges
    const videoCardHtml = renderSingleCardHtml({
      ad_archive_id: 'vid_ok',
      page_id: 'p1',
      project_name: '影音測試案',
      status: 'active',
      media_type: 'video',
      video_url: 'https://cdn.example.com/vid.mp4',
      video_poster_url: 'https://cdn.example.com/poster.jpg',
      ad_library_url: 'https://www.facebook.com/ads/library/?id=vid_ok',
      collation_count: 3,
      platforms: ['FACEBOOK'],
    });
    assert.ok(videoCardHtml.includes('class="ad-card__media-content"'));
    assert.ok(videoCardHtml.includes('class="video-lazy-overlay js-play-lazy-video"'));
    assert.ok(videoCardHtml.includes('點擊播放影片'));
    assert.ok(videoCardHtml.includes('data-ad-library-url="https://www.facebook.com/ads/library/?id=vid_ok"'));
    const contentCloseIdx = videoCardHtml.indexOf('</div>\n        <div class="card-float-left">');
    assert.ok(contentCloseIdx > -1, 'Expected .card-float-left outside .ad-card__media-content');
    assert.ok(videoCardHtml.indexOf('variant-badge-float') > contentCloseIdx);

    // 2. Poster-only video ad WITHOUT video_url
    const posterOnlyHtml = renderSingleCardHtml({
      ad_archive_id: 'vid_missing',
      page_id: 'p2',
      project_name: '缺影片測試案',
      status: 'active',
      media_type: 'video',
      video_url: null,
      video_poster_url: 'https://cdn.example.com/poster2.jpg',
      ad_library_url: 'https://www.facebook.com/ads/library/?id=vid_missing',
    });
    assert.ok(posterOnlyHtml.includes('https://cdn.example.com/poster2.jpg'));
    assert.ok(posterOnlyHtml.includes('影片補抓中'));
    assert.ok(posterOnlyHtml.includes('前往 Meta 觀看影片 ↗'));
    assert.ok(posterOnlyHtml.includes('target="_blank" rel="noopener"'));
    assert.ok(!posterOnlyHtml.includes('js-play-lazy-video'));

    // Detail Modal CTA for missing video (valid vs unsafe URL)
    const modalMissingSafe = buildModalMissingVideoHtml(
      {
        ad_archive_id: 'vid_missing',
        ad_library_url: 'https://www.facebook.com/ads/library/?id=vid_missing',
      },
      { poster: 'https://cdn.example.com/poster2.jpg', projName: '缺影片測試案' },
    );
    assert.ok(modalMissingSafe.includes('影片檔補抓中，前往 Meta 檔案庫直接播放 ↗'));
    assert.ok(modalMissingSafe.includes('class="modal-meta-cta"'));

    const modalMissingUnsafe = buildModalMissingVideoHtml(
      {
        ad_archive_id: 'vid_bad',
        ad_library_url: 'javascript:alert(1)',
      },
      { poster: '', projName: '不安全連結測試' },
    );
    assert.ok(!modalMissingUnsafe.includes('javascript:'));
    assert.ok(!modalMissingUnsafe.includes('href='));

    // 3. Non-video ad with images.length === 0
    const blankImgHtml = renderSingleCardHtml({
      ad_archive_id: 'img_missing',
      page_id: 'p3',
      project_name: '缺圖測試案',
      status: 'active',
      media_type: 'image',
      images: [],
      ad_library_url: 'https://www.facebook.com/ads/library/?id=img_missing',
    });
    assert.ok(blankImgHtml.includes('class="media-placeholder media-placeholder--missing'));
    assert.ok(blankImgHtml.includes('圖片補抓中'));
    assert.ok(blankImgHtml.includes('前往 Meta 看原素材 ↗'));
    assert.ok(blankImgHtml.includes('target="_blank" rel="noopener"'));

    // 4. Verify playback resilience & capture-phase IMG fallback code + CSS
    const appSrc = fs.readFileSync(path.resolve('web/app.js'), 'utf8');
    const css = fs.readFileSync(path.resolve('web/styles.css'), 'utf8');
    assert.ok(appSrc.includes("video.setAttribute('webkit-playsinline', '')"));
    assert.ok(appSrc.includes('const playPromise = video.play();'));
    assert.ok(appSrc.includes('video.muted = true;'));
    assert.ok(appSrc.includes('影片暫無法播放'));
    assert.ok(appSrc.includes('圖片暫無法載入'));
    assert.ok(appSrc.includes("target.dataset.fallbackApplied = '1'"));
    assert.ok(appSrc.includes("document.addEventListener(\n    'error'"));

    assert.ok(css.includes('.ad-card__media-content'));
    assert.ok(css.includes('.media-fallback'));
    assert.ok(css.includes('.video-missing-overlay'));
    assert.ok(css.includes('.video-fallback-btn'));
    assert.ok(css.includes('.modal-meta-cta'));
    assert.match(css, /\.variant-badge-float\s*\{[^}]*pointer-events:\s*none/s);
    assert.match(css, /\.card-float-left\s*\{[^}]*pointer-events:\s*none/s);
  });
});



import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasExplicitTaichungSignal, isMultiCityDeveloperPage, prefilterAd } from '../src/filters/prefilter.js';
import { buildRoundRobinQueue, processPendingQueue } from '../src/pipeline/audit-queue.js';
import {
  purgeIrrelevantPendingItems,
  reclassifyKnownMultiCityPages,
  reconcilePagePendingStatus,
  unblockFalseTollFreeRejections,
} from '../src/pipeline/run-pipeline.js';
import { StateStore } from '../src/pipeline/state-store.js';
import { MediaStore } from '../src/storage/media-store.js';
import { buildAdLibraryUrl } from '../src/crawler/meta-ad-library.js';

describe('Optimizations 1+2+3: Round-Robin Queue, Multi-City Classification & Early Noise Filter', () => {
  it('buildRoundRobinQueue drains Tier 0 Round 0 -> Tier 1 (top 30) Round 0 -> remaining Tier 0 -> Tier 1 -> Tier 2 -> Tier 3 -> Tier 4 (ended)', () => {
    const pagesMap = {
      '137384896417744': { page_id: '137384896417744', page_name: '遠雄房地產', category: 'multi_city_developer' },
      '145376481997044': { page_id: '145376481997044', page_name: '精銳 WORLD', category: 'taichung_project' },
      '145376481997055': { page_id: '145376481997055', page_name: '已下架建案粉專', category: 'taichung_project' },
    };

    const items = [
      // Tier 3 multi_city_developer
      { ad_archive_id: 'fg_1', page_id: '137384896417744', page_name: '遠雄房地產', queued_at: '2026-12-10T09:00:01+08:00' },
      { ad_archive_id: 'fg_2', page_id: '137384896417744', page_name: '遠雄房地產', queued_at: '2026-12-10T09:00:02+08:00' },
      // Tier 0 known Taichung project with 2 active ads
      { ad_archive_id: 'jr_1', page_id: '145376481997044', page_name: '精銳 WORLD', queued_at: '2026-12-10T09:05:01+08:00' },
      { ad_archive_id: 'jr_2', page_id: '145376481997044', page_name: '精銳 WORLD', queued_at: '2026-12-10T09:05:02+08:00' },
      // Tier 4 all-ended page (must go dead last!)
      { ad_archive_id: 'ended_1', page_id: '145376481997055', page_name: '已下架建案粉專', status: 'ended', queued_at: '2026-12-10T08:00:00+08:00' },
      // Tier 2 ambiguous unknown page
      { ad_archive_id: 'ambig_1', page_id: '999099', page_name: '某生活雜貨粉絲團', body: '日常好物分享', queued_at: '2026-12-10T09:10:00+08:00' },
      // Tier 1 brand-new strong-housing Taichung projects
      { ad_archive_id: 'newA_1', page_id: '999001', page_name: '坤悅涵仰 - 太平區新建案', queued_at: '2026-12-10T10:00:01+08:00' },
      { ad_archive_id: 'newA_2', page_id: '999001', page_name: '坤悅涵仰 - 太平區新建案', queued_at: '2026-12-10T10:00:02+08:00' },
      { ad_archive_id: 'newB_1', page_id: '999002', page_name: '櫻花建設台中高鐵新案', queued_at: '2026-12-10T10:01:01+08:00' },
    ];

    const ordered = buildRoundRobinQueue(items, pagesMap).map((x) => x.ad_archive_id);

    assert.deepEqual(ordered, [
      'jr_1',     // Tier 0 Round 0
      'newA_1',   // Tier 1 Top-30 Round 0
      'newB_1',   // Tier 1 Top-30 Round 0
      'jr_2',     // Tier 0 remaining rounds drained completely before Tier 1 round 1+
      'newA_2',   // Tier 1 remaining rounds
      'ambig_1',  // Tier 2
      'fg_1',     // Tier 3
      'fg_2',     // Tier 3
      'ended_1',  // Tier 4 ended dead last
    ]);
  });

  it('isMultiCityDeveloperPage distinguishes nationwide corporate pages from single Taichung project pages', () => {
    assert.equal(isMultiCityDeveloperPage('遠雄房地產'), true);
    assert.equal(isMultiCityDeveloperPage('興富發建設'), true);
    assert.equal(isMultiCityDeveloperPage('國泰建設'), true);
    assert.equal(isMultiCityDeveloperPage('信義代銷'), true);
    assert.equal(isMultiCityDeveloperPage('海悅國際'), true);
    assert.equal(isMultiCityDeveloperPage('樂居Daniel'), true);

    // Single Taichung project pages MUST stay taichung_project
    assert.equal(isMultiCityDeveloperPage('遠雄洄山行'), false);
    assert.equal(isMultiCityDeveloperPage('大陸建設・豐蒔'), false);
    assert.equal(isMultiCityDeveloperPage('亞昕嶼森'), false);
    assert.equal(isMultiCityDeveloperPage('櫻花建設台中高鐵新案'), false);
    assert.equal(isMultiCityDeveloperPage('信義代銷－台中十四期新案'), false);
  });

  it('reclassifyKnownMultiCityPages upgrades portals and downgrades broker pages without touching manual_watchlist', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-reclass-'));
    const store = new StateStore({
      pagesFile: path.join(tmpDir, 'pages.json'),
      pendingFile: path.join(tmpDir, 'pending.json'),
      rejectedAdsFile: path.join(tmpDir, 'rejected.json'),
      discoveryStateFile: path.join(tmpDir, 'disc.json'),
      webAdsFile: path.join(tmpDir, 'ads.json'),
      webMetaFile: path.join(tmpDir, 'meta.json'),
    });

    store.savePages({
      pages: {
        '137384896417744': { page_id: '137384896417744', page_name: '遠雄房地產', category: 'taichung_project' },
        '100605338848141': { page_id: '100605338848141', page_name: '樂居Daniel', category: 'taichung_project' },
        '665190940006550': { page_id: '665190940006550', page_name: '仲介帶你看', category: 'taichung_project' },
        '343407312198429': { page_id: '343407312198429', page_name: '遠雄洄山行', category: 'taichung_project' },
        '555': { page_id: '555', page_name: '國泰建設', category: 'manual_watchlist' },
      },
    });

    const changed = reclassifyKnownMultiCityPages(store, { log: () => {} });
    assert.equal(changed, 3);
    const updated = store.loadPages();
    assert.equal(updated.pages['137384896417744'].category, 'multi_city_developer');
    assert.equal(updated.pages['100605338848141'].category, 'multi_city_developer');
    assert.equal(updated.pages['665190940006550'].category, 'rejected');
    assert.equal(updated.pages['343407312198429'].category, 'taichung_project');
    assert.equal(updated.pages['555'].category, 'manual_watchlist');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('early-filters securities/novels spam page_names and non-Taichung transit markers with 0 Gemini calls', async () => {
    assert.equal(
      prefilterAd({ page_name: '富邦證券 富貴財神幫', body: '台股開戶優惠' }).pass,
      false,
    );
    assert.equal(
      prefilterAd({ page_name: '城裡情緣小說館', body: '最新連載免費看' }).pass,
      false,
    );
    assert.equal(
      prefilterAd(
        { page_name: '遠雄房地產', body: '捷運板南線首排、機捷A7生活圈全新公開' },
        { pageCategory: 'multi_city_developer' },
      ).pass,
      false,
    );
    // Genuine Taichung ad on 遠雄房地產 still passes to Gemini!
    assert.equal(
      prefilterAd(
        { page_name: '遠雄房地產', body: '台中北屯機捷特區全新2-3房 04-2437-1234' },
        { pageCategory: 'multi_city_developer' },
      ).pass,
      true,
    );

    // Verify processPendingQueue cleans prefilter noise BEFORE calling Gemini
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-recheck-'));
    const paths = {
      pagesFile: path.join(tmpDir, 'pages.json'),
      pendingFile: path.join(tmpDir, 'pending.json'),
      rejectedAdsFile: path.join(tmpDir, 'rejected.json'),
      discoveryStateFile: path.join(tmpDir, 'disc.json'),
      cacheMediaDir: path.join(tmpDir, '.cache', 'media'),
      webAdsFile: path.join(tmpDir, 'ads.json'),
      webMetaFile: path.join(tmpDir, 'meta.json'),
      webMediaDir: path.join(tmpDir, 'web', 'media'),
    };
    const stateStore = new StateStore(paths);
    const mediaStore = new MediaStore({ r2: { enabled: false }, paths });

    stateStore.savePending({
      items: {
        spam_sec: {
          ad_archive_id: 'spam_sec',
          page_id: '367066403728711',
          page_name: '富邦證券 富貴財神幫',
          body: '開戶抽大獎',
          queued_at: '2026-12-10T09:00:00+08:00',
        },
        spam_novel: {
          ad_archive_id: 'spam_novel',
          page_id: '919842631220279',
          page_name: '城裡情緣小說館',
          body: '總裁小說限免',
          queued_at: '2026-12-10T09:01:00+08:00',
        },
      },
    });

    let geminiCalls = 0;
    const stats = await processPendingQueue({
      stateStore,
      mediaStore,
      auditor: {
        auditAd: async () => {
          geminiCalls += 1;
          throw new Error('Should not be called for prefilter-rejected items');
        },
      },
      delayMs: 0,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    assert.equal(geminiCalls, 0);
    assert.equal(stats.prefilterCleaned, 2);
    assert.equal(Object.keys(stateStore.loadPending().items).length, 0);
    assert.equal(Object.keys(stateStore.loadRejectedAds().rejected).length, 2);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('classifies nationwide portals (樂居 / 房地王) as multi_city_developer and auto-unblocks 0800 & taichung_project multi_city false rejects', () => {
    assert.equal(isMultiCityDeveloperPage('樂居'), true);
    assert.equal(isMultiCityDeveloperPage('房地王 housetube.tw'), true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-unblock-'));
    const store = new StateStore({
      pagesFile: path.join(tmpDir, 'pages.json'),
      pendingFile: path.join(tmpDir, 'pending.json'),
      rejectedAdsFile: path.join(tmpDir, 'rejected.json'),
      discoveryStateFile: path.join(tmpDir, 'disc.json'),
      webAdsFile: path.join(tmpDir, 'ads.json'),
      webMetaFile: path.join(tmpDir, 'meta.json'),
    });

    store.savePages({
      pages: {
        '101682932396853': { page_id: '101682932396853', page_name: '浩瀚創立方4x4', category: 'taichung_project' },
        '137384896417744': { page_id: '137384896417744', page_name: '遠雄房地產', category: 'multi_city_developer' },
      },
    });

    store.saveRejectedAds({
      rejected: {
        false_0800: {
          ad_archive_id: 'false_0800',
          source: 'prefilter',
          reason: 'outside_taichung_phone',
          details: 'Non-Taichung landline detected (0800623888) without Taichung 04-2/04-3 phone',
        },
        false_101: {
          ad_archive_id: 'false_101',
          page_id: '101682932396853',
          source: 'prefilter',
          reason: 'outside_taichung_multi_city',
          details: 'Matched non-Taichung landmark/transit "台北101" with no Taichung site evidence',
        },
        true_multi_city: {
          ad_archive_id: 'true_multi_city',
          page_id: '137384896417744',
          source: 'prefilter',
          reason: 'outside_taichung_multi_city',
          details: 'Matched non-Taichung landmark/transit "捷運板南線" with no Taichung site evidence',
        },
        true_taipei: {
          ad_archive_id: 'true_taipei',
          source: 'prefilter',
          reason: 'outside_taichung_phone',
          details: 'Non-Taichung landline detected (02-2531-5388) without Taichung 04-2/04-3 phone',
        },
        true_changhua: {
          ad_archive_id: 'true_changhua',
          source: 'prefilter',
          reason: 'outside_taichung_phone',
          details: 'Non-Taichung landline detected (04-722-8899) without Taichung 04-2/04-3 phone',
        },
      },
    });

    const unblocked = unblockFalseTollFreeRejections(store, { log: () => {} });
    assert.equal(unblocked, 2);
    const remaining = Object.keys(store.loadRejectedAds().rejected);
    assert.deepEqual(remaining.sort(), ['true_changhua', 'true_multi_city', 'true_taipei']);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uses keyword_exact_phrase for single-token brand queries and purges Track B fuzzy spam while preserving known 0-text & real housing ads', () => {
    const exactUrl = buildAdLibraryUrl({ query: '恆山' });
    assert.ok(exactUrl.includes('search_type=keyword_exact_phrase'));
    const multiUrl = buildAdLibraryUrl({ query: '04-2 接待中心' });
    assert.ok(multiUrl.includes('search_type=keyword_unordered'));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-purge-'));
    const store = new StateStore({
      pagesFile: path.join(tmpDir, 'pages.json'),
      pendingFile: path.join(tmpDir, 'pending.json'),
      rejectedAdsFile: path.join(tmpDir, 'rejected.json'),
      discoveryStateFile: path.join(tmpDir, 'disc.json'),
      webAdsFile: path.join(tmpDir, 'ads.json'),
      webMetaFile: path.join(tmpDir, 'meta.json'),
    });

    store.savePages({
      pages: {
        '382662984938602': { page_id: '382662984938602', page_name: '大城吾界', category: 'taichung_project' },
      },
    });

    store.savePending({
      items: {
        known_zero_text: {
          ad_archive_id: 'known_zero_text',
          page_id: '382662984938602',
          page_name: '大城吾界',
          body: '',
        },
        fuzzy_pchome: {
          ad_archive_id: 'fuzzy_pchome',
          page_id: '203507002993446',
          page_name: 'PChome 24h購物',
          body: '年末限時優惠發送中，和好友一起搶購！',
          discovery_track: 'track_b_developers',
          discovery_hint: { developer: '和發建設' },
        },
        fuzzy_drama: {
          ad_archive_id: 'fuzzy_drama',
          page_id: '146194868572877',
          page_name: 'DramaboxLite-Romance minidrama2',
          body: '總裁歸來精彩短劇免費看',
          discovery_track: 'track_c_geo',
        },
        real_new_project: {
          ad_archive_id: 'real_new_project',
          page_id: '978030375389244',
          page_name: '恆山千隅｜13期公園首排2-3房',
          body: '13期公園首排，預約鑑賞：(04)2371-0888 #恆山建設',
          discovery_track: 'track_b_developers',
          discovery_hint: { developer: '恆山建設' },
        },
      },
    });

    const res = purgeIrrelevantPendingItems(store, { log: () => {} });
    assert.equal(res.totalPurged, 2);
    assert.deepEqual(Object.keys(store.loadPending().items).sort(), [
      'known_zero_text',
      'real_new_project',
    ]);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reconcilePagePendingStatus marks unseen pending ads ended ONLY when reachedEnd === true && !error', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pend-rec-'));
    const store = new StateStore({
      pagesFile: path.join(tmpDir, 'pages.json'),
      pendingFile: path.join(tmpDir, 'pending.json'),
      rejectedAdsFile: path.join(tmpDir, 'rejected.json'),
      discoveryStateFile: path.join(tmpDir, 'disc.json'),
      webAdsFile: path.join(tmpDir, 'ads.json'),
      webMetaFile: path.join(tmpDir, 'meta.json'),
    });

    store.savePending({
      items: {
        ad_active: { ad_archive_id: 'ad_active', page_id: '100', status: 'active' },
        ad_gone: { ad_archive_id: 'ad_gone', page_id: '100', status: 'active' },
        other_page: { ad_archive_id: 'other_page', page_id: '200', status: 'active' },
      },
    });

    // Incomplete scroll must NOT mark ad_gone as ended
    const skipped = reconcilePagePendingStatus(store, {
      pageId: '100',
      activeAds: [{ ad_archive_id: 'ad_active' }],
      reachedEnd: false,
      error: null,
    });
    assert.equal(skipped, 0);
    assert.equal(store.loadPending().items.ad_gone.status, 'active');

    // Verified reachedEnd === true marks ad_gone as ended, leaves ad_active & other_page active
    const marked = reconcilePagePendingStatus(store, {
      pageId: '100',
      activeAds: [{ ad_archive_id: 'ad_active' }],
      reachedEnd: true,
      error: null,
    });
    assert.equal(marked, 1);
    const after = store.loadPending().items;
    assert.equal(after.ad_active.status, 'active');
    assert.equal(after.ad_gone.status, 'ended');
    assert.equal(after.other_page.status, 'active');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('promotes multi_city_developer ads with explicit Taichung signals to Tier 0 while keeping outer/generic ads in Tier 3', () => {
    const pagesMap = {
      '100605338848141': { page_id: '100605338848141', page_name: '樂居Daniel', category: 'multi_city_developer' },
      '107805318518951': { page_id: '107805318518951', page_name: '1510 房產一五一十説', category: 'multi_city_developer' },
      '137384896417744': { page_id: '137384896417744', page_name: '遠雄房地產', category: 'multi_city_developer' },
    };

    const items = [
      // Tier 2 ambiguous unknown page
      { ad_archive_id: 'ambig_t2', page_id: '888001', page_name: '某生活粉絲團', body: '日常優惠活動', queued_at: '2026-12-12T09:00:00+08:00' },
      // multi_city_developer without Taichung signals -> must remain Tier 3
      { ad_archive_id: 'daniel_other', page_id: '100605338848141', page_name: '樂居Daniel', body: '2026買房必看攻略講座', queued_at: '2026-12-12T09:01:00+08:00' },
      { ad_archive_id: 'fg_other', page_id: '137384896417744', page_name: '遠雄房地產', body: '品牌建築美學週年慶', queued_at: '2026-12-12T09:02:00+08:00' },
      // multi_city_developer with explicit Taichung signals -> promoted to Tier 0
      { ad_archive_id: 'daniel_tc1', page_id: '100605338848141', page_name: '樂居Daniel', body: '水湳經貿園區新案 宏廈珩豐', queued_at: '2026-12-12T09:03:00+08:00' },
      { ad_archive_id: 'daniel_tc2', page_id: '100605338848141', page_name: '樂居Daniel', body: '北屯區十四期重劃區 亞昕康橋大道', queued_at: '2026-12-12T09:04:00+08:00' },
      { ad_archive_id: 'p1510_tc', page_id: '107805318518951', page_name: '1510 房產一五一十説', body: '豐原區新建案實地開箱', queued_at: '2026-12-12T09:05:00+08:00' },
      { ad_archive_id: 'fg_tc', page_id: '137384896417744', page_name: '遠雄房地產', body: '台中清水區 04-2656-1234', queued_at: '2026-12-12T09:06:00+08:00' },
    ];

    assert.equal(hasExplicitTaichungSignal(items[1]), false);
    assert.equal(hasExplicitTaichungSignal(items[3]), true);
    assert.equal(hasExplicitTaichungSignal(items[5]), true);
    assert.equal(hasExplicitTaichungSignal(items[6]), true);

    const ordered = buildRoundRobinQueue(items, pagesMap).map((x) => x.ad_archive_id);
    const tier0Ids = ordered.slice(0, 4);
    assert.equal(new Set(tier0Ids).size, 4);
    assert.ok(tier0Ids.includes('daniel_tc1'));
    assert.ok(tier0Ids.includes('daniel_tc2'));
    assert.ok(tier0Ids.includes('p1510_tc'));
    assert.ok(tier0Ids.includes('fg_tc'));

    const ambigIdx = ordered.indexOf('ambig_t2');
    const danielOtherIdx = ordered.indexOf('daniel_other');
    const fgOtherIdx = ordered.indexOf('fg_other');
    assert.ok(ambigIdx > 3, 'Tier 2 item must follow all Tier 0 promoted Taichung items');
    assert.ok(danielOtherIdx > ambigIdx && fgOtherIdx > ambigIdx, 'Non-Taichung multi-city ads stay in Tier 3 behind Tier 2');
  });

  it('rejects A7/Huaya/Wanfang/North-Kaohsiung/Dalin outer-county markers on multi_city_developer pages while passing Taichung ads', () => {
    const outerCases = [
      { page_name: '樂居Daniel', body: '緊鄰 A7體育大學站 與樂善國小，三房含車位首選' },
      { page_name: '樂居Daniel', body: '華亞科旁全新電梯大樓，下樓即公園' },
      { page_name: '遠雄房地產', body: '入主北高蛋黃核心，精華商圈靜巷兩房' },
      { page_name: '樂居', body: '萬芳醫院站步行3分鐘，文教生活圈新公開' },
      { page_name: '房地王 housetube.tw', body: '嘉義大林高投報預售好宅推薦' },
    ];

    for (const ad of outerCases) {
      const res = prefilterAd(ad, { pageCategory: 'multi_city_developer' });
      assert.equal(res.pass, false, `Expected prefilterAd to reject: ${ad.body}`);
    }

    const taichungCases = [
      { page_name: '樂居Daniel', body: '水湳中央公園第一排 宏廈珩豐 2-3房全新公開' },
      { page_name: '1510 房產一五一十説', body: '豐原區新建案 3房雙衛浴採光超棒 04-2520-8888' },
    ];

    for (const ad of taichungCases) {
      const res = prefilterAd(ad, { pageCategory: 'multi_city_developer' });
      assert.equal(res.pass, true, `Expected prefilterAd to pass Taichung ad: ${ad.body}`);
    }
  });

  it('processPendingQueue rechecks Track C discoveryTrack noise with 0 Gemini calls and passes multi_city_developers bucket to learnDeveloperToRoster', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-audit-p012-'));
    const seedsDir = path.join(tmpDir, 'data', 'seeds');
    fs.mkdirSync(seedsDir, { recursive: true });
    const rosterPath = path.join(seedsDir, 'taichung-developers.json');
    fs.writeFileSync(
      rosterPath,
      JSON.stringify(
        {
          local_developers: ['豐邑機構'],
          multi_city_developers: [],
          sales_agencies: [],
        },
        null,
        2,
      ),
    );

    const paths = {
      seedsDir,
      pagesFile: path.join(tmpDir, 'data', 'pages.json'),
      pendingFile: path.join(tmpDir, 'data', 'pending.json'),
      rejectedAdsFile: path.join(tmpDir, 'data', 'rejected-ads.json'),
      discoveryStateFile: path.join(tmpDir, 'data', 'discovery-state.json'),
      cacheMediaDir: path.join(tmpDir, '.cache', 'media'),
      webAdsFile: path.join(tmpDir, 'web', 'data', 'ads.json'),
      webMetaFile: path.join(tmpDir, 'web', 'data', 'meta.json'),
      webMediaDir: path.join(tmpDir, 'web', 'media'),
    };
    const stateStore = new StateStore(paths);
    const mediaStore = new MediaStore({ r2: { enabled: false }, paths });

    stateStore.savePending({
      items: {
        radar_salon_noise: {
          ad_archive_id: 'radar_salon_noise',
          page_id: '555001',
          page_name: 'Lumi Studio',
          body: '七期預約享體驗價，私訊立即預約',
          discovery_track: 'track_c_radar',
          queued_at: '2026-12-20T09:00:00+08:00',
        },
        corp_approval: {
          ad_archive_id: 'corp_approval',
          page_id: '555002',
          page_name: '遠雄房地產',
          body: '台中北屯區十四期重劃區全新建案 04-2422-1234',
          discovery_track: 'track_b_developers',
          discovery_hint: { suggestedCategory: 'multi_city_developer' },
          queued_at: '2026-12-20T09:01:00+08:00',
        },
      },
    });

    const auditedIds = [];
    const stats = await processPendingQueue({
      stateStore,
      mediaStore,
      auditor: {
        auditAd: async (ad) => {
          auditedIds.push(ad.ad_archive_id);
          return {
            is_taichung_new_project: true,
            reject_reason: '',
            project_name: '遠雄測試案',
            developer: '新銳國際建設 / 豐邑建設',
            district: '北屯區',
            zone: '十四期重劃區',
            primary_appeal: '商圈機能',
            secondary_appeals: [],
            room_types: ['2房', '3房'],
            price_highlight: '',
            cta_type: '預約賞屋',
            ai_summary: '台中十四期新建案。',
            gemini_audited: true,
            gemini_model: 'gemini-3.5-flash-lite',
          };
        },
      },
      delayMs: 0,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    assert.deepEqual(auditedIds, ['corp_approval']);
    assert.equal(stats.prefilterCleaned, 1);
    assert.equal(stats.approved, 1);
    assert.equal(
      stateStore.loadRejectedAds().rejected.radar_salon_noise.reason,
      'non_real_estate_irrelevant',
    );

    const updatedRoster = JSON.parse(fs.readFileSync(rosterPath, 'utf8'));
    assert.ok(
      updatedRoster.multi_city_developers.includes('新銳國際建設'),
      'Expected isNationalCorporate to route learned developer into multi_city_developers',
    );
    assert.ok(!updatedRoster.local_developers.includes('新銳國際建設'));
    assert.ok(!updatedRoster.local_developers.includes('豐邑建設'));
    assert.ok(!updatedRoster.multi_city_developers.includes('豐邑建設'));

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

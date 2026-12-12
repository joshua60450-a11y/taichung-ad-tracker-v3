import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMultiCityDeveloperPage, prefilterAd } from '../src/filters/prefilter.js';
import { buildRoundRobinQueue, processPendingQueue } from '../src/pipeline/audit-queue.js';
import {
  purgeIrrelevantPendingItems,
  reclassifyKnownMultiCityPages,
  unblockFalseTollFreeRejections,
} from '../src/pipeline/run-pipeline.js';
import { StateStore } from '../src/pipeline/state-store.js';
import { MediaStore } from '../src/storage/media-store.js';
import { buildAdLibraryUrl } from '../src/crawler/meta-ad-library.js';

describe('Optimizations 1+2+3: Round-Robin Queue, Multi-City Classification & Early Noise Filter', () => {
  it('buildRoundRobinQueue prioritizes known taichung_project (Tier 0) > strong-housing new pages (Tier 1) > other unknown pages (Tier 2) > multi-city pages (Tier 3)', () => {
    const pagesMap = {
      '137384896417744': { page_id: '137384896417744', page_name: '遠雄房地產', category: 'multi_city_developer' },
      '145376481997044': { page_id: '145376481997044', page_name: '精銳 WORLD', category: 'taichung_project' },
    };

    const items = [
      // 遠雄房地產 queued earliest with 4 ads
      { ad_archive_id: 'fg_1', page_id: '137384896417744', page_name: '遠雄房地產', queued_at: '2026-12-10T09:00:01+08:00' },
      { ad_archive_id: 'fg_2', page_id: '137384896417744', page_name: '遠雄房地產', queued_at: '2026-12-10T09:00:02+08:00' },
      { ad_archive_id: 'fg_3', page_id: '137384896417744', page_name: '遠雄房地產', queued_at: '2026-12-10T09:00:03+08:00' },
      { ad_archive_id: 'fg_4', page_id: '137384896417744', page_name: '遠雄房地產', queued_at: '2026-12-10T09:00:04+08:00' },
      // Known Taichung project with 2 ads (Tier 0)
      { ad_archive_id: 'jr_1', page_id: '145376481997044', page_name: '精銳 WORLD', queued_at: '2026-12-10T09:05:01+08:00' },
      { ad_archive_id: 'jr_2', page_id: '145376481997044', page_name: '精銳 WORLD', queued_at: '2026-12-10T09:05:02+08:00' },
      // Ambiguous unknown page (Tier 2 — must NOT jump ahead of known or strong-housing pages!)
      { ad_archive_id: 'ambig_1', page_id: '999099', page_name: '某生活雜貨粉絲團', body: '日常好物分享', queued_at: '2026-12-10T09:10:00+08:00' },
      // Two brand-new strong-housing Taichung projects (Tier 1)
      { ad_archive_id: 'newA_1', page_id: '999001', page_name: '坤悅涵仰 - 太平區新建案', queued_at: '2026-12-10T10:00:01+08:00' },
      { ad_archive_id: 'newA_2', page_id: '999001', page_name: '坤悅涵仰 - 太平區新建案', queued_at: '2026-12-10T10:00:02+08:00' },
      { ad_archive_id: 'newB_1', page_id: '999002', page_name: '櫻花建設台中高鐵新案', queued_at: '2026-12-10T10:01:01+08:00' },
    ];

    const ordered = buildRoundRobinQueue(items, pagesMap).map((x) => x.ad_archive_id);

    // Round 1: jr_1 (Tier 0 known), newA_1 & newB_1 (Tier 1 strong housing), ambig_1 (Tier 2), fg_1 (Tier 3)
    assert.deepEqual(ordered.slice(0, 5), ['jr_1', 'newA_1', 'newB_1', 'ambig_1', 'fg_1']);
    // Round 2: jr_2, newA_2, fg_2
    assert.deepEqual(ordered.slice(5, 8), ['jr_2', 'newA_2', 'fg_2']);
    // Remaining fg_3, fg_4
    assert.deepEqual(ordered.slice(8), ['fg_3', 'fg_4']);
  });

  it('isMultiCityDeveloperPage distinguishes nationwide corporate pages from single Taichung project pages', () => {
    assert.equal(isMultiCityDeveloperPage('遠雄房地產'), true);
    assert.equal(isMultiCityDeveloperPage('興富發建設'), true);
    assert.equal(isMultiCityDeveloperPage('國泰建設'), true);
    assert.equal(isMultiCityDeveloperPage('信義代銷'), true);
    assert.equal(isMultiCityDeveloperPage('海悅國際'), true);

    // Single Taichung project pages MUST stay taichung_project
    assert.equal(isMultiCityDeveloperPage('遠雄洄山行'), false);
    assert.equal(isMultiCityDeveloperPage('大陸建設・豐蒔'), false);
    assert.equal(isMultiCityDeveloperPage('亞昕嶼森'), false);
    assert.equal(isMultiCityDeveloperPage('櫻花建設台中高鐵新案'), false);
    assert.equal(isMultiCityDeveloperPage('信義代銷－台中十四期新案'), false);
  });

  it('reclassifyKnownMultiCityPages upgrades 遠雄房地產 without touching rejected or manual_watchlist', () => {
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
        '343407312198429': { page_id: '343407312198429', page_name: '遠雄洄山行', category: 'taichung_project' },
        '555': { page_id: '555', page_name: '國泰建設', category: 'manual_watchlist' },
      },
    });

    const changed = reclassifyKnownMultiCityPages(store, { log: () => {} });
    assert.equal(changed, 1);
    const updated = store.loadPages();
    assert.equal(updated.pages['137384896417744'].category, 'multi_city_developer');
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

  it('classifies nationwide portals (樂居 / 房地王) as multi_city_developer and auto-unblocks 0800 false phone rejects', () => {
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

    store.saveRejectedAds({
      rejected: {
        false_0800: {
          ad_archive_id: 'false_0800',
          source: 'prefilter',
          reason: 'outside_taichung_phone',
          details: 'Non-Taichung landline detected (0800623888) without Taichung 04-2/04-3 phone',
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
    assert.equal(unblocked, 1);
    const remaining = Object.keys(store.loadRejectedAds().rejected);
    assert.deepEqual(remaining.sort(), ['true_changhua', 'true_taipei']);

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
});

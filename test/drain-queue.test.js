import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QuotaExhaustedError } from '../src/ai/errors.js';
import { prefilterAd } from '../src/filters/prefilter.js';
import {
  buildRoundRobinQueue,
  drainPendingQueueUntilEmpty,
  processPendingQueue,
} from '../src/pipeline/audit-queue.js';
import { StateStore } from '../src/pipeline/state-store.js';
import { MediaStore } from '../src/storage/media-store.js';

function makeTempEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-drain-queue-'));
  const paths = {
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
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const mediaStore = new MediaStore(
    { r2: { enabled: false }, paths },
    {
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => fakePng,
      }),
    },
  );
  const quietLogger = { log: () => {}, warn: () => {}, error: () => {} };
  return { tmpDir, paths, stateStore, mediaStore, quietLogger };
}

function makeApprovalResult(ad, overrides = {}) {
  return {
    is_taichung_new_project: true,
    reject_reason: '',
    project_name: ad.project_name || ad.page_name || '測試建案',
    developer: '測試建設',
    district: '北屯區',
    zone: '十四期重劃區',
    primary_appeal: '商圈機能',
    secondary_appeals: ['公園綠地'],
    room_types: ['2房', '3房'],
    price_highlight: '',
    cta_type: '預約賞屋',
    ai_summary: '台中市北屯區新建案廣告。',
    gemini_audited: true,
    gemini_model: 'gemini-3.5-flash-lite',
    ...overrides,
  };
}

function makeRejectResult(reason = 'non_real_estate', summary = '非台中新建案廣告') {
  return {
    is_taichung_new_project: false,
    reject_reason: reason,
    project_name: '',
    developer: '',
    district: '全區/未指定',
    zone: '',
    primary_appeal: '早鳥/賞屋優惠',
    secondary_appeals: [],
    room_types: [],
    price_highlight: '',
    cta_type: '其他',
    ai_summary: summary,
    gemini_audited: true,
    gemini_model: 'gemini-3.5-flash-lite',
  };
}

describe('Zero-dep AI errors & queue drain suite', () => {
  it('QuotaExhaustedError in src/ai/errors.js sets name, code=429, cause, and is re-exported by gemini-auditor.js', () => {
    const cause = new Error('upstream 429');
    const err = new QuotaExhaustedError('quota hit', cause);
    assert.ok(err instanceof Error);
    assert.equal(err.name, 'QuotaExhaustedError');
    assert.equal(err.code, 429);
    assert.equal(err.cause, cause);
    assert.equal(err.message, 'quota hit');

    const auditorSource = fs.readFileSync(
      path.resolve('src/ai/gemini-auditor.js'),
      'utf8',
    );
    assert.match(auditorSource, /import\s+\{\s*QuotaExhaustedError\s*\}\s+from\s+['"]\.\/errors\.js['"]/);
    assert.match(auditorSource, /export\s+\{\s*QuotaExhaustedError\s*\}/);
  });

  it('buildRoundRobinQueue surfaces ALL newly discovered Tier 1 pages in Round 0 (beyond 30 pages) before Tier 0 backlogs', () => {
    const pagesMap = {
      '100': { page_id: '100', page_name: '已知台中大案', category: 'taichung_project' },
      '900': { page_id: '900', page_name: '遠雄房地產', category: 'multi_city_developer' },
      '950': { page_id: '950', page_name: '已結案粉專', category: 'taichung_project' },
    };

    const items = [];
    // Tier 0 mega-page with 10 ads
    for (let i = 1; i <= 10; i += 1) {
      items.push({
        ad_archive_id: `t0_${i}`,
        page_id: '100',
        page_name: '已知台中大案',
        queued_at: `2026-12-10T08:00:${String(i).padStart(2, '0')}+08:00`,
      });
    }

    // 40 newly discovered Tier 1 strong-housing pages, each with 2 ads
    for (let p = 1; p <= 40; p += 1) {
      const pid = String(2000 + p);
      for (let r = 1; r <= 2; r += 1) {
        items.push({
          ad_archive_id: `t1_p${p}_r${r}`,
          page_id: pid,
          page_name: `新發掘建設第${p}案`,
          body: '台中市北屯區新建案 2-3房 接待會館預約賞屋',
          queued_at: `2026-12-10T09:${String(p).padStart(2, '0')}:${String(r).padStart(2, '0')}+08:00`,
        });
      }
    }

    // Tier 2, Tier 3, Tier 4 items
    items.push({
      ad_archive_id: 't2_1',
      page_id: '3001',
      page_name: '一般未知粉專',
      body: '台中好生活',
      queued_at: '2026-12-10T10:00:00+08:00',
    });
    items.push({
      ad_archive_id: 't3_1',
      page_id: '900',
      page_name: '遠雄房地產',
      body: '建築美學品牌日',
      queued_at: '2026-12-10T10:01:00+08:00',
    });
    items.push({
      ad_archive_id: 't4_1',
      page_id: '950',
      page_name: '已結案粉專',
      status: 'ended',
      queued_at: '2026-12-10T07:00:00+08:00',
    });

    const ordered = buildRoundRobinQueue(items, pagesMap).map((x) => x.ad_archive_id);

    // Index 0 must be Tier 0 Round 0
    assert.equal(ordered[0], 't0_1');

    // Indices 1..40 must be ALL 40 Tier 1 pages' Round 0 (including pages 31..40!), BEFORE Tier 0 Round 1 (t0_2)
    const round0Tier1 = ordered.slice(1, 41);
    for (let p = 1; p <= 40; p += 1) {
      assert.equal(round0Tier1[p - 1], `t1_p${p}_r1`);
    }

    // Indices 41..49 must be Tier 0 remaining backlog rounds (t0_2 .. t0_10)
    assert.deepEqual(
      ordered.slice(41, 50),
      ['t0_2', 't0_3', 't0_4', 't0_5', 't0_6', 't0_7', 't0_8', 't0_9', 't0_10'],
    );

    // Indices 50..89 must be Tier 1 Round 1 (t1_p1_r2 .. t1_p40_r2)
    assert.equal(ordered[50], 't1_p1_r2');
    assert.equal(ordered[89], 't1_p40_r2');

    // Tail must be Tier 2 -> Tier 3 -> Tier 4
    assert.deepEqual(ordered.slice(90), ['t2_1', 't3_1', 't4_1']);
  });

  it('processPendingQueue short-circuits unknown spam pages after >=3 consecutive non_real_estate/resale_broker rejections without burning extra Gemini calls', async () => {
    const { tmpDir, stateStore, mediaStore, quietLogger } = makeTempEnv();

    stateStore.savePages({
      pages: {
        '777001': {
          page_id: '777001',
          page_name: '已知建案粉專',
          category: 'taichung_project',
        },
        '777002': {
          page_id: '777002',
          page_name: '遠雄房地產',
          category: 'multi_city_developer',
        },
      },
    });

    const pendingItems = {};
    // Unknown page A: 5 ads -> all non_real_estate -> should call Gemini 3x, skip 2x
    for (let i = 1; i <= 5; i += 1) {
      pendingItems[`spamA_${i}`] = {
        ad_archive_id: `spamA_${i}`,
        page_id: '888001',
        page_name: '某生活選物團',
        body: '台中新案級質感收納必備，2房小家庭也能輕鬆空間利用',
        queued_at: `2026-12-10T09:00:0${i}+08:00`,
      };
    }
    // Unknown page B: 5 ads -> all resale_broker -> should call Gemini 3x, skip 2x
    for (let i = 1; i <= 5; i += 1) {
      pendingItems[`brokerB_${i}`] = {
        ad_archive_id: `brokerB_${i}`,
        page_id: '888002',
        page_name: '台中好宅推薦小幫手',
        body: '北屯區精選三房雙車位 預約看屋 04-2244-8888',
        queued_at: `2026-12-10T09:01:0${i}+08:00`,
      };
    }
    // Unknown page C: non-consecutive (2x non_real_estate, 1x outside_taichung, 2x non_real_estate) -> must NOT short-circuit
    for (let i = 1; i <= 5; i += 1) {
      pendingItems[`mixedC_${i}`] = {
        ad_archive_id: `mixedC_${i}`,
        page_id: '888003',
        page_name: '地方綜合資訊站',
        body: '台中重劃區生活圈精選推薦',
        queued_at: `2026-12-10T09:02:0${i}+08:00`,
      };
    }
    // Protected taichung_project page: 4x non_real_estate -> must NEVER short-circuit
    for (let i = 1; i <= 4; i += 1) {
      pendingItems[`prot_${i}`] = {
        ad_archive_id: `prot_${i}`,
        page_id: '777001',
        page_name: '已知建案粉專',
        body: '社區週年活動',
        queued_at: `2026-12-10T08:00:0${i}+08:00`,
      };
    }
    stateStore.savePending({ items: pendingItems });

    const geminiCallsByPage = new Map();
    const auditor = {
      auditAd: async (ad) => {
        const pid = String(ad.page_id);
        geminiCallsByPage.set(pid, (geminiCallsByPage.get(pid) || 0) + 1);
        if (pid === '888001') return makeRejectResult('non_real_estate');
        if (pid === '888002') return makeRejectResult('resale_broker');
        if (pid === '888003') {
          if (ad.ad_archive_id === 'mixedC_3') return makeRejectResult('outside_taichung');
          return makeRejectResult('non_real_estate');
        }
        return makeRejectResult('non_real_estate');
      },
    };

    const stats = await processPendingQueue({
      stateStore,
      mediaStore,
      auditor,
      maxPerRun: 50,
      delayMs: 0,
      logger: quietLogger,
    });

    assert.equal(geminiCallsByPage.get('888001'), 3);
    assert.equal(geminiCallsByPage.get('888002'), 3);
    assert.equal(geminiCallsByPage.get('888003'), 5);
    assert.equal(geminiCallsByPage.get('777001'), 4);

    assert.equal(stats.attempted, 15);
    assert.equal(stats.rejected, 15);
    assert.equal(stats.spamPageSkipped, 4);
    assert.equal(Object.keys(stateStore.loadPending().items).length, 0);

    const rejectedMap = stateStore.loadRejectedAds().rejected;
    assert.equal(Object.keys(rejectedMap).length, 19);
    assert.equal(rejectedMap.spamA_1.source, 'gemini:gemini-3.5-flash-lite');
    assert.equal(rejectedMap.spamA_4.source, 'gemini_page_shortcircuit');
    assert.equal(rejectedMap.spamA_4.reason, 'non_real_estate');
    assert.equal(rejectedMap.spamA_5.source, 'gemini_page_shortcircuit');
    assert.equal(rejectedMap.brokerB_4.source, 'gemini_page_shortcircuit');
    assert.equal(rejectedMap.brokerB_4.reason, 'resale_broker');
    assert.equal(rejectedMap.brokerB_5.source, 'gemini_page_shortcircuit');
    assert.equal(rejectedMap.mixedC_5.source, 'gemini:gemini-3.5-flash-lite');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('drainPendingQueueUntilEmpty drains multi-loop batches to 0 including prefilter cleanup and cross-batch spam short-circuiting', async () => {
    const { tmpDir, stateStore, mediaStore, quietLogger } = makeTempEnv();

    const items = {
      // Prefilter spam (0 Gemini calls)
      noise_1: {
        ad_archive_id: 'noise_1',
        page_id: '900001',
        page_name: '富邦證券 富貴財神幫',
        body: '台股開戶優惠',
        queued_at: '2026-12-10T09:00:01+08:00',
      },
      // 2 genuine Taichung ads
      good_1: {
        ad_archive_id: 'good_1',
        page_id: '900002',
        page_name: '新案測試一號',
        body: '台中市北屯區十四期重劃區 2-3房 04-2422-1111',
        queued_at: '2026-12-10T09:01:01+08:00',
      },
      good_2: {
        ad_archive_id: 'good_2',
        page_id: '900003',
        page_name: '新案測試二號',
        body: '台中市西屯區七期重劃區 3-4房 04-2255-2222',
        queued_at: '2026-12-10T09:02:01+08:00',
      },
    };
    // 5 ads on an unknown spam page (with batchSize=2, short-circuit triggers across loops!)
    for (let i = 1; i <= 5; i += 1) {
      items[`spam_${i}`] = {
        ad_archive_id: `spam_${i}`,
        page_id: '900099',
        page_name: '台中質感生活選',
        body: '台中建案級別必備居家好物 2房適用',
        queued_at: `2026-12-10T09:03:0${i}+08:00`,
      };
    }
    stateStore.savePending({ items });

    let auditCalls = 0;
    const auditor = {
      auditAd: async (ad) => {
        auditCalls += 1;
        if (String(ad.page_id) === '900099') {
          return makeRejectResult('non_real_estate');
        }
        return makeApprovalResult(ad);
      },
    };

    const result = await drainPendingQueueUntilEmpty({
      stateStore,
      mediaStore,
      auditor,
      batchSize: 2,
      delayMs: 0,
      maxLoops: 10,
      logger: quietLogger,
      sleepFn: async () => {},
    });

    assert.equal(result.remaining, 0);
    assert.equal(result.quotaHit, false);
    assert.equal(result.prefilterCleaned, 1);
    assert.equal(result.approved, 2);
    assert.equal(result.rejected, 3);
    assert.equal(result.spamPageSkipped, 2);
    assert.equal(result.attempted, 5);
    assert.equal(auditCalls, 5);
    assert.equal(result.loops, 3);
    assert.equal(Object.keys(stateStore.loadPending().items).length, 0);
    assert.equal(stateStore.loadPublishedAds().length, 2);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('drainPendingQueueUntilEmpty handles empty queue and onlyPageIds isolation cleanly', async () => {
    const { tmpDir, stateStore, mediaStore, quietLogger } = makeTempEnv();

    const emptyRes = await drainPendingQueueUntilEmpty({
      stateStore,
      mediaStore,
      auditor: { auditAd: async () => { throw new Error('Should not run on empty queue'); } },
      delayMs: 0,
      logger: quietLogger,
      sleepFn: async () => {},
    });
    assert.deepEqual(emptyRes, {
      loops: 0,
      attempted: 0,
      approved: 0,
      rejected: 0,
      prefilterCleaned: 0,
      spamPageSkipped: 0,
      deferredQuota: 0,
      errors: 0,
      quotaHit: false,
      remaining: 0,
    });

    stateStore.savePending({
      items: {
        target_1: {
          ad_archive_id: 'target_1',
          page_id: '930001',
          page_name: '目標建案一',
          body: '台中市北屯區預售屋 04-2244-1111',
          queued_at: '2026-12-10T10:00:01+08:00',
        },
        target_2: {
          ad_archive_id: 'target_2',
          page_id: '930001',
          page_name: '目標建案一',
          body: '台中市北屯區預售屋 3房 04-2244-1111',
          queued_at: '2026-12-10T10:00:02+08:00',
        },
        other_1: {
          ad_archive_id: 'other_1',
          page_id: '930002',
          page_name: '其他建案二',
          body: '台中市西屯區預售屋 04-2255-2222',
          queued_at: '2026-12-10T10:00:03+08:00',
        },
      },
    });

    const partialRes = await drainPendingQueueUntilEmpty({
      stateStore,
      mediaStore,
      auditor: { auditAd: async (ad) => makeApprovalResult(ad) },
      batchSize: 1,
      delayMs: 0,
      onlyPageIds: ['930001'],
      logger: quietLogger,
      sleepFn: async () => {},
    });

    assert.equal(partialRes.loops, 2);
    assert.equal(partialRes.approved, 2);
    assert.equal(partialRes.remaining, 0);
    assert.deepEqual(Object.keys(stateStore.loadPending().items), ['other_1']);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('drainPendingQueueUntilEmpty retries after sleeping quotaCooldownMs on 429 and finishes draining to 0', async () => {
    const { tmpDir, stateStore, mediaStore, quietLogger } = makeTempEnv();

    stateStore.savePending({
      items: {
        q_1: {
          ad_archive_id: 'q_1',
          page_id: '910001',
          page_name: '台中北屯新案A',
          body: '北屯區機捷特區 2-3房 04-2437-1111',
          source_image_urls: ['https://cdn.example.com/1.png'],
          queued_at: '2026-12-10T10:00:01+08:00',
        },
        q_2: {
          ad_archive_id: 'q_2',
          page_id: '910002',
          page_name: '台中西屯新案B',
          body: '西屯區水湳經貿園區 3房 04-2452-2222',
          source_image_urls: ['https://cdn.example.com/2.png'],
          queued_at: '2026-12-10T10:00:02+08:00',
        },
        q_3: {
          ad_archive_id: 'q_3',
          page_id: '910003',
          page_name: '台中南屯新案C',
          body: '南屯區十三期重劃區 3房 04-2380-3333',
          source_image_urls: ['https://cdn.example.com/3.png'],
          queued_at: '2026-12-10T10:00:03+08:00',
        },
      },
    });

    let calls = 0;
    const auditor = {
      auditAd: async (ad) => {
        calls += 1;
        if (calls === 2) {
          throw new QuotaExhaustedError('429 RESOURCE_EXHAUSTED');
        }
        return makeApprovalResult(ad);
      },
    };

    const slept = [];
    const result = await drainPendingQueueUntilEmpty({
      stateStore,
      mediaStore,
      auditor,
      batchSize: 10,
      delayMs: 0,
      maxLoops: 10,
      quotaCooldownMs: 65_000,
      maxQuotaRetries: 3,
      logger: quietLogger,
      sleepFn: async (ms) => {
        slept.push(ms);
      },
    });

    assert.deepEqual(slept, [65_000]);
    assert.equal(result.loops, 2);
    assert.equal(result.attempted, 4);
    assert.equal(result.approved, 3);
    assert.equal(result.deferredQuota, 1);
    assert.equal(result.quotaHit, false);
    assert.equal(result.remaining, 0);
    assert.equal(stateStore.loadPublishedAds().length, 3);
    assert.equal(Object.keys(stateStore.loadPending().items).length, 0);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('drainPendingQueueUntilEmpty stops cleanly with quotaHit=true when maxQuotaRetries is exhausted', async () => {
    const { tmpDir, stateStore, mediaStore, quietLogger } = makeTempEnv();

    stateStore.savePending({
      items: {
        stuck_1: {
          ad_archive_id: 'stuck_1',
          page_id: '920001',
          page_name: '台中新案D',
          body: '台中北屯區預售屋 04-2244-9999',
          source_image_urls: ['https://cdn.example.com/stuck1.png'],
          queued_at: '2026-12-10T10:00:01+08:00',
        },
        stuck_2: {
          ad_archive_id: 'stuck_2',
          page_id: '920002',
          page_name: '台中新案E',
          body: '台中南屯區預售屋 04-2380-8888',
          source_image_urls: ['https://cdn.example.com/stuck2.png'],
          queued_at: '2026-12-10T10:00:02+08:00',
        },
      },
    });

    const auditor = {
      auditAd: async () => {
        throw new QuotaExhaustedError('429 daily quota exhausted');
      },
    };

    const slept = [];
    const result = await drainPendingQueueUntilEmpty({
      stateStore,
      mediaStore,
      auditor,
      batchSize: 10,
      delayMs: 0,
      maxLoops: 20,
      quotaCooldownMs: 65_000,
      maxQuotaRetries: 2,
      logger: quietLogger,
      sleepFn: async (ms) => {
        slept.push(ms);
      },
    });

    // 1 initial attempt + 2 cooldown retries = 3 loops and 2 sleeps
    assert.deepEqual(slept, [65_000, 65_000]);
    assert.equal(result.loops, 3);
    assert.equal(result.attempted, 3);
    assert.equal(result.approved, 0);
    assert.equal(result.deferredQuota, 3);
    assert.equal(result.quotaHit, true);
    assert.equal(result.remaining, 2);

    const remainingPending = stateStore.loadPending().items;
    assert.equal(Object.keys(remainingPending).length, 2);
    assert.ok(fs.existsSync(remainingPending.stuck_1.cached_media.images[0]));

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Wave 1 prefilter rules reject non-housing spam/brokers/九如鄉/虎尾寮 without false-killing 莊園/全裝修/body copy', () => {
    const rejectCases = [
      { page_name: '本設計Ben design', body: '新成屋裝潢 台中北屯 04-2244-0000' },
      { page_name: '易構設計 EGO Design', body: '勝美敦美實例分享 台中' },
      { page_name: '日造國際設計', body: '室內格局規劃 台中' },
      { page_name: '直得設計裝修有限公司', body: '舊屋翻新 透天厝' },
      { page_name: '望高莊園', body: '台中夜景燒烤跨年餐廳' },
      { page_name: 'BeamLink Club 房產俱樂部', body: '2026買房貸款攻略' },
      { page_name: 'Nagaileben 日商永井', body: '醫護服新品上市' },
      { page_name: '梨寶Leeboa', body: '極地鞋開團優惠' },
      { page_name: '系排培力 - 穩穩，接噴少年', body: '排球課程總覽' },
      { page_name: '薇薇weiisly', body: '感恩顯化日記本' },
      { page_name: '永義房屋-穩勝加盟店', body: '西屯區二房開價898萬' },
      { page_name: 'Sinyi Global 信義全球資產', body: '工業廠房投資' },
      { page_name: '大台中地產網', body: '歡迎委託買屋賣屋' },
      { page_name: '高雄找好房-住得適', body: '美術館三年屋開價39.5萬' },
      { page_name: '京睿建設有限公司', body: '基地位址：九如鄉三多路170號，2房平面車位' },
      { page_name: '謙謙開發建築', body: '＃東區 ＃電梯雙車 ＃透天美墅 帶回虎尾寮，裕文國小旁' },
    ];

    for (const ad of rejectCases) {
      const res = prefilterAd(ad);
      assert.equal(res.pass, false, `Expected prefilterAd to reject "${ad.page_name}"`);
    }

    const allowCases = [
      { page_name: '德光捷境莊園 台灣大道電梯別墅', body: '台中市沙鹿區台灣大道全新電梯別墅 04-2662-1234' },
      { page_name: '國聚之新 全裝修尊寵配', body: '台中北屯十四期重劃區全新建案 04-2422-1234' },
      { page_name: '台中森嶼新案', link_title: '買房送室內設計與木工裝潢', body: '北屯區十四期重劃區買新屋找好房必看，附全裝修與精美設計 04-2422-9999' },
    ];

    for (const ad of allowCases) {
      const res = prefilterAd(ad);
      assert.equal(res.pass, true, `Expected prefilterAd to allow "${ad.page_name}", got ${res.reason}: ${res.details}`);
    }
  });

  it('processPendingQueue wakes up a tracked page stuck at last_active_ad_count=0 when an active ad is approved', async () => {
    const { tmpDir, stateStore, mediaStore, quietLogger } = makeTempEnv();

    stateStore.savePages({
      pages: {
        '375790539845148': {
          page_id: '375790539845148',
          page_name: '長虹天韻 全新落成',
          category: 'taichung_project',
          district: '梧棲區',
          zone: '台中港市鎮中心',
          last_crawled_at: '2026-12-28T11:13:35+08:00',
          last_reached_end: true,
          last_active_ad_count: 0,
        },
      },
    });
    stateStore.savePending({
      items: {
        ch_active_1: {
          ad_archive_id: 'ch_active_1',
          page_id: '375790539845148',
          page_name: '長虹天韻 全新落成',
          status: 'active',
          body: '台中梧棲區全新成屋 04-2645-9888',
          discovery_track: 'track_c_radar',
          queued_at: '2026-12-28T17:50:00+08:00',
        },
      },
    });

    const stats = await processPendingQueue({
      stateStore,
      mediaStore,
      auditor: { auditAd: async (ad) => makeApprovalResult(ad, { project_name: '長虹天韻', district: '梧棲區' }) },
      maxPerRun: 5,
      delayMs: 0,
      logger: quietLogger,
    });

    assert.equal(stats.approved, 1);
    const updatedPage = stateStore.loadPages().pages['375790539845148'];
    assert.equal(updatedPage.last_active_ad_count, 1);
    assert.equal(updatedPage.last_reached_end, false);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});


import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GeminiAuditor,
  QuotaExhaustedError,
  SYSTEM_INSTRUCTION,
  buildMultimodalInput,
  normalizeAuditResult,
  sanitizeProjectName,
} from '../src/ai/gemini-auditor.js';
import { processPendingQueue } from '../src/pipeline/audit-queue.js';
import { StateStore } from '../src/pipeline/state-store.js';
import { MediaStore } from '../src/storage/media-store.js';

describe('Layer 3 Gemini Multimodal Auditor & Pending Queue', () => {
  it('sanitizes full corporate legal titles out of project_name and caps secondary_appeals to 0–3 unique items', () => {
    assert.equal(sanitizeProjectName('惠宇建設股份有限公司'), '惠宇建設');
    const normalized = normalizeAuditResult(
      {
        is_taichung_new_project: true,
        reject_reason: '',
        project_name: '雙橡園4117',
        developer: '雙橡園開發',
        district: '西屯區',
        zone: '單元二',
        primary_appeal: '格局建材',
        secondary_appeals: ['格局建材', '公園綠地', '商圈機能', '低付款', '品牌建商'],
        room_types: ['3房', '3房', '4房'],
        price_highlight: '單價8字頭',
        cta_type: '預約賞屋',
        ai_summary: '主打單元二大基地與格局建材。',
      },
      { page_name: '雙橡園開發' },
    );

    assert.equal(normalized.primary_appeal, '格局建材');
    assert.deepEqual(normalized.secondary_appeals, ['公園綠地', '商圈機能', '低付款']);
    assert.deepEqual(normalized.room_types, ['3房', '4房']);
  });

  it('automatically falls back from gemini-3.5-flash-lite to gemini-3.1-flash-lite via Interactions API', async () => {
    const calledModels = [];
    let capturedRequest = null;

    const mockClient = {
      interactions: {
        create: async (req) => {
          calledModels.push(req.model);
          capturedRequest = req;
          if (req.model === 'gemini-3.5-flash-lite') {
            const err = new Error('429 RESOURCE_EXHAUSTED');
            err.status = 429;
            throw err;
          }
          return {
            output_text: JSON.stringify({
              is_taichung_new_project: true,
              reject_reason: '',
              project_name: '惠宇MY PARK',
              developer: '惠宇建設',
              district: '南屯區',
              zone: '十三期重劃區',
              primary_appeal: '商圈機能',
              secondary_appeals: ['公園綠地'],
              room_types: ['3房'],
              price_highlight: '',
              cta_type: '預約賞屋',
              ai_summary: '南屯十三期公園首排新建案。',
            }),
          };
        },
      },
    };

    const auditor = new GeminiAuditor({
      client: mockClient,
      primaryModel: 'gemini-3.5-flash-lite',
      fallbackModel: 'gemini-3.1-flash-lite',
    });

    const result = await auditor.auditAd({
      ad_archive_id: 'ad_fb_1',
      page_id: '10001',
      page_name: '惠宇建設',
      body: '南屯十三期新案公開',
    });

    assert.deepEqual(calledModels, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
    assert.equal(capturedRequest.response_format.type, 'text');
    assert.equal(capturedRequest.response_format.mime_type, 'application/json');
    assert.equal(result.gemini_model, 'gemini-3.1-flash-lite');
    assert.equal(result.gemini_audited, true);
    assert.equal(result.district, '南屯區');
  });

  it('caches media to .cache/media/ and safely preserves item in data/pending.json when 429 hits all models, and permanently records rejected ads', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pending-'));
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

    // Seed two pending ads: #1 gets rejected by Gemini (cross-county), #2 hits 429 quota
    stateStore.savePending({
      items: {
        ad_reject_me: {
          ad_archive_id: 'ad_reject_me',
          page_id: '555',
          page_name: '某全國建商',
          body: '新案公開',
          source_image_urls: ['https://cdn.example.com/1.png'],
          queued_at: '2026-12-09T10:00:00+08:00',
        },
        ad_quota_hit: {
          ad_archive_id: 'ad_quota_hit',
          page_id: '777',
          page_name: '台中十四期新案',
          body: '十四期公園宅',
          source_image_urls: ['https://cdn.example.com/2.png'],
          queued_at: '2026-12-09T10:05:00+08:00',
        },
      },
    });

    const mockAuditor = {
      auditAd: async (ad) => {
        if (ad.ad_archive_id === 'ad_reject_me') {
          return {
            is_taichung_new_project: false,
            reject_reason: 'outside_taichung',
            ai_summary: '圖片顯示基地位於彰化市。',
            gemini_audited: true,
            gemini_model: 'gemini-3.5-flash-lite',
          };
        }
        throw new QuotaExhaustedError('429 daily quota exhausted');
      },
    };

    const stats = await processPendingQueue({
      stateStore,
      mediaStore,
      auditor: mockAuditor,
      delayMs: 0,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    assert.equal(stats.rejected, 1);
    assert.equal(stats.deferredQuota, 1);
    assert.equal(stats.quotaHit, true);

    // Rejected ad must be permanently stored in rejected-ads.json and removed from pending.json
    const rejected = stateStore.loadRejectedAds();
    assert.ok(rejected.rejected.ad_reject_me);
    assert.equal(rejected.rejected.ad_reject_me.reason, 'outside_taichung');

    // 429 ad must remain in pending.json with its cached media preserved in .cache/media/
    const pending = stateStore.loadPending();
    assert.equal(pending.items.ad_reject_me, undefined);
    assert.ok(pending.items.ad_quota_hit);
    assert.equal(pending.items.ad_quota_hit.retry_count, 1);
    const cachedImgPath = pending.items.ad_quota_hit.cached_media.images[0];
    assert.ok(fs.existsSync(cachedImgPath), 'Cached image must persist in .cache/media/ after 429');

    // web/data/ads.json must remain strictly empty (zero unaudited ads)
    assert.deepEqual(stateStore.loadPublishedAds(), []);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('includes Track A MOI registry context in buildMultimodalInput for matching 0-text teasers (e.g. 大城吾界)', () => {
    const matchedInput = buildMultimodalInput({
      page_name: '大城吾界',
      link_title: '大城吾界',
      body: '',
      discovery_track: 'track_a_moi',
      discovery_hint: {
        project_name: '大城吾界',
        district: '北屯區',
        zone: '機捷特區',
        developer: '大城營建',
      },
    });
    assert.ok(matchedInput[0].text.includes('內政部臺中市預售屋備查清冊比對提示'));
    assert.ok(matchedInput[0].text.includes('大城吾界'));

    const unmatchedInput = buildMultimodalInput({
      page_name: '完全不相關的粉專',
      body: '',
      discovery_track: 'track_a_moi',
      discovery_hint: { project_name: '大城吾界', district: '北屯區' },
    });
    assert.ok(!unmatchedInput[0].text.includes('內政部臺中市預售屋備查清冊比對提示'));
  });

  it('omits single-district hints for multi_city_developer and multi_project pages and disambiguates reception halls in SYSTEM_INSTRUCTION', () => {
    const multiCityInput = buildMultimodalInput(
      { page_id: '162575637149600', page_name: '海悅廣告 Hiyes.tw', body: '德億御邸' },
      null,
      { category: 'multi_city_developer', project_name: '舊案', district: '北屯區' },
    );
    assert.ok(!multiCityInput[0].text.includes('已知建案提示'));
    assert.ok(!multiCityInput[0].text.includes('已知行政區提示'));
    assert.ok(multiCityInput[0].text.includes('跨區或多案粉專'));

    const multiProjectInput = buildMultimodalInput(
      { page_id: '2191547097738803', page_name: '寶輝建設', body: '寶輝VILLAGE' },
      null,
      { category: 'taichung_project', multi_project: true, project_name: '寶輝PARK', district: '北屯區' },
    );
    assert.ok(!multiProjectInput[0].text.includes('已知建案提示'));
    assert.ok(!multiProjectInput[0].text.includes('已知行政區提示'));
    assert.ok(multiProjectInput[0].text.includes('跨區或多案粉專'));

    const singleProjectInput = buildMultimodalInput(
      { page_id: '996665746870924', page_name: '惠田好日子', body: '歡迎賞屋' },
      null,
      { category: 'taichung_project', project_name: '惠田好日子', district: '北屯區' },
    );
    assert.ok(singleProjectInput[0].text.includes('已知建案提示: 惠田好日子'));
    assert.ok(singleProjectInput[0].text.includes('已知行政區提示: 北屯區'));

    assert.ok(SYSTEM_INSTRUCTION.includes('接待會館'));
    assert.ok(SYSTEM_INSTRUCTION.includes('海悅廣告'));
    assert.ok(SYSTEM_INSTRUCTION.includes('實體建築基地所在行政區'));
  });
});

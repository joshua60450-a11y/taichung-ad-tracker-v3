import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APPEAL_CATEGORIES,
  mapLegacyAppeal,
  migrateAdAppeals,
} from '../src/config/constants.js';
import { migrateAdsAppealsFile } from '../src/cli/migrate-appeals.js';
import { StateStore } from '../src/pipeline/state-store.js';
import { PREVIEW_ADS } from '../web/preview-data.js';

describe('11 Standardized Appeal Categories, Legacy Mapping & Zero-Dropdown UI', () => {
  it('defines the exact 11 standardized appeals in canonical default order', () => {
    assert.deepEqual(APPEAL_CATEGORIES, [
      '商圈機能',
      '公園綠地',
      '格局建材',
      '品牌建商',
      '捷運',
      '總價優勢',
      '限量急迫感',
      '高鐵/快道',
      '低付款',
      '明星學區',
      '早鳥/賞屋優惠',
    ]);
  });

  it('maps every legacy appeal accurately including context-sensitive rules', () => {
    // 地段交通 -> 捷運 vs 高鐵/快道
    assert.equal(mapLegacyAppeal('地段交通', '步行5分鐘到捷運綠線文心崇德站'), '捷運');
    assert.equal(mapLegacyAppeal('地段交通', '烏日高鐵娛樂城首排，3分鐘上台74快速道路'), '高鐵/快道');
    assert.equal(mapLegacyAppeal('地段交通', '緊鄰74號快速道路交流道'), '高鐵/快道');

    // 重劃區遠景 / 投資收租 -> 商圈機能
    assert.equal(mapLegacyAppeal('重劃區遠景'), '商圈機能');
    assert.equal(mapLegacyAppeal('投資收租'), '商圈機能');

    // 低總價首購 -> 總價優勢; 付款優惠 -> 低付款
    assert.equal(mapLegacyAppeal('低總價首購'), '總價優勢');
    assert.equal(mapLegacyAppeal('付款優惠'), '低付款');

    // 空間格局 / 建築美學 / 公設質感 -> 格局建材
    assert.equal(mapLegacyAppeal('空間格局'), '格局建材');
    assert.equal(mapLegacyAppeal('建築美學'), '格局建材');
    assert.equal(mapLegacyAppeal('公設質感'), '格局建材');

    // 景觀綠意 -> 公園綠地
    assert.equal(mapLegacyAppeal('景觀綠意'), '公園綠地');

    // 學區機能 -> 明星學區 (with school keyword) vs 商圈機能 (without school keyword)
    assert.equal(mapLegacyAppeal('學區機能', '九年一貫雙語國小國中明星學區'), '明星學區');
    assert.equal(mapLegacyAppeal('學區機能', '下樓全聯超商與崇德路成熟生活機能'), '商圈機能');

    // 限時優惠/促銷 -> 限量急迫感; 前導預告 -> 早鳥/賞屋優惠; 品牌建商 -> 品牌建商
    assert.equal(mapLegacyAppeal('限時優惠/促銷'), '限量急迫感');
    assert.equal(mapLegacyAppeal('前導預告'), '早鳥/賞屋優惠');
    assert.equal(mapLegacyAppeal('品牌建商'), '品牌建商');
  });

  it('migrateAdAppeals deduplicates overlapping legacy appeals and caps secondary_appeals at 3', () => {
    const { ad, changed } = migrateAdAppeals({
      ad_archive_id: 'legacy_1',
      body: '北屯十四期，雙面採光格局與飯店公設，近台74快速道路與漢神洲際商圈。',
      primary_appeal: '建築美學',
      secondary_appeals: ['空間格局', '公設質感', '地段交通', '重劃區遠景', '付款優惠', '景觀綠意'],
    });

    assert.equal(changed, true);
    assert.equal(ad.primary_appeal, '格局建材');
    // 空間格局 & 公設質感 collapse into 格局建材 (dropped since same as primary), next 3 unique kept
    assert.deepEqual(ad.secondary_appeals, ['高鐵/快道', '商圈機能', '低付款']);
  });

  it('migrateAdsAppealsFile migrates web/data/ads.json cleanly without re-running Gemini', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-migrate-appeals-'));
    const paths = {
      pagesFile: path.join(tmpDir, 'pages.json'),
      pendingFile: path.join(tmpDir, 'pending.json'),
      rejectedAdsFile: path.join(tmpDir, 'rejected-ads.json'),
      discoveryStateFile: path.join(tmpDir, 'discovery-state.json'),
      webAdsFile: path.join(tmpDir, 'ads.json'),
      webMetaFile: path.join(tmpDir, 'meta.json'),
    };
    const store = new StateStore(paths);
    store.savePublishedAds([
      {
        ad_archive_id: 'a1',
        gemini_audited: true,
        is_taichung_new_project: true,
        body: '烏日高鐵首排，低首付68萬起',
        primary_appeal: '地段交通',
        secondary_appeals: ['付款優惠', '低總價首購'],
      },
      {
        ad_archive_id: 'a2',
        gemini_audited: true,
        is_taichung_new_project: true,
        body: '南屯十三期公園首排前導預告',
        primary_appeal: '前導預告',
        secondary_appeals: ['景觀綠意'],
      },
    ]);

    // Dry-run does not modify disk
    const dry = migrateAdsAppealsFile({ paths }, { dryRun: true });
    assert.equal(dry.changedCount, 2);
    assert.equal(store.loadPublishedAds()[0].primary_appeal, '地段交通');

    // Real migration updates ads.json atomically
    const real = migrateAdsAppealsFile({ paths }, { dryRun: false });
    assert.equal(real.changedCount, 2);
    const updated = store.loadPublishedAds();
    assert.equal(updated[0].primary_appeal, '高鐵/快道');
    assert.deepEqual(updated[0].secondary_appeals, ['低付款', '總價優勢']);
    assert.equal(updated[1].primary_appeal, '早鳥/賞屋優惠');
    assert.deepEqual(updated[1].secondary_appeals, ['公園綠地']);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('web/preview-data.js uses strictly valid new 11 appeal categories and web/index.html has zero <select> dropdowns', () => {
    for (const ad of PREVIEW_ADS) {
      assert.ok(
        APPEAL_CATEGORIES.includes(ad.primary_appeal),
        `Invalid primary_appeal in preview-data.js: ${ad.primary_appeal}`,
      );
      for (const sec of ad.secondary_appeals || []) {
        assert.ok(
          APPEAL_CATEGORIES.includes(sec),
          `Invalid secondary_appeal in preview-data.js: ${sec}`,
        );
      }
    }

    const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
    assert.equal(/<select\b/i.test(html), false, 'web/index.html must contain ZERO <select> elements');
    assert.ok(html.includes('id="pill-group-appeals"'));
    assert.ok(html.includes('id="pill-group-districts"'));
    assert.ok(html.includes('id="pill-group-platforms"'));
    assert.ok(html.includes('data-sort="newest"'));
  });
});

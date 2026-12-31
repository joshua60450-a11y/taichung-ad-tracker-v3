import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractExplicitSiteDistrict,
  reconcileAdDistrict,
  auditAndFixDistrictIntegrity,
} from '../src/filters/district-integrity.js';

describe('District integrity reconciliation and audit', () => {
  it('reconciles verified Taichung project districts and updates ai_summary / zone fixes safely', () => {
    const cases = [
      {
        ad: {
          ad_archive_id: '1652121396084318',
          page_id: '996665746870924',
          project_name: '惠田好日子',
          district: '太平區',
          zone: '太原市醫特區',
          ai_summary: '惠田好日子位於台中太平區，主打廍興公園綠地。',
        },
        expectedDistrict: '北屯區',
        expectedSummaryIncludes: '位於台中北屯區',
      },
      {
        ad: {
          ad_archive_id: 't_lmt',
          page_id: '1460649353790339',
          project_name: '綠美圖首席',
          district: '北屯區',
          zone: '水湳經貿園區',
        },
        expectedDistrict: '西屯區',
      },
      {
        ad: {
          ad_archive_id: 't_ws15',
          page_id: '1460649353790339',
          project_name: '文商15',
          district: '北屯區',
          zone: '水湳經貿園區',
        },
        expectedDistrict: '西屯區',
      },
      {
        ad: {
          ad_archive_id: 't_zx',
          page_id: '109277855495848',
          project_name: '之序',
          district: '西屯區',
          zone: '水湳經貿園區',
        },
        expectedDistrict: '北屯區',
      },
      {
        ad: {
          ad_archive_id: 't_shg',
          page_id: '110930525308001',
          project_name: '麗晨山哼歌',
          district: '西區',
          zone: '五期重劃區',
        },
        expectedDistrict: '南屯區',
      },
      {
        ad: {
          ad_archive_id: 't_yj',
          page_id: '342425392291750',
          project_name: '曜精銳',
          district: '南屯區',
          zone: '單元二重劃區',
        },
        expectedDistrict: '南區',
        expectedZone: '十三期重劃區',
      },
      {
        ad: {
          ad_archive_id: 't_lf',
          page_id: '2191547097738803',
          project_name: '陸府續森',
          district: '南屯區',
          zone: '',
        },
        expectedDistrict: '西屯區',
        expectedZone: '單元二',
      },
      {
        ad: {
          ad_archive_id: 't_bh_village',
          page_id: '2191547097738803',
          project_name: '寶輝VILLAGE',
          district: '北屯區',
          zone: '十一期重劃區',
        },
        expectedDistrict: '西屯區',
        expectedZone: '中科特區',
      },
    ];

    for (const tc of cases) {
      const res = reconcileAdDistrict(tc.ad);
      assert.equal(res.blocked, false, `${tc.ad.project_name} should not be blocked`);
      assert.equal(res.changed, true, `${tc.ad.project_name} should be reconciled`);
      assert.equal(res.ad.district, tc.expectedDistrict, `${tc.ad.project_name} district mismatch`);
      if (tc.expectedZone !== undefined) {
        assert.equal(res.ad.zone, tc.expectedZone, `${tc.ad.project_name} zone mismatch`);
      }
      if (tc.expectedSummaryIncludes) {
        assert.ok(
          res.ad.ai_summary.includes(tc.expectedSummaryIncludes),
          `Expected ai_summary to include "${tc.expectedSummaryIncludes}", got "${res.ad.ai_summary}"`,
        );
      }
    }

    // Sibling project on multi-project developer page (寶輝建設) must NOT be altered to 西屯區
    const baohuiPark = reconcileAdDistrict({
      ad_archive_id: 't_bh_park',
      page_id: '2191547097738803',
      project_name: '寶輝PARK',
      district: '北屯區',
      zone: '十四期重劃區',
    });
    assert.equal(baohuiPark.blocked, false);
    assert.equal(baohuiPark.changed, false);
    assert.equal(baohuiPark.ad.district, '北屯區');
  });

  it('blocks all verified outside-Taichung projects leaked from nationwide agencies', () => {
    const leakedProjects = [
      '達麗吾同',
      '德億御邸',
      '邦瓏雍玥',
      '宏築天玉街',
      '宏築天藴',
      '寶石敦岳',
      '寶亞世界公舘',
      '忠泰築明',
    ];
    for (const name of leakedProjects) {
      const res = reconcileAdDistrict({
        ad_archive_id: `leak_${name}`,
        page_id: '162575637149600',
        page_name: '海悅廣告 Hiyes.tw',
        project_name: name,
        district: '北屯區',
        zone: '十四期重劃區',
        body: `【${name}】限量席次`,
      });
      assert.equal(res.blocked, true, `Expected ${name} to be blocked`);
      assert.equal(res.reason, 'outside_taichung');
    }
  });

  it('extracts explicit construction-site district while skipping reception-hall clauses', () => {
    assert.equal(
      extractExplicitSiteDistrict({
        body: '基地位於大安區松圳路與松七街口，歡迎預約鑑賞。',
      }),
      '大安區',
    );
    assert.equal(
      extractExplicitSiteDistrict({
        body: '接待會館：台中市北屯區敦化路二段100號。',
      }),
      null,
    );
    assert.equal(
      extractExplicitSiteDistrict({
        body: '接待中心：台中市東區振興路 / 基地位置：台中市太平區宜昌東路',
      }),
      '太平區',
    );
    assert.equal(
      extractExplicitSiteDistrict({
        body: '基地位置：台中市太平區宜昌東路｜接待會館：台中市東區振興路',
      }),
      '太平區',
    );
  });

  it('audits hard issues without --fix and auto-remediates ads & pages with --fix without false positives', () => {
    const ads = [
      // Verified mismatch + single-project page sync
      {
        ad_archive_id: 'a_ht',
        page_id: '996665746870924',
        page_name: '惠田好日子',
        project_name: '惠田好日子',
        district: '太平區',
        zone: '太原市醫特區',
        status: 'active',
        ai_summary: '惠田好日子位於台中太平區。',
      },
      // Leaked outside-Taichung project
      {
        ad_archive_id: 'a_leak',
        page_id: '162575637149600',
        page_name: '海悅廣告 Hiyes.tw',
        project_name: '德億御邸',
        district: '北屯區',
        zone: '十四期重劃區',
        status: 'active',
        body: '德億御邸 熱銷中',
      },
      // Explicit site contradiction
      {
        ad_archive_id: 'a_site',
        page_id: 'p_site',
        page_name: '測試建案甲',
        project_name: '測試建案甲',
        district: '東區',
        zone: '',
        status: 'active',
        body: '基地位於太平區永祥街｜接待中心：台中市東區振興路',
      },
      // Same non-generic project split across two districts
      {
        ad_archive_id: 'a_split_1',
        page_id: 'p_split',
        page_name: '測試分區案',
        project_name: '測試分區案',
        district: '西區',
        zone: '',
        status: 'active',
      },
      {
        ad_archive_id: 'a_split_2',
        page_id: 'p_split',
        page_name: '測試分區案',
        project_name: '測試分區案',
        district: '南區',
        zone: '',
        status: 'active',
      },
      // Unanimous single-project backfill (全區/未指定 -> 北屯區)
      {
        ad_archive_id: 'a_yx_1',
        page_id: '105627322382596',
        page_name: '亞昕嶼森',
        project_name: '亞昕嶼森',
        district: '北屯區',
        zone: '十四期重劃區',
        status: 'active',
      },
      {
        ad_archive_id: 'a_yx_2',
        page_id: '105627322382596',
        page_name: '亞昕嶼森',
        project_name: '亞昕嶼森',
        district: '全區/未指定',
        zone: '',
        status: 'active',
      },
      // Legitimate cross-border marketing & generic names (must NOT hard-fail)
      {
        ad_archive_id: 'a_lj',
        page_id: 'p_lj',
        page_name: '新光田生活案',
        project_name: '新光田生活案',
        district: '龍井區',
        zone: '新光田特區',
        status: 'active',
      },
      {
        ad_archive_id: 'a_dy',
        page_id: 'p_dy',
        page_name: '大雅匯',
        project_name: '大雅匯',
        district: '大雅區',
        zone: '水湳經貿園區生活圈',
        status: 'active',
      },
      {
        ad_archive_id: 'a_generic_1',
        page_id: 'p_gen',
        page_name: '豐原精選新案',
        project_name: '豐原精選新案',
        district: '豐原區',
        zone: '',
        status: 'active',
      },
      {
        ad_archive_id: 'a_generic_2',
        page_id: 'p_gen',
        page_name: '豐原精選新案',
        project_name: '豐原精選新案',
        district: '潭子區',
        zone: '',
        status: 'active',
      },
      // Multi-project developer pages (寶輝建設, 惠信建設)
      {
        ad_archive_id: 'a_bh_1',
        page_id: '2191547097738803',
        page_name: '寶輝建設',
        project_name: '寶輝PARK',
        district: '北屯區',
        zone: '十四期重劃區',
        status: 'active',
      },
      {
        ad_archive_id: 'a_hs_1',
        page_id: '102497931455630',
        page_name: '惠信建設',
        project_name: '惠信甲案',
        district: '西屯區',
        zone: '',
        status: 'active',
      },
    ];

    const pagesState = {
      pages: {
        '996665746870924': { page_id: '996665746870924', page_name: '惠田好日子', category: 'taichung_project', district: '太平區' },
        '2191547097738803': { page_id: '2191547097738803', page_name: '寶輝建設', category: 'taichung_project', project_name: '寶輝VILLAGE', district: '西屯區', zone: '中科特區' },
        '102497931455630': { page_id: '102497931455630', page_name: '惠信建設', category: 'taichung_project', project_name: '舊案', district: '北屯區', zone: '十四期重劃區' },
        '162575637149600': { page_id: '162575637149600', page_name: '海悅廣告 Hiyes.tw', category: 'multi_city_developer', project_name: '舊誤植', district: '北屯區', zone: '十四期重劃區' },
      },
    };
    const rejectedState = { rejected: {} };

    // 1. Check-only mode reports hard issues and does NOT mutate input
    const checkResult = auditAndFixDistrictIntegrity({ ads, pagesState, rejectedState, fix: false });
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('惠田好日子')));
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('德億御邸')));
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('explicit site address')));
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('測試分區案') && msg.includes('conflicting districts')));
    assert.ok(!checkResult.hardIssues.some((msg) => msg.includes('新光田生活案')));
    assert.ok(!checkResult.hardIssues.some((msg) => msg.includes('大雅匯')));
    assert.ok(!checkResult.hardIssues.some((msg) => msg.includes('豐原精選新案')));
    assert.equal(checkResult.purgedAds, 0);
    assert.equal(checkResult.fixedAds, 0);
    assert.equal(pagesState.pages['996665746870924'].district, '太平區');

    // 2. Fix mode repairs verified mismatch, explicit site, unanimous backfill, purges leak, and syncs pages
    const fixResult = auditAndFixDistrictIntegrity({ ads, pagesState, rejectedState, fix: true });
    assert.equal(fixResult.purgedAds, 1);
    assert.ok(fixResult.fixedAds >= 3);
    assert.ok(fixResult.fixedPages >= 4);
    assert.ok(rejectedState.rejected.a_leak);
    assert.equal(rejectedState.rejected.a_leak.reason, 'outside_taichung');

    const byId = new Map(fixResult.ads.map((a) => [a.ad_archive_id, a]));
    assert.equal(byId.get('a_leak'), undefined);
    assert.equal(byId.get('a_ht').district, '北屯區');
    assert.equal(byId.get('a_ht').ai_summary, '惠田好日子位於台中北屯區。');
    assert.equal(byId.get('a_site').district, '太平區');
    assert.equal(byId.get('a_yx_2').district, '北屯區');
    assert.equal(byId.get('a_lj').district, '龍井區');
    assert.equal(byId.get('a_dy').district, '大雅區');

    // Page sync checks
    assert.equal(pagesState.pages['996665746870924'].district, '北屯區');
    for (const multiPid of ['2191547097738803', '102497931455630']) {
      assert.equal(pagesState.pages[multiPid].multi_project, true);
      assert.equal(pagesState.pages[multiPid].project_name, '');
      assert.equal(pagesState.pages[multiPid].district, '');
      assert.equal(pagesState.pages[multiPid].zone, '');
    }
    assert.equal(pagesState.pages['162575637149600'].project_name, '');
    assert.equal(pagesState.pages['162575637149600'].district, '');
    assert.equal(pagesState.pages['162575637149600'].zone, '');
  });
});

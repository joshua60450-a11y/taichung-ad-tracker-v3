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
        page_name: '精選新案',
        project_name: '精選新案',
        district: '豐原區',
        zone: '',
        status: 'active',
      },
      {
        ad_archive_id: 'a_generic_2',
        page_id: 'p_gen',
        page_name: '精選新案',
        project_name: '精選新案',
        district: '潭子區',
        zone: '',
        status: 'active',
      },
      // Prefix contradiction: 豐原精選新案 labeled 北屯區 with 北屯 body copy
      {
        ad_archive_id: '1714880770286751',
        page_id: '107805318518951',
        page_name: '1510 房產一五一十説',
        project_name: '豐原精選新案',
        district: '北屯區',
        zone: '機捷特區',
        body: '北屯好市多｜3+1房｜1888萬起',
        status: 'ended',
      },
      // Rejected-page zombie active ad
      {
        ad_archive_id: 'a_zombie',
        page_id: '665190940006550',
        page_name: '仲介帶你看',
        project_name: '南屯市心新建案',
        district: '南屯區',
        zone: '',
        status: 'active',
      },
      // Personal broker page still marked taichung_project
      {
        ad_archive_id: 'a_zeng',
        page_id: '105155568812472',
        page_name: '專營台中〡曾小語房地產',
        project_name: '雙橡園2925',
        district: '北屯區',
        zone: '水湳經貿園區',
        status: 'ended',
      },
      // Pure commercial leasing ad
      {
        ad_archive_id: 'a_lease',
        page_id: '113135084697819',
        page_name: 'STARUP台中國際新創商辦',
        project_name: 'STARUP台中國際新創商辦',
        district: '西屯區',
        zone: '',
        body: '#西屯商辦招租 #多元化商辦空間',
        status: 'ended',
      },
      // Portal self-promo aggregator ad (must purge ad while keeping genuine 房地王 Taichung ad!)
      {
        ad_archive_id: 'a_portal_promo',
        page_id: '146471933506',
        page_name: '房地王 housetube.tw',
        project_name: '房地王台中建案聚合',
        district: '全區/未指定',
        zone: '',
        body: '整理全台中最完整的建案開價',
        status: 'active',
      },
      {
        ad_archive_id: 'a_portal_real',
        page_id: '146471933506',
        page_name: '房地王 housetube.tw',
        project_name: '勝發賀',
        district: '潭子區',
        zone: '僑興重劃區',
        body: '勝發賀 全新完工',
        status: 'active',
      },
      // 鎮源建設 Hsinchu Xinfeng outside-Taichung leak
      {
        ad_archive_id: 'a_zhenyuan',
        page_id: '108556828133810',
        page_name: '鎮源建設有限公司',
        project_name: '新庄子商圈社區型透天案',
        district: '沙鹿區',
        zone: '',
        body: '近全聯 新庄子商圈稀有社區型透天新案',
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
        '665190940006550': { page_id: '665190940006550', page_name: '仲介帶你看', category: 'rejected' },
        '105155568812472': { page_id: '105155568812472', page_name: '專營台中〡曾小語房地產', category: 'taichung_project' },
        '113135084697819': { page_id: '113135084697819', page_name: 'STARUP台中國際新創商辦', category: 'taichung_project' },
        '108556828133810': { page_id: '108556828133810', page_name: '鎮源建設有限公司', category: 'taichung_project' },
        '146471933506': { page_id: '146471933506', page_name: '房地王 housetube.tw', category: 'multi_city_developer' },
      },
    };
    const rejectedState = { rejected: {} };

    // 1. Check-only mode reports hard issues and does NOT mutate input
    const checkResult = auditAndFixDistrictIntegrity({ ads, pagesState, rejectedState, fix: false });
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('惠田好日子')));
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('德億御邸')));
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('鎮源寧境二期')));
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('explicit site address')));
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('測試分區案') && msg.includes('conflicting districts')));
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('豐原精選新案') && msg.includes('implies "豐原區"')));
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('a_zombie') && msg.includes('rejected_page')));
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('a_zeng')));
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('a_lease')));
    assert.ok(checkResult.hardIssues.some((msg) => msg.includes('a_portal_promo')));
    assert.ok(!checkResult.hardIssues.some((msg) => msg.includes('a_portal_real')));
    assert.ok(!checkResult.hardIssues.some((msg) => msg.includes('新光田生活案')));
    assert.ok(!checkResult.hardIssues.some((msg) => msg.includes('大雅匯')));
    assert.ok(!checkResult.hardIssues.some((msg) => msg.includes('a_generic_')));
    assert.equal(checkResult.purgedAds, 0);
    assert.equal(checkResult.fixedAds, 0);
    assert.equal(pagesState.pages['996665746870924'].district, '太平區');
    assert.equal(pagesState.pages['105155568812472'].category, 'taichung_project');

    // 2. Fix mode repairs verified mismatch, explicit site, unanimous backfill, prefix contradiction,
    //    purges outside-Taichung & gatekeeper leaks, downgrades bad pages, and syncs pages
    const fixResult = auditAndFixDistrictIntegrity({ ads, pagesState, rejectedState, fix: true });
    assert.equal(fixResult.purgedOutsideTaichung, 2); // a_leak + a_zhenyuan
    assert.equal(fixResult.purgedGatekeeperAds, 4); // a_zombie + a_zeng + a_lease + a_portal_promo
    assert.equal(fixResult.purgedAds, 6);
    assert.equal(fixResult.downgradedPages, 3); // 105155568812472, 113135084697819, 108556828133810
    assert.ok(fixResult.fixedAds >= 4);
    assert.ok(fixResult.fixedPages >= 4);
    assert.equal(rejectedState.rejected.a_leak.reason, 'outside_taichung');
    assert.equal(rejectedState.rejected.a_zhenyuan.reason, 'outside_taichung');
    assert.equal(rejectedState.rejected.a_zombie.reason, 'rejected_page');
    assert.equal(rejectedState.rejected.a_zeng.reason, 'rejected_page');
    assert.equal(rejectedState.rejected.a_lease.reason, 'rejected_page');
    assert.equal(rejectedState.rejected.a_portal_promo.reason, 'non_real_estate_portal_promo');

    const byId = new Map(fixResult.ads.map((a) => [a.ad_archive_id, a]));
    assert.equal(byId.get('a_leak'), undefined);
    assert.equal(byId.get('a_zhenyuan'), undefined);
    assert.equal(byId.get('a_zombie'), undefined);
    assert.equal(byId.get('a_zeng'), undefined);
    assert.equal(byId.get('a_lease'), undefined);
    assert.equal(byId.get('a_portal_promo'), undefined);
    assert.ok(byId.get('a_portal_real'));
    assert.equal(byId.get('1714880770286751').project_name, '北屯好市多新案');
    assert.equal(byId.get('1714880770286751').district, '北屯區');
    assert.equal(byId.get('a_ht').district, '北屯區');
    assert.equal(byId.get('a_ht').ai_summary, '惠田好日子位於台中北屯區。');
    assert.equal(byId.get('a_site').district, '太平區');
    assert.equal(byId.get('a_yx_2').district, '北屯區');
    assert.equal(byId.get('a_lj').district, '龍井區');
    assert.equal(byId.get('a_dy').district, '大雅區');

    // Page sync checks
    assert.equal(pagesState.pages['105155568812472'].category, 'rejected');
    assert.equal(pagesState.pages['113135084697819'].category, 'rejected');
    assert.equal(pagesState.pages['108556828133810'].category, 'rejected');
    assert.equal(pagesState.pages['146471933506'].category, 'multi_city_developer');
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

  it('reconciles all newly verified sea-line/border projects, 誠居臻綻 zone typo, and 單元一 zone warning', () => {
    const cases = [
      { ad: { ad_archive_id: 's1', project_name: '川平蘊川', page_id: '577262452134408', district: '沙鹿區' }, dist: '梧棲區' },
      { ad: { ad_archive_id: 's2', project_name: '富宇富嶼', page_id: '260305260501112', district: '沙鹿區' }, dist: '梧棲區' },
      { ad: { ad_archive_id: 's3', project_name: '德光捷境莊園', page_id: '1107002712487544', district: '沙鹿區' }, dist: '梧棲區' },
      { ad: { ad_archive_id: 's4', project_name: '佳鋐首耀', page_id: '1427558207115170', district: '沙鹿區' }, dist: '梧棲區' },
      { ad: { ad_archive_id: 's5', project_name: '茂洋莊園級地標', page_id: '1272277702637419', district: '沙鹿區' }, dist: '龍井區' },
      { ad: { ad_archive_id: 's6', project_name: '漾HOUSE', page_id: '448651958334291', district: '沙鹿區' }, dist: '龍井區' },
      { ad: { ad_archive_id: 's7', project_name: '御墅微風', page_id: '1259191573935735', district: '沙鹿區' }, dist: '龍井區' },
      { ad: { ad_archive_id: 's8', project_name: '富宇大地', page_id: '100481699035850', district: '沙鹿區' }, dist: '龍井區' },
      { ad: { ad_archive_id: 's9', project_name: '大樁雍容', page_id: '704051996132459', district: '沙鹿區' }, dist: '龍井區' },
      { ad: { ad_archive_id: 's10', project_name: '歐樂居', page_id: '270200122835501', district: '沙鹿區' }, dist: '清水區' },
      { ad: { ad_archive_id: 's11', project_name: '御墅系列－中山大道', page_id: '1047871248609007', district: '沙鹿區' }, dist: '清水區' },
      { ad: { ad_archive_id: 's12', project_name: '日興中港御園Ⅱ', page_id: '1835746813334240', district: '南屯區' }, dist: '西屯區' },
      { ad: { ad_archive_id: 's13', project_name: '鈺陞市政苑', page_id: '209216793195917', district: '南屯區' }, dist: '西屯區' },
    ];
    for (const tc of cases) {
      const res = reconcileAdDistrict(tc.ad);
      assert.equal(res.blocked, false, tc.ad.project_name);
      assert.equal(res.changed, true, tc.ad.project_name);
      assert.equal(res.ad.district, tc.dist, `${tc.ad.project_name} expected ${tc.dist}`);
    }

    // Sibling projects on multi-project pages (日興建設機構 / 鈺陞建設 / 川平建設 / 樂居) MUST NOT be altered
    for (const sibling of [
      { ad_archive_id: 'sib1', project_name: '日興另案', page_id: '1835746813334240', district: '南屯區' },
      { ad_archive_id: 'sib2', project_name: '鈺陞另案', page_id: '209216793195917', district: '南屯區' },
      { ad_archive_id: 'sib3', project_name: '川平另案', page_id: '577262452134408', district: '沙鹿區' },
    ]) {
      const res = reconcileAdDistrict(sibling);
      assert.equal(res.changed, false, `${sibling.project_name} should not inherit override`);
      assert.equal(res.ad.district, sibling.district);
    }

    // 誠居臻綻 zone typo fix
    const chengju = reconcileAdDistrict({
      ad_archive_id: 'cj1',
      project_name: '誠居臻綻',
      district: '清水區',
      zone: '后科生活圈',
    });
    assert.equal(chengju.changed, true);
    assert.equal(chengju.ad.zone, '清水生活圈');

    // 單元一 strict zone warning fires on 南屯區 and NOT on 西屯區
    const warnResult = auditAndFixDistrictIntegrity({
      ads: [
        { ad_archive_id: 'u_bad', project_name: '測試單元一甲', district: '南屯區', zone: '單元一', status: 'active' },
        { ad_archive_id: 'u_ok', project_name: '測試單元一乙', district: '西屯區', zone: '單元一', status: 'active' },
      ],
      pagesState: { pages: {} },
      rejectedState: { rejected: {} },
      fix: false,
    });
    assert.ok(warnResult.warnings.some((w) => w.includes('u_bad') && w.includes('單元一')));
    assert.ok(!warnResult.warnings.some((w) => w.includes('u_ok')));
  });
});

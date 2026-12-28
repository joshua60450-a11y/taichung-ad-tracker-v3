import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TAICHUNG_DISTRICTS } from '../src/config/constants.js';
import {
  extractCanonicalPageIdFromHtml,
  parsePageInput,
  resolveCanonicalPageId,
} from '../src/crawler/resolve-page-id.js';
import {
  buildTrackAQueries,
  findUnboundMoiProjects,
  parseMoiCsv,
} from '../src/discovery/track-a-moi.js';
import { buildTrackBQueries } from '../src/discovery/track-b-developers.js';
import {
  DEFAULT_RADAR_MAX_SCROLLS,
  EVERY_RUN_RADAR_QUERIES,
  buildFullTrackCPool,
  buildRadarQueries,
  buildTrackCQueries,
} from '../src/discovery/track-c-geo.js';

describe('4-Track Discovery & profile.php?id=615... Reverse Lookup', () => {
  it('parses profile.php?id=615... and reverse-looks up real view_all_page_id', async () => {
    const parsed = parsePageInput('https://www.facebook.com/profile.php?id=61551234567890');
    assert.equal(parsed.kind, 'profile_615');
    assert.equal(parsed.id, '61551234567890');

    const resolved = await resolveCanonicalPageId(
      'https://www.facebook.com/profile.php?id=61551234567890',
      {
        fetchImpl: async () => ({
          text: async () =>
            '<html><head><meta property="og:title" content="惠宇MY PARK | Facebook"></head>' +
            '<body>{"delegate_page":{"id":"108372615294012"}}</body></html>',
        }),
      },
    );

    assert.equal(resolved.pageId, '108372615294012');
    assert.equal(resolved.pageName, '惠宇MY PARK');
    assert.equal(resolved.convertedFromProfileId, '61551234567890');
  });

  it('extracts direct view_all_page_id from Meta Ad Library URL without network call', async () => {
    const res = await resolveCanonicalPageId(
      'https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=TW&view_all_page_id=108372615294012',
    );
    assert.equal(res.pageId, '108372615294012');
    assert.equal(res.source, 'direct');
  });

  it('Track A parses MOI CSV filtering strictly to 臺中市 and reconciles unbound projects', () => {
    const csv = `\uFEFF縣市,鄉鎮市區,建案名稱,起造人,備查編號
臺中市,北屯區,國泰MOST+,國泰建設,B001
彰化縣,員林市,員林幸福城,彰化建設,N002
台中市,西屯區,雙橡園4117,雙橡園開發,B003`;

    const projects = parseMoiCsv(csv);
    assert.equal(projects.length, 2);
    assert.deepEqual(
      projects.map((p) => p.project_name),
      ['國泰MOST+', '雙橡園4117'],
    );

    const pagesState = {
      pages: {
        '1001': { page_id: '1001', category: 'taichung_project', project_name: '雙橡園4117' },
      },
    };
    const { bound, unbound } = findUnboundMoiProjects(projects, pagesState);
    assert.equal(bound.length, 1);
    assert.equal(unbound.length, 1);
    assert.equal(unbound[0].project_name, '國泰MOST+');

    const batch = buildTrackAQueries(projects, pagesState, { cursor: 0, batchSize: 5 });
    assert.equal(batch.queries.length, 1);
    assert.equal(batch.queries[0].query, '國泰MOST+');
  });

  it('Track B derives concise brand-stem queries (catching 豐邑翫美 / 大城吾界) while protecting ambiguous short stems and deduplicating', () => {
    const roster = [
      { name: '惠宇建設', role: 'taichung_developer' },
      { name: '豐邑機構', role: 'taichung_developer' },
      { name: '大城營建', role: 'taichung_developer' },
      { name: '櫻花建設', role: 'taichung_developer' },
      { name: '信義代銷', role: 'sales_agency' },
      { name: '遠雄房地產', role: 'multi_city_developer' },
      { name: '遠雄建設', role: 'multi_city_developer' },
      { name: '國泰建設', role: 'multi_city_developer' },
    ];
    const b1 = buildTrackBQueries(roster, { cursor: 0, batchSize: roster.length });
    assert.deepEqual(
      b1.queries.map((q) => q.query),
      ['惠宇', '豐邑', '大城', '櫻花建設', '信義代銷 台中', '遠雄 台中', '國泰建設 台中'],
    );
    assert.equal(b1.nextCursor, 0);
  });

  it('Track C pool covers all 29 Taichung districts, zones, Arabic numerals, and 04-2/(04)2/04-3/0800 hotlines', () => {
    const pool = buildFullTrackCPool();
    const districtEntries = pool.filter((x) => x.subtype === 'district');
    assert.equal(districtEntries.length, 29);
    for (const d of TAICHUNG_DISTRICTS) {
      assert.ok(
        districtEntries.some((x) => x.hint.district === d),
        `Track C missing Taichung district: ${d}`,
      );
    }
    assert.ok(pool.some((x) => x.subtype === 'phone_prefix' && x.query.includes('04-2')));
    assert.ok(pool.some((x) => x.subtype === 'phone_prefix' && x.query.includes('04-3')));
    assert.ok(pool.some((x) => x.subtype === 'phone_prefix' && x.query.includes('04-2 接待中心')));
    assert.ok(pool.some((x) => x.subtype === 'phone_prefix' && x.query.includes('04-2 預約專線')));
    assert.ok(pool.some((x) => x.subtype === 'phone_prefix' && x.query.includes('04-2 禮賓專線')));
    assert.ok(pool.some((x) => x.subtype === 'phone_prefix' && x.query.includes('(04)2 預約鑑賞')));
    assert.ok(pool.some((x) => x.subtype === 'phone_prefix' && x.query.includes('0800 台中')));
    assert.ok(pool.some((x) => x.subtype === 'zone_reception' && x.query.includes('七期 接待中心')));
    assert.ok(pool.some((x) => x.subtype === 'zone_reception' && x.query.includes('13期 2-3房')));
    assert.ok(pool.some((x) => x.subtype === 'zone_reception' && x.query.includes('14期 接待會館')));
    assert.ok(pool.some((x) => x.subtype === 'zone_reception' && x.query.includes('單元四 接待會館')));
    assert.ok(pool.some((x) => x.subtype === 'zone_reception' && x.query.includes('成屋')));

    // Verify disambiguation for 大安區
    const daan = districtEntries.find((x) => x.hint.district === '大安區');
    assert.ok(daan.query.includes('台中大安區'));

    const batch = buildTrackCQueries({ cursor: 0, batchSize: 8 });
    assert.equal(batch.queries.length, 8);
    assert.equal(batch.nextCursor, 8);
  });

  it('extractCanonicalPageIdFromHtml prefers non-615 delegate ID over original 615 ID across multi-match and escaped JSON', () => {
    const res = extractCanonicalPageIdFromHtml(
      '{"page_id":"61550000111122","delegate_page":{"id":"109876543210"}}',
      '61550000111122',
    );
    assert.equal(res.pageId, '109876543210');

    // First page_id is the 615... ID and second page_id is the true canonical ID
    const multiMatch = extractCanonicalPageIdFromHtml(
      '{"page_id":"61550000111122","owning":{"page_id":"108372615294012"}}',
      '61550000111122',
    );
    assert.equal(multiMatch.pageId, '108372615294012');

    // Escaped JSON inside SSR script payload
    const escapedJson = extractCanonicalPageIdFromHtml(
      '\\"delegate_page\\":{\\"id\\":\\"200099887766\\"}',
      '61550000111122',
    );
    assert.equal(escapedJson.pageId, '200099887766');
  });

  it('buildRadarQueries returns 18 housing-specific radar queries with zero bare "<zone> 預約" noise, DEFAULT_RADAR_MAX_SCROLLS (14), custom maxScrolls, and Track C deduplication', () => {
    assert.equal(DEFAULT_RADAR_MAX_SCROLLS, 14);
    assert.equal(EVERY_RUN_RADAR_QUERIES.length, 18);

    const radar = buildRadarQueries();
    assert.equal(radar.length, 18);
    assert.equal(radar.length, EVERY_RUN_RADAR_QUERIES.length);
    assert.deepEqual(
      radar.map((q) => q.query),
      [...EVERY_RUN_RADAR_QUERIES],
    );
    assert.ok(radar.every((q) => q.track === 'track_c_radar' && q.maxScrolls === 14));
    assert.ok(radar.every((q) => q.maxScrolls === DEFAULT_RADAR_MAX_SCROLLS));

    const queries = radar.map((q) => q.query);
    for (const forbidden of [
      '十四期 預約',
      '14期 預約',
      '十三期 預約',
      '水湳 預約',
      '機捷 預約',
      '七期 預約',
    ]) {
      assert.ok(!queries.includes(forbidden), `Radar queries must not contain noisy bare query: ${forbidden}`);
    }
    for (const expected of [
      '台中 接待會館',
      '台中 接待中心',
      '台中 預約鑑賞',
      '台中 預售',
      '台中 建設',
      '台中 賞屋',
      '04-2 賞屋',
      '04-2 鑑賞',
      '台中 別墅',
      '台中 3房',
      '台中 2房',
      '14期 建設',
    ]) {
      assert.ok(queries.includes(expected), `Radar queries missing ${expected}`);
    }

    const customScrolls = buildRadarQueries({ maxScrolls: 12 });
    assert.equal(customScrolls.length, EVERY_RUN_RADAR_QUERIES.length);
    assert.ok(customScrolls.every((q) => q.track === 'track_c_radar' && q.maxScrolls === 12));

    const deduped = buildRadarQueries({ excludeQueries: ['04-2 接待會館', '04-2 接待中心'] });
    assert.equal(deduped.length, EVERY_RUN_RADAR_QUERIES.length - 2);
    assert.ok(!deduped.some((q) => q.query === '04-2 接待會館' || q.query === '04-2 接待中心'));
  });

  it('extractDeveloperStem and learnDeveloperToRoster split compounds, strip legal suffixes, dedup stems across all buckets, and route multi-city/agency entries', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { extractDeveloperStem, learnDeveloperToRoster } = await import(
      '../src/discovery/track-b-developers.js'
    );

    assert.equal(extractDeveloperStem('豐邑建設股份有限公司'), '豐邑');
    assert.equal(extractDeveloperStem('豐邑機構'), '豐邑');
    assert.equal(extractDeveloperStem('豐邑集團（股）公司'), '豐邑');
    assert.equal(extractDeveloperStem('海悅國際開發(股)公司'), '海悅');
    assert.equal(extractDeveloperStem('遠雄房地產發展股份有限公司'), '遠雄');
    assert.equal(extractDeveloperStem('MAX建設有限公司'), 'max');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-roster-p02-'));
    try {
      const rosterPath = path.join(tmpDir, 'taichung-developers.json');
      fs.writeFileSync(
        rosterPath,
        JSON.stringify(
          {
            local_developers: ['豐邑機構', '龍寶建設'],
            multi_city_developers: ['遠雄建設', '達麗建設'],
            sales_agencies: ['好漾廣告', '海悅國際'],
          },
          null,
          2,
        ),
      );

      // Stem duplicates across any bucket must be skipped
      assert.equal(learnDeveloperToRoster(tmpDir, '豐邑建設').added, false);
      assert.equal(learnDeveloperToRoster(tmpDir, '豐邑集團').added, false);
      assert.equal(learnDeveloperToRoster(tmpDir, '遠雄房地產發展股份有限公司').added, false);
      assert.equal(learnDeveloperToRoster(tmpDir, '海悅機構-好漾廣告股份有限公司').added, false);
      assert.equal(learnDeveloperToRoster(tmpDir, '海悅廣告').added, false);

      // Compound splitting on X/×/、///·/. and preserving single names containing X
      const compound1 = learnDeveloperToRoster(tmpDir, '預建建設 X 峰實建設');
      assert.equal(compound1.added, true);
      assert.deepEqual(compound1.addedDevelopers, [
        { developer: '預建建設', bucket: 'local_developers' },
        { developer: '峰實建設', bucket: 'local_developers' },
      ]);

      const compound2 = learnDeveloperToRoster(tmpDir, '達麗建設/白天鵝建設');
      assert.equal(compound2.added, true);
      assert.deepEqual(compound2.addedDevelopers, [
        { developer: '白天鵝建設', bucket: 'local_developers' },
      ]);

      const compound3 = learnDeveloperToRoster(tmpDir, '蓉稼機構.家羽建設');
      assert.equal(compound3.added, true);
      assert.deepEqual(compound3.addedDevelopers, [
        { developer: '蓉稼機構', bucket: 'local_developers' },
        { developer: '家羽建設', bucket: 'local_developers' },
      ]);

      const compound4 = learnDeveloperToRoster(tmpDir, '興富發集團·博元建設');
      assert.equal(compound4.added, true);
      assert.deepEqual(compound4.addedDevelopers, [
        { developer: '興富發集團', bucket: 'multi_city_developers' },
        { developer: '博元建設', bucket: 'local_developers' },
      ]);

      // Single brand name containing X must NOT be split
      const maxRes = learnDeveloperToRoster(tmpDir, 'MAX建設有限公司');
      assert.equal(maxRes.added, true);
      assert.equal(maxRes.developer, 'MAX建設');
      assert.equal(maxRes.bucket, 'local_developers');

      // Multi-city & sales agency auto-routing when no explicit bucket is passed
      const yaxinRes = learnDeveloperToRoster(tmpDir, '亞昕集團');
      assert.equal(yaxinRes.added, true);
      assert.equal(yaxinRes.bucket, 'multi_city_developers');

      const agencyRes = learnDeveloperToRoster(tmpDir, '漢華行銷-寶綸廣告');
      assert.equal(agencyRes.added, true);
      assert.deepEqual(agencyRes.addedDevelopers, [
        { developer: '漢華行銷', bucket: 'sales_agencies' },
        { developer: '寶綸廣告', bucket: 'sales_agencies' },
      ]);

      // Fresh sales agency (not yet in roster) routes to sales_agencies, never local_developers
      const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-roster-agency-'));
      try {
        fs.writeFileSync(
          path.join(tmpDir2, 'taichung-developers.json'),
          JSON.stringify({ local_developers: [], multi_city_developers: [], sales_agencies: [] }),
        );
        const haiyueAgency = learnDeveloperToRoster(tmpDir2, '海悅廣告');
        assert.equal(haiyueAgency.added, true);
        assert.equal(haiyueAgency.bucket, 'sales_agencies');
      } finally {
        fs.rmSync(tmpDir2, { recursive: true, force: true });
      }

      // Legal suffix stripped & stem dup rejected
      assert.equal(learnDeveloperToRoster(tmpDir, '蓉稼建設（股）公司').added, false);

      const saved = JSON.parse(fs.readFileSync(rosterPath, 'utf8'));
      assert.ok(!saved.local_developers.includes('亞昕集團'));
      assert.ok(!saved.local_developers.includes('興富發集團'));
      assert.ok(!saved.local_developers.includes('海悅機構'));
      assert.ok(saved.multi_city_developers.includes('亞昕集團'));
      assert.ok(saved.multi_city_developers.includes('興富發集團'));
      assert.ok(saved.sales_agencies.includes('海悅機構') === false);
      assert.ok(saved.local_developers.includes('MAX建設'));
      assert.ok(saved.local_developers.includes('預建建設'));
      assert.ok(saved.local_developers.includes('峰實建設'));
      assert.ok(saved.local_developers.includes('白天鵝建設'));
      assert.ok(saved.local_developers.includes('蓉稼機構'));
      assert.ok(saved.local_developers.includes('家羽建設'));
      assert.ok(saved.local_developers.includes('博元建設'));
      assert.ok(saved.sales_agencies.includes('漢華行銷'));
      assert.ok(saved.sales_agencies.includes('寶綸廣告'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('includes 寶唐建設 in taichung-developers, fixes 順天MR.L district in MOI seed, and adds Track C district_product combos', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const devs = JSON.parse(
      fs.readFileSync(path.resolve('data/seeds/taichung-developers.json'), 'utf8'),
    );
    assert.ok(devs.local_developers.includes('寶唐建設'));

    const moi = JSON.parse(
      fs.readFileSync(path.resolve('data/seeds/moi-taichung-presale.json'), 'utf8'),
    );
    const mrl = moi.projects.find((p) => p.project_name === '順天MR.L');
    assert.equal(mrl?.district, '南屯區');

    const pool = buildFullTrackCPool();
    assert.equal(pool.filter((x) => x.subtype === 'district').length, 29);
    const productEntries = pool.filter((x) => x.subtype === 'district_product');
    assert.ok(productEntries.length >= 20);
    assert.ok(productEntries.some((x) => x.query.includes('透天')));
    assert.ok(productEntries.some((x) => x.query.includes('別墅')));
    assert.ok(productEntries.some((x) => x.query.includes('大安')));
  });
});

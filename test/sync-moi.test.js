import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);
import {
  MOI_OPENDATA_URL,
  buildTrackAQueries,
  extractDevelopersFromMoiProjects,
  getMoiOpenDataUrl,
  parseMoiCsv,
  parseMoiJson,
  syncMoiProjectsToSeeds,
} from '../src/discovery/track-a-moi.js';
import {
  buildTrackBQueries,
  deriveDeveloperSearchQuery,
  loadDeveloperRoster,
} from '../src/discovery/track-b-developers.js';
import { parseMoiBuffer, runSyncMoi } from '../src/cli/sync-moi.js';

function createTempSeedsDir(initialMoi = null, initialDevs = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-moi-test-'));
  if (initialMoi) {
    fs.writeFileSync(path.join(dir, 'moi-taichung-presale.json'), JSON.stringify(initialMoi, null, 2));
  }
  if (initialDevs) {
    fs.writeFileSync(path.join(dir, 'taichung-developers.json'), JSON.stringify(initialDevs, null, 2));
  }
  return dir;
}

/**
 * Minimal zero-dependency ZIP archive builder (DEFLATE method 8) for offline tests.
 */
function buildZipBuffer(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const deflated = zlib.deflateRawSync(rawBuf);
    const crc = zlib.crc32(rawBuf) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // DEFLATE
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(deflated.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, deflated);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(deflated.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + deflated.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe('MOI Taichung Pre-Sale Sync & Developer Roster Dedup', () => {
  it('strictly filters MOI CSV rows to 臺中市/台中市 and skips outer-county & sub-header rows', () => {
    const csv = `\uFEFF縣市,鄉鎮市區,建案名稱,起造人,備查編號,土地位置建物門牌
city,district,building name,builder,serial number,address
臺中市,北屯區,"國泰MOST+",國泰建設股份有限公司,TC-001,臺中市北屯區十四期
台中市,沙鹿區,海線新站案,大樁建設股份有限公司,TC-002,台中市沙鹿區中山路
彰化縣,員林市,員林雙捷案,彰化建設,CH-003,彰化縣員林市中山路
臺北市,大安區,大安豪邸,台北建設,TP-004,臺北市大安區仁愛路
,南屯區,南屯漏填縣市案,惠宇建設,TC-005,臺中市南屯區十三期
,信義區,漏填縣市台北案,信義建設,TP-006,臺北市信義區松仁路`;

    const projects = parseMoiCsv(csv);
    assert.deepEqual(
      projects.map((p) => p.project_name),
      ['國泰MOST+', '海線新站案', '南屯漏填縣市案'],
    );
    assert.equal(projects[1].district, '沙鹿區');
    assert.equal(projects[2].district, '南屯區');
  });

  it('rejects non-Taichung LVR files (e.g. a_lvr_land_b.csv) and outer-county addresses when county column is absent', () => {
    const noCountyCsv = `\uFEFF鄉鎮市區,建案名稱,土地位置建物門牌,起造人,編號
大安區,台中大安透天,臺中市大安區中松路1號,晨朗建設,B101
大安區,台北大安豪宅,臺北市大安區忠孝東路100號,台北建商,A102
板橋區,板橋江翠案,新北市板橋區文化路10號,新北建商,F103`;

    const fromTaichungFile = parseMoiCsv(noCountyCsv, { sourceFileName: 'b_lvr_land_b.csv' });
    assert.deepEqual(
      fromTaichungFile.map((p) => p.project_name),
      ['台中大安透天'],
    );

    const fromTaipeiFile = parseMoiCsv(noCountyCsv, { sourceFileName: 'a_lvr_land_b.csv' });
    assert.equal(fromTaipeiFile.length, 0);
  });

  it('parses MOI JSON payloads and filters strictly to Taichung', () => {
    const payload = {
      records: [
        { 縣市: '臺中市', 鄉鎮市區: '豐原區', 建案名稱: '豐原新境', 起造人: '育堂建設有限公司', 備查編號: 'M1' },
        { 縣市: '高雄市', 鄉鎮市區: '左營區', 建案名稱: '高雄巨蛋案', 起造人: '高雄建設', 備查編號: 'K1' },
      ],
    };
    const parsed = parseMoiJson(payload);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].project_name, '豐原新境');
    assert.equal(parsed[0].district, '豐原區');
  });

  it('extracts normalized builder names while skipping project-name echoes, placeholders, and banks', () => {
    const extracted = extractDevelopersFromMoiProjects([
      { project_name: '雙橡園4117', developer: '雙橡園開發股份有限公司' },
      { project_name: '雙橡園4118', developer: '雙橡園開發(股)公司 負責人：王某某' },
      { project_name: '大隱之上', developer: '大隱之上' },
      { project_name: '共築案', developer: '龍寶建設股份有限公司、大毅建設有限公司' },
      { project_name: '自建案', developer: '個人自建' },
      { project_name: '信託案', developer: '臺灣土地銀行信託部' },
      { project_name: '海線案', developer: '兆國營建機構' },
    ]);

    assert.deepEqual(extracted, ['雙橡園開發', '龍寶建設', '大毅建設', '兆國營建機構']);
  });

  it('merges MOI projects into temp seed dirs, preserves curated zones, and auto-extracts unique developers', () => {
    const tmpDir = createTempSeedsDir(
      {
        description: 'test',
        source: 'seed',
        projects: [
          {
            project_name: '雙橡園4117',
            district: '西屯區',
            zone: '單元二',
            developer: '雙橡園開發',
            filing_id: 'TC-PS-001',
          },
        ],
      },
      {
        description: 'test devs',
        local_developers: ['雙橡園開發', '惠宇建設'],
        multi_city_developers: ['國泰建設'],
        sales_agencies: ['海悅國際'],
      },
    );

    try {
      const incoming = [
        {
          project_name: '雙橡園4117',
          district: '西屯區',
          zone: '',
          developer: '雙橡園開發',
          filing_id: 'TC-PS-001',
        },
        {
          project_name: '清水港新案',
          district: '清水區',
          zone: '',
          developer: '兆國營建機構股份有限公司',
          filing_id: 'TC-PS-901',
        },
        {
          project_name: '國泰十四期新案',
          district: '北屯區',
          zone: '十四期重劃區',
          developer: '國泰建設股份有限公司',
          filing_id: 'TC-PS-902',
        },
        {
          project_name: '代銷合推案',
          district: '沙鹿區',
          zone: '',
          developer: '海悅國際',
          filing_id: 'TC-PS-903',
        },
      ];

      // Dry-run must compute diff without mutating disk
      const drySummary = syncMoiProjectsToSeeds({
        seedsDir: tmpDir,
        projects: incoming,
        dryRun: true,
      });
      assert.equal(drySummary.dryRun, true);
      assert.equal(drySummary.addedProjectsCount, 3);
      assert.deepEqual(drySummary.addedDevelopers, ['兆國營建機構']);
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(tmpDir, 'moi-taichung-presale.json'), 'utf8')).projects.length,
        1,
      );

      // Real write
      const summary = syncMoiProjectsToSeeds({
        seedsDir: tmpDir,
        projects: incoming,
        dryRun: false,
      });
      assert.equal(summary.totalProjects, 4);
      assert.equal(summary.addedProjectsCount, 3);
      assert.deepEqual(summary.addedDevelopers, ['兆國營建機構']);

      const savedMoi = JSON.parse(
        fs.readFileSync(path.join(tmpDir, 'moi-taichung-presale.json'), 'utf8'),
      );
      const preserved = savedMoi.projects.find((p) => p.project_name === '雙橡園4117');
      assert.equal(preserved?.zone, '單元二');

      const savedDevs = JSON.parse(
        fs.readFileSync(path.join(tmpDir, 'taichung-developers.json'), 'utf8'),
      );
      assert.deepEqual(savedDevs.local_developers, ['雙橡園開發', '惠宇建設', '兆國營建機構']);
      assert.ok(!savedDevs.local_developers.includes('國泰建設'));
      assert.ok(!savedDevs.local_developers.includes('海悅國際'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('deduplicates loadDeveloperRoster across local, multi-city, and sales agencies even past 180+ entries', () => {
    const local = Array.from({ length: 185 }, (_, i) => `台中測試建商${String(i + 1).padStart(3, '0')}建設`);
    local.push(' 台中測試建商001建設 ', '國泰建設', '信義代銷', '');
    const tmpDir = createTempSeedsDir(null, {
      local_developers: local,
      multi_city_developers: ['國泰建設', '遠雄建設', '國泰建設'],
      sales_agencies: ['信義代銷', '海悅國際', ' 海悅國際 '],
    });

    try {
      const roster = loadDeveloperRoster(tmpDir);
      assert.equal(roster.length, 189);

      const cathay = roster.find((r) => r.name === '國泰建設');
      const xinyi = roster.find((r) => r.name === '信義代銷');
      assert.equal(cathay?.role, 'multi_city_developer');
      assert.equal(xinyi?.role, 'sales_agency');

      const batch = buildTrackBQueries(roster, { cursor: 180, batchSize: 16 });
      assert.equal(batch.queries.length, 16);
      assert.equal(batch.nextCursor, 7);
      assert.equal(batch.totalEntries, 189);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports ZIP archives in sync-moi CLI (local --csv and remote --url) with strict Taichung filtering', async () => {
    const tmpDir = createTempSeedsDir(
      { description: 'seed', source: 'seed', projects: [] },
      { local_developers: ['惠宇建設'], multi_city_developers: ['國泰建設'], sales_agencies: [] },
    );

    const zipBuf = buildZipBuffer([
      {
        name: 'a_lvr_land_b.csv',
        content: '鄉鎮市區,建案名稱,土地位置建物門牌,起造人,編號\n大安區,台北誤入案,臺北市大安區仁愛路,台北建設,A1\n',
      },
      {
        name: 'b_lvr_land_b.csv',
        content:
          '\uFEFF鄉鎮市區,建案名稱,土地位置建物門牌,起造人,編號\n' +
          '梧棲區,海線悅築,臺中市梧棲區文化路100號,鴻山建築機構股份有限公司,B101\n' +
          '東勢區,山城秘境,臺中市東勢區豐勢路20號,弘昌泰建設有限公司,B102\n',
      },
    ]);

    const parsedZip = parseMoiBuffer(zipBuf, { filename: 'moi.zip' });
    assert.deepEqual(
      parsedZip.map((p) => p.project_name),
      ['海線悅築', '山城秘境'],
    );

    const zipPath = path.join(tmpDir, 'moi-season.zip');
    fs.writeFileSync(zipPath, zipBuf);

    const server = http.createServer((req, res) => {
      if (req.url === '/ok.zip') {
        res.writeHead(200, { 'Content-Type': 'application/zip' });
        res.end(zipBuf);
      } else {
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body>MOI Maintenance</body></html>');
      }
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    // Reserve and immediately release a port to test instant connection-refused fallback
    const deadServer = http.createServer();
    await new Promise((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
    const closedPort = deadServer.address().port;
    await new Promise((resolve) => deadServer.close(resolve));

    try {
      // Test local --csv with .zip file
      const localRes = await runSyncMoi(['--csv', zipPath, '--seeds-dir', tmpDir], {
        logger: { log() {}, warn() {}, error() {} },
      });
      assert.equal(localRes.exitCode, 0);
      assert.equal(localRes.addedProjectsCount, 2);
      assert.deepEqual(localRes.addedDevelopers, ['鴻山建築機構', '弘昌泰建設']);

      // Test remote --url serving ZIP over HTTP
      const remoteRes = await runSyncMoi(
        ['--url', `http://127.0.0.1:${port}/ok.zip`, '--seeds-dir', tmpDir, '--dry-run'],
        { logger: { log() {}, warn() {}, error() {} } },
      );
      assert.equal(remoteRes.exitCode, 0);
      assert.equal(remoteRes.parsedProjects, 2);
      assert.equal(remoteRes.addedProjectsCount, 0);

      // Test --optional graceful fallback on HTTP 503 via real subprocess execution
      const subRes = await execFileAsync(
        process.execPath,
        [
          'src/cli/sync-moi.js',
          '--optional',
          '--url',
          `http://127.0.0.1:${port}/down`,
          '--seeds-dir',
          tmpDir,
        ],
        { encoding: 'utf8' },
      );
      assert.match(subRes.stderr, /\[WARN\].*--optional/);

      // Test --optional graceful fallback on connection refused
      const deadRes = await runSyncMoi(
        ['--optional', '--timeout', '1000', '--url', `http://127.0.0.1:${closedPort}/unreachable`, '--seeds-dir', tmpDir],
        { logger: { log() {}, warn() {}, error() {} } },
      );
      assert.equal(deadRes.exitCode, 0);
      assert.equal(deadRes.skippedOptional, true);

      // Without --optional, remote failure must return exitCode 1
      const strictRes = await runSyncMoi(
        ['--url', `http://127.0.0.1:${port}/down`, '--seeds-dir', tmpDir],
        { logger: { log() {}, warn() {}, error() {} } },
      );
      assert.equal(strictRes.exitCode, 1);
    } finally {
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('verifies production data/seeds/taichung-developers.json has 180+ unique entries and valid Track B queries', () => {
    const roster = loadDeveloperRoster(path.resolve('data/seeds'));
    assert.ok(roster.length >= 180, `Expected >= 180 developers, got ${roster.length}`);
    const seen = new Set();
    for (const entry of roster) {
      const key = entry.name.toLowerCase();
      assert.ok(!seen.has(key), `Duplicate entry in roster: ${entry.name}`);
      seen.add(key);
      const q = deriveDeveloperSearchQuery(entry);
      assert.ok(q.length >= 2, `Invalid derived query for ${entry.name}: ${q}`);
    }
    assert.equal(
      deriveDeveloperSearchQuery({ name: '勝發建設', role: 'taichung_developer' }),
      '勝發建設',
    );
    assert.equal(
      deriveDeveloperSearchQuery({ name: '長安建設', role: 'taichung_developer' }),
      '長安建設',
    );
    assert.equal(
      deriveDeveloperSearchQuery({ name: '大樁建設', role: 'taichung_developer' }),
      '大樁',
    );
  });

  it('exports MOI_OPENDATA_URL string and supports process.env.MOI_OPENDATA_URL override via getMoiOpenDataUrl', () => {
    assert.equal(typeof MOI_OPENDATA_URL, 'string');
    assert.ok(MOI_OPENDATA_URL.includes('plvr.land.moi.gov.tw'));
    assert.equal(getMoiOpenDataUrl({}), MOI_OPENDATA_URL);
    assert.equal(
      getMoiOpenDataUrl({ MOI_OPENDATA_URL: '  https://example.test/moi.zip  ' }),
      'https://example.test/moi.zip',
    );

    const tmpDir = createTempSeedsDir();
    const prevOverride = process.env.MOI_OPENDATA_URL;
    const customUrl = 'https://example.test/custom-moi.zip';
    process.env.MOI_OPENDATA_URL = customUrl;
    try {
      syncMoiProjectsToSeeds({
        seedsDir: tmpDir,
        projects: [{ project_name: '測試預售案', district: '北屯區', developer: '測試建設' }],
      });
      const savedMoi = JSON.parse(
        fs.readFileSync(path.join(tmpDir, 'moi-taichung-presale.json'), 'utf8'),
      );
      assert.equal(savedMoi.source, customUrl);

      const trackA = buildTrackAQueries(
        [{ project_name: '測試預售案', district: '北屯區' }],
        { pages: {} },
      );
      assert.equal(trackA.referenceUrl, customUrl);
    } finally {
      if (prevOverride === undefined) {
        delete process.env.MOI_OPENDATA_URL;
      } else {
        process.env.MOI_OPENDATA_URL = prevOverride;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

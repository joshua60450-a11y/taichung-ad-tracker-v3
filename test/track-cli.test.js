import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  learnDeveloperToRoster,
  loadDeveloperRoster,
} from '../src/discovery/track-b-developers.js';
import { processPendingQueue } from '../src/pipeline/audit-queue.js';
import { StateStore } from '../src/pipeline/state-store.js';
import { MediaStore } from '../src/storage/media-store.js';
import {
  checkActiveScheduleLocks,
  defaultGitPush,
  parseTrackCliArgs,
  printTrackHelp,
  runTrackCommand,
} from '../src/cli/track.js';

function makeTempWorkspace({ withSeeds = true } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-track-cli-'));
  const paths = {
    dataDir: path.join(tmpDir, 'data'),
    seedsDir: path.join(tmpDir, 'data', 'seeds'),
    pagesFile: path.join(tmpDir, 'data', 'pages.json'),
    pendingFile: path.join(tmpDir, 'data', 'pending.json'),
    rejectedAdsFile: path.join(tmpDir, 'data', 'rejected-ads.json'),
    discoveryStateFile: path.join(tmpDir, 'data', 'discovery-state.json'),
    cacheMediaDir: path.join(tmpDir, '.cache', 'media'),
    webDir: path.join(tmpDir, 'web'),
    webDataDir: path.join(tmpDir, 'web', 'data'),
    webAdsFile: path.join(tmpDir, 'web', 'data', 'ads.json'),
    webMetaFile: path.join(tmpDir, 'web', 'data', 'meta.json'),
    webMediaDir: path.join(tmpDir, 'web', 'media'),
  };

  if (withSeeds) {
    fs.mkdirSync(paths.seedsDir, { recursive: true });
    fs.writeFileSync(
      path.join(paths.seedsDir, 'taichung-developers.json'),
      JSON.stringify(
        {
          description: 'Test developer roster',
          local_developers: ['惠宇建設'],
          multi_city_developers: ['ABC建設'],
          sales_agencies: ['信義代銷'],
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  const config = {
    rootDir: tmpDir,
    paths,
    gemini: {
      apiKey: '',
      apiKeys: [],
      primaryModel: 'gemini-3.5-flash-lite',
      fallbackModel: 'gemini-3.1-flash-lite',
      maxPerRun: 50,
      delayMs: 0,
      drainAllOnSchedule: true,
      drainMaxLoops: 5,
      quotaCooldownMs: 0,
    },
    r2: { enabled: false },
    crawler: {
      headless: true,
      pageCountry: 'ALL',
      maxScrolls: 20,
      scrollWaitMs: 500,
      blockHeavyAssets: true,
      rateLimitCooldownMs: 0,
      concurrency: 1,
      dormantIntervalHours: 24,
      fbAuth: { mode: 'gated_only', storageStatePath: path.join(tmpDir, '.cache', 'fb.json') },
    },
  };

  return { tmpDir, paths, config };
}

describe('Zero-dep Direction 5: Track B Auto-Learning & One-Command npm run track', () => {
  it('learnDeveloperToRoster validates, categorizes, deduplicates case-insensitively, and respects requireExistingFile', () => {
    const { tmpDir: emptyDir } = makeTempWorkspace({ withSeeds: false });
    const missingRes = learnDeveloperToRoster(path.join(emptyDir, 'data', 'seeds'), '青雲建設', {
      requireExistingFile: true,
    });
    assert.deepEqual(missingRes, { added: false, reason: 'roster_missing' });
    assert.equal(
      fs.existsSync(path.join(emptyDir, 'data', 'seeds', 'taichung-developers.json')),
      false,
    );
    fs.rmSync(emptyDir, { recursive: true, force: true });

    const { tmpDir, paths } = makeTempWorkspace({ withSeeds: true });
    const rosterPath = path.join(paths.seedsDir, 'taichung-developers.json');

    // Adds local builder & normalizes NFKC whitespace
    const res1 = learnDeveloperToRoster(paths.seedsDir, '  新銳建設  ');
    assert.equal(res1.added, true);
    assert.equal(res1.developer, '新銳建設');
    assert.equal(res1.bucket, 'local_developers');
    assert.equal(res1.total, 4);

    // Categorizes sales_agencies automatically for 代銷/廣告/行銷
    const resAgency = learnDeveloperToRoster(paths.seedsDir, '星辰廣告');
    assert.equal(resAgency.added, true);
    assert.equal(resAgency.bucket, 'sales_agencies');
    assert.equal(resAgency.total, 5);

    const resMarketing = learnDeveloperToRoster(paths.seedsDir, '晨曦行銷');
    assert.equal(resMarketing.added, true);
    assert.equal(resMarketing.bucket, 'sales_agencies');
    assert.equal(resMarketing.total, 6);

    // Explicit valid bucket override
    const resMulti = learnDeveloperToRoster(paths.seedsDir, '遠方建設', {
      bucket: 'multi_city_developers',
    });
    assert.equal(resMulti.added, true);
    assert.equal(resMulti.bucket, 'multi_city_developers');
    assert.equal(resMulti.total, 7);

    // Case-insensitive deduplication across all 3 buckets
    const dupRes = learnDeveloperToRoster(paths.seedsDir, 'abc建設');
    assert.equal(dupRes.added, false);
    assert.equal(dupRes.reason, 'duplicate');
    assert.equal(dupRes.developer, 'abc建設');

    const dupAgency = learnDeveloperToRoster(paths.seedsDir, '信義代銷');
    assert.equal(dupAgency.added, false);
    assert.equal(dupAgency.reason, 'duplicate');

    // Rejects empty, noise, invalid length, non-builders, and missing strict suffix
    assert.equal(learnDeveloperToRoster(paths.seedsDir, '   ').added, false);
    for (const noise of ['無', '未知', '不詳', '自建', '個人', '自然人', '地主', '待查', '暫無', '無資料', 'NA', 'n/a', '---']) {
      assert.equal(
        learnDeveloperToRoster(paths.seedsDir, noise, { strictSuffix: false }).added,
        false,
        `Expected noise "${noise}" to be rejected`,
      );
    }
    for (const nonBuilder of ['富邦銀行', '安信建築經理', '台灣建經', '永慶房屋仲介', '美家室內設計', '好室裝潢', '好喝咖啡']) {
      assert.equal(
        learnDeveloperToRoster(paths.seedsDir, nonBuilder, { strictSuffix: false }).added,
        false,
        `Expected non-builder "${nonBuilder}" to be rejected`,
      );
    }
    assert.equal(learnDeveloperToRoster(paths.seedsDir, '建', { strictSuffix: false }).added, false);
    assert.equal(
      learnDeveloperToRoster(paths.seedsDir, '超長名稱'.repeat(7) + '建設').added,
      false,
    );

    // strictSuffix: true rejects missing suffix; strictSuffix: false allows it
    const noSuffixStrict = learnDeveloperToRoster(paths.seedsDir, '甲山林', { strictSuffix: true });
    assert.equal(noSuffixStrict.added, false);
    assert.equal(noSuffixStrict.reason, 'missing_suffix');

    const noSuffixRelaxed = learnDeveloperToRoster(paths.seedsDir, '甲山林', {
      strictSuffix: false,
    });
    assert.equal(noSuffixRelaxed.added, true);
    assert.equal(noSuffixRelaxed.bucket, 'multi_city_developers');

    const rosterData = JSON.parse(fs.readFileSync(rosterPath, 'utf8'));
    assert.ok(rosterData.local_developers.includes('新銳建設'));
    assert.ok(rosterData.multi_city_developers.includes('甲山林'));
    assert.ok(rosterData.sales_agencies.includes('星辰廣告'));
    assert.ok(rosterData.sales_agencies.includes('晨曦行銷'));
    assert.ok(rosterData.multi_city_developers.includes('遠方建設'));

    const loaded = loadDeveloperRoster(paths.seedsDir);
    assert.ok(loaded.some((e) => e.name === '新銳建設' && e.role === 'taichung_developer'));
    assert.ok(loaded.some((e) => e.name === '星辰廣告' && e.role === 'sales_agency'));

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('processPendingQueue auto-learns approved Gemini ad developers into temp taichung-developers.json without altering stats keys', async () => {
    const { tmpDir, paths } = makeTempWorkspace({ withSeeds: true });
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

    stateStore.savePending({
      items: {
        ad_1: {
          ad_archive_id: 'ad_1',
          page_id: '10001',
          page_name: '青雲建設新案',
          body: '台中市北屯區十四期重劃區新建案 2-3房 04-2422-1234',
          queued_at: '2026-12-16T10:00:01+08:00',
        },
        ad_2: {
          ad_archive_id: 'ad_2',
          page_id: '10002',
          page_name: '海景行銷台中新案',
          body: '台中市西屯區水湳經貿園區 3房 04-2255-5678',
          queued_at: '2026-12-16T10:00:02+08:00',
        },
        ad_3: {
          ad_archive_id: 'ad_3',
          page_id: '10003',
          page_name: '神秘建案粉專',
          body: '台中市南屯區十三期重劃區全新公開 04-2380-0000',
          queued_at: '2026-12-16T10:00:03+08:00',
        },
      },
    });

    const devByAd = {
      ad_1: '青雲建設',
      ad_2: '海景行銷',
      ad_3: '未知',
    };

    const logs = [];
    const logger = {
      log: (msg) => logs.push(String(msg)),
      warn: () => {},
      error: () => {},
    };

    const stats = await processPendingQueue({
      stateStore,
      mediaStore,
      auditor: {
        auditAd: async (ad) => ({
          is_taichung_new_project: true,
          reject_reason: '',
          project_name: ad.page_name,
          developer: devByAd[ad.ad_archive_id],
          district: '北屯區',
          zone: '十四期重劃區',
          primary_appeal: '商圈機能',
          secondary_appeals: [],
          room_types: ['2房', '3房'],
          price_highlight: '',
          cta_type: '預約賞屋',
          ai_summary: '台中新建案廣告。',
          gemini_audited: true,
          gemini_model: 'gemini-3.5-flash-lite',
        }),
      },
      delayMs: 0,
      logger,
    });

    assert.deepEqual(Object.keys(stats).sort(), [
      'approved',
      'attempted',
      'deferredQuota',
      'errors',
      'prefilterCleaned',
      'quotaHit',
      'rejected',
      'spamPageSkipped',
    ]);
    assert.equal(stats.approved, 3);

    const roster = JSON.parse(
      fs.readFileSync(path.join(paths.seedsDir, 'taichung-developers.json'), 'utf8'),
    );
    assert.ok(roster.local_developers.includes('青雲建設'));
    assert.ok(roster.sales_agencies.includes('海景行銷'));
    assert.equal(roster.local_developers.includes('未知'), false);
    assert.ok(
      logs.some((line) => line.includes('[Auto-Learn] Learned new developer "青雲建設" -> local_developers')),
    );
    assert.ok(
      logs.some((line) => line.includes('[Auto-Learn] Learned new developer "海景行銷" -> sales_agencies')),
    );

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parseTrackCliArgs parses positional input, --flag value, and --flag=value variants', () => {
    const parsedA = parseTrackCliArgs([
      'https://www.facebook.com/profile.php?id=61551234567890',
      '--category',
      'multi_city_developer',
      '--name',
      '華固建設',
      '--project',
      '華固頂匯',
      '--developer',
      '華固建設',
      '--district',
      '北屯區',
      '--zone',
      '十四期重劃區',
      '--notes',
      '高關注案場',
      '--requires-auth',
      '--no-crawl',
      '--push',
    ]);
    assert.equal(parsedA.input, 'https://www.facebook.com/profile.php?id=61551234567890');
    assert.equal(parsedA.category, 'multi_city_developer');
    assert.equal(parsedA.page_name, '華固建設');
    assert.equal(parsedA.project_name, '華固頂匯');
    assert.equal(parsedA.developer, '華固建設');
    assert.equal(parsedA.district, '北屯區');
    assert.equal(parsedA.zone, '十四期重劃區');
    assert.equal(parsedA.notes, '高關注案場');
    assert.equal(parsedA.requires_auth, true);
    assert.equal(parsedA.noCrawl, true);
    assert.equal(parsedA.push, true);
    assert.equal(parsedA.help, false);

    const parsedB = parseTrackCliArgs([
      '--category=taichung_project',
      '--name=誠邑築新案',
      '--project=誠邑築・嶼森',
      '--developer=誠邑築',
      '--district=西區',
      '--zone=美術館特區',
      '--notes=url=ok',
      '--no-requires-auth',
      '--no-push',
      'https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=TW&view_all_page_id=108372615294012',
    ]);
    assert.equal(
      parsedB.input,
      'https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=TW&view_all_page_id=108372615294012',
    );
    assert.equal(parsedB.category, 'taichung_project');
    assert.equal(parsedB.page_name, '誠邑築新案');
    assert.equal(parsedB.project_name, '誠邑築・嶼森');
    assert.equal(parsedB.developer, '誠邑築');
    assert.equal(parsedB.district, '西區');
    assert.equal(parsedB.zone, '美術館特區');
    assert.equal(parsedB.notes, 'url=ok');
    assert.equal(parsedB.requires_auth, false);
    assert.equal(parsedB.noCrawl, false);
    assert.equal(parsedB.push, false);

    const defaults = parseTrackCliArgs(['108372615294012']);
    assert.equal(defaults.category, null);
    assert.equal(defaults.force, false);
    assert.equal(defaults.noCrawl, false);
    assert.equal(defaults.push, undefined);
    assert.equal(defaults.requires_auth, undefined);

    const forced = parseTrackCliArgs(['108372615294012', '--force']);
    assert.equal(forced.force, true);
  });

  it('runTrackCommand runs resolve -> upsert -> auto-learn -> pipeline -> git push with mocked dependencies', async () => {
    const { tmpDir, paths, config } = makeTempWorkspace({ withSeeds: true });
    const logs = [];
    const logger = { log: (m) => logs.push(String(m)), warn: () => {}, error: () => {} };

    const pipelineCalls = [];
    const pushCalls = [];

    const result = await runTrackCommand(
      parseTrackCliArgs([
        'https://www.facebook.com/profile.php?id=61551234567890',
        '--project',
        '誠邑築・嶼森',
        '--developer',
        '誠邑築',
        '--district',
        '西區',
        '--zone',
        '美術館特區',
        '--requires-auth',
        '--push',
      ]),
      {
        config,
        logger,
        resolvePageIdImpl: async (input, opts) => {
          assert.equal(opts.playwrightFallback, true);
          assert.ok(input.includes('61551234567890'));
          return {
            pageId: '108372615294012',
            pageName: '誠邑築・嶼森 官方粉專',
            convertedFromProfileId: '61551234567890',
            source: 'html:delegate_page_id',
          };
        },
        runPipelineImpl: async (cfg, opts) => {
          pipelineCalls.push({ cfg, opts });
          return {
            summary: { pages_crawled: 1, gemini_audit: { approved: 2 } },
            meta: { version: '3.0.0', counts: { total_ads: 2 } },
          };
        },
        gitPushImpl: async (payload) => {
          pushCalls.push(payload);
          return { pushed: true, branch: 'main' };
        },
      },
    );

    assert.equal(result.record.page_id, '108372615294012');
    assert.equal(result.record.page_name, '誠邑築・嶼森 官方粉專');
    assert.equal(result.record.category, 'taichung_project');
    assert.equal(result.record.project_name, '誠邑築・嶼森');
    assert.equal(result.record.developer, '誠邑築');
    assert.equal(result.record.district, '西區');
    assert.equal(result.record.requires_auth, true);
    assert.equal(result.record.discovered_via, 'track_d_manual');
    assert.equal(result.record.converted_from_profile_id, '61551234567890');

    // Developer without strict suffix (誠邑築) is still learned via track CLI
    assert.equal(result.learnedDeveloper.added, true);
    assert.equal(result.learnedDeveloper.developer, '誠邑築');
    const roster = JSON.parse(
      fs.readFileSync(path.join(paths.seedsDir, 'taichung-developers.json'), 'utf8'),
    );
    assert.ok(roster.local_developers.includes('誠邑築'));

    // Pipeline targeted only the resolved page with drainAll: true
    assert.equal(pipelineCalls.length, 1);
    assert.deepEqual(pipelineCalls[0].opts.onlyPageIds, ['108372615294012']);
    assert.equal(pipelineCalls[0].opts.drainAll, true);

    // Git push invoked
    assert.equal(pushCalls.length, 1);
    assert.equal(pushCalls[0].pageId, '108372615294012');
    assert.equal(result.pushResult.pushed, true);

    // Pages file persisted
    const savedPages = JSON.parse(fs.readFileSync(paths.pagesFile, 'utf8'));
    assert.equal(savedPages.pages['108372615294012'].project_name, '誠邑築・嶼森');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runTrackCommand supports --no-crawl meta refresh, --no-push override of AUTO_GIT_PUSH, and input/category/district validation', async () => {
    const { tmpDir, paths, config } = makeTempWorkspace({ withSeeds: false });
    const logger = { log: () => {}, warn: () => {}, error: () => {} };

    let pipelineRan = false;
    let pushRan = false;
    const prevAutoPush = process.env.AUTO_GIT_PUSH;
    process.env.AUTO_GIT_PUSH = 'true';

    try {
      const noCrawlRes = await runTrackCommand(
        parseTrackCliArgs([
          '108372615294099',
          '--name',
          '測試建案粉專',
          '--no-crawl',
          '--no-push',
        ]),
        {
          config,
          logger,
          resolvePageIdImpl: async (id) => ({
            pageId: id,
            pageName: null,
            convertedFromProfileId: null,
            source: 'direct',
          }),
          runPipelineImpl: async () => {
            pipelineRan = true;
            return {};
          },
          gitPushImpl: async () => {
            pushRan = true;
            return { pushed: true };
          },
        },
      );

      assert.equal(pipelineRan, false);
      assert.equal(pushRan, false);
      assert.equal(noCrawlRes.pushResult.pushed, false);
      assert.ok(fs.existsSync(paths.webMetaFile), 'Expected web/data/meta.json to be written');
      const meta = JSON.parse(fs.readFileSync(paths.webMetaFile, 'utf8'));
      assert.equal(meta.counts.pages.taichung_project, 1);
      assert.equal(meta.counts.pages.total_tracked, 1);

      // With AUTO_GIT_PUSH=true and no --no-push flag, gitPushImpl IS called
      const autoPushRes = await runTrackCommand(
        parseTrackCliArgs(['108372615294099', '--no-crawl']),
        {
          config,
          logger,
          resolvePageIdImpl: async (id) => ({
            pageId: id,
            pageName: null,
            convertedFromProfileId: null,
            source: 'direct',
          }),
          gitPushImpl: async () => {
            pushRan = true;
            return { pushed: true, branch: 'main' };
          },
        },
      );
      assert.equal(pushRan, true);
      assert.equal(autoPushRes.pushResult.pushed, true);

      // Validation checks
      await assert.rejects(
        () => runTrackCommand({ input: '' }, { config, logger }),
        /請提供粉專/,
      );
      await assert.rejects(
        () =>
          runTrackCommand(
            { input: '123456', category: 'bad_category' },
            { config, logger },
          ),
        /無效的 --category/,
      );
      await assert.rejects(
        () =>
          runTrackCommand(
            { input: '123456', district: '板橋區' },
            { config, logger },
          ),
        /無效的台中行政區 --district/,
      );
    } finally {
      if (prevAutoPush === undefined) {
        delete process.env.AUTO_GIT_PUSH;
      } else {
        process.env.AUTO_GIT_PUSH = prevAutoPush;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('node src/cli/track.js --help runs cleanly with zero playwright dependency', () => {
    const out = [];
    printTrackHelp({ log: (msg) => out.push(msg) });
    assert.ok(out.join('\n').includes('npm run track'));

    const stdout = execFileSync(process.execPath, ['src/cli/track.js', '--help'], {
      encoding: 'utf8',
    });
    assert.ok(stdout.includes('npm run track'));
    assert.ok(stdout.includes('--no-crawl'));
    assert.ok(stdout.includes('--force'));
    assert.ok(stdout.includes('--push'));
    assert.ok(stdout.includes('--developer'));
  });

  it('preserves existing category, converted_from_profile_id, resolved_source, discovered_via and routes multi_city_developer to multi_city_developers bucket', async () => {
    const { tmpDir, paths, config } = makeTempWorkspace({ withSeeds: true });
    const stateStore = new StateStore(paths);
    const logger = { log: () => {}, warn: () => {}, error: () => {} };

    try {
      stateStore.savePages({
        pages: {
          '20001': {
            page_id: '20001',
            page_name: '遠方建案',
            category: 'multi_city_developer',
            project_name: '遠方一號',
            developer: '舊建商',
            district: '西屯區',
            converted_from_profile_id: '61550001',
            resolved_source: 'html:delegate_page_id',
            discovered_via: 'track_b_developers',
          },
          '20002': {
            page_id: '20002',
            page_name: '誤入咖啡廳',
            category: 'rejected',
            discovered_via: 'track_c_geo',
          },
        },
      });

      const multiRes = await runTrackCommand(
        parseTrackCliArgs(['20001', '--developer', '宏盛建設', '--no-crawl', '--no-push']),
        {
          config,
          logger,
          resolvePageIdImpl: async () => ({
            pageId: '20001',
            pageName: null,
            convertedFromProfileId: null,
            source: null,
          }),
        },
      );
      assert.equal(multiRes.record.category, 'multi_city_developer');
      assert.equal(multiRes.record.converted_from_profile_id, '61550001');
      assert.equal(multiRes.record.resolved_source, 'html:delegate_page_id');
      assert.equal(multiRes.record.discovered_via, 'track_b_developers');
      assert.equal(multiRes.learnedDeveloper.added, true);
      assert.equal(multiRes.learnedDeveloper.bucket, 'multi_city_developers');

      const roster = JSON.parse(
        fs.readFileSync(path.join(paths.seedsDir, 'taichung-developers.json'), 'utf8'),
      );
      assert.ok(roster.multi_city_developers.includes('宏盛建設'));
      assert.equal(roster.local_developers.includes('宏盛建設'), false);

      const rejRes = await runTrackCommand(
        parseTrackCliArgs(['20002', '--notes', '維持排除', '--no-crawl', '--no-push']),
        {
          config,
          logger,
          resolvePageIdImpl: async () => ({
            pageId: '20002',
            pageName: null,
            convertedFromProfileId: null,
            source: 'direct',
          }),
        },
      );
      assert.equal(rejRes.record.category, 'rejected');
      assert.equal(rejRes.record.discovered_via, 'track_c_geo');
      assert.equal(rejRes.record.resolved_source, 'direct');

      const overrideRes = await runTrackCommand(
        parseTrackCliArgs(['20001', '--category', 'taichung_project', '--no-crawl', '--no-push']),
        {
          config,
          logger,
          resolvePageIdImpl: async () => ({
            pageId: '20001',
            pageName: null,
            convertedFromProfileId: null,
            source: null,
          }),
        },
      );
      assert.equal(overrideRes.record.category, 'taichung_project');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('checkActiveScheduleLocks detects live/EPERM locks, ignores stale ESRCH/invalid PIDs, and blocks runTrackCommand unless --force', async () => {
    const { tmpDir, paths, config } = makeTempWorkspace({ withSeeds: false });
    const cacheDir = path.dirname(paths.cacheMediaDir);
    fs.mkdirSync(cacheDir, { recursive: true });
    const dummyProc = spawn('sleep', ['15'], { stdio: 'ignore' });
    const warnings = [];
    const logger = { log: () => {}, warn: (m) => warnings.push(String(m)), error: () => {} };

    try {
      // Stale / invalid PIDs are ignored
      fs.writeFileSync(path.join(cacheDir, 'auditor.pid'), '99999999\n', 'utf8');
      fs.writeFileSync(path.join(cacheDir, 'healer.pid'), '0\n', 'utf8');
      assert.deepEqual(checkActiveScheduleLocks(cacheDir), []);

      // EPERM is treated as alive
      fs.writeFileSync(path.join(cacheDir, 'healer.pid'), '4242\n', 'utf8');
      const epermLocks = checkActiveScheduleLocks(cacheDir, {
        killFn: (pid) => {
          if (pid === 4242) {
            const err = new Error('operation not permitted');
            err.code = 'EPERM';
            throw err;
          }
          const err = new Error('no such process');
          err.code = 'ESRCH';
          throw err;
        },
      });
      assert.equal(epermLocks.length, 1);
      assert.equal(epermLocks[0].file, 'healer.pid');
      assert.equal(epermLocks[0].pid, 4242);

      // Real live crawler.pid blocks runTrackCommand before modifying state or pushing git
      fs.unlinkSync(path.join(cacheDir, 'healer.pid'));
      fs.writeFileSync(path.join(cacheDir, 'crawler.pid'), `${dummyProc.pid}\n`, 'utf8');
      let resolveCalled = false;
      let pushCalled = false;

      await assert.rejects(
        () =>
          runTrackCommand(parseTrackCliArgs(['108372615294088', '--no-crawl', '--push']), {
            config,
            logger,
            resolvePageIdImpl: async () => {
              resolveCalled = true;
              return { pageId: '108372615294088', source: 'direct' };
            },
            gitPushImpl: async () => {
              pushCalled = true;
              return { pushed: true };
            },
          }),
        (err) => err.message.includes('全量爬蟲排程') && err.message.includes('--force'),
      );
      assert.equal(resolveCalled, false);
      assert.equal(pushCalled, false);
      assert.equal(fs.existsSync(paths.pagesFile), false);

      // --force overrides lock check and logs warning
      const res = await runTrackCommand(
        parseTrackCliArgs(['108372615294088', '--no-crawl', '--no-push', '--force']),
        {
          config,
          logger,
          resolvePageIdImpl: async () => ({ pageId: '108372615294088', source: 'direct' }),
        },
      );
      assert.equal(res.record.page_id, '108372615294088');
      assert.ok(warnings.some((w) => w.includes('--force')));
    } finally {
      dummyProc.kill('SIGKILL');
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('defaultGitPush sets HTTP timeout env, uses git pull --rebase -X theirs, falls back to gh credential helper, and preserves local hunks on rebase conflict', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-track-git-'));
    const binDir = path.join(tmpDir, 'bin');
    const repoDir = path.join(tmpDir, 'repo');
    const bareDir = path.join(tmpDir, 'origin.git');
    const cloneDir = path.join(tmpDir, 'clone');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'data', 'pages.json'), '{}', 'utf8');

    const prevPath = process.env.PATH;
    const prevBranch = process.env.GIT_BRANCH;
    const stubGhPath = path.join(binDir, 'gh');
    fs.writeFileSync(stubGhPath, '#!/usr/bin/env bash\nexit 0\n', 'utf8');
    fs.chmodSync(stubGhPath, 0o755);

    try {
      // 1. Verify gitEnv timeouts, -X theirs, and gh credential fallback via execFileSyncImpl
      process.env.PATH = `${binDir}:${prevPath || ''}`;
      process.env.GIT_BRANCH = 'main';
      const calls = [];
      let plainPushFailed = false;

      const mockRes = await defaultGitPush({
        config: { rootDir: repoDir },
        record: { page_id: '12345', project_name: '測試建案' },
        logger: { log: () => {}, warn: () => {}, error: () => {} },
        execFileSyncImpl: (cmd, args, options) => {
          calls.push({ cmd, args, env: options?.env });
          if (args[0] === 'status') return ' M data/pages.json\n';
          if (args[0] === 'diff') return 'data/pages.json\n';
          if (args[0] === 'push' && args[1] === 'origin') {
            plainPushFailed = true;
            throw new Error('Authentication failed');
          }
          return '';
        },
      });

      assert.equal(mockRes.pushed, true);
      assert.equal(plainPushFailed, true);
      const pullCall = calls.find((c) => c.args[0] === 'pull');
      assert.deepEqual(pullCall.args, ['pull', '--rebase', '--autostash', '-X', 'theirs', 'origin', 'main']);
      assert.equal(pullCall.env.GIT_TERMINAL_PROMPT, '0');
      assert.equal(pullCall.env.GIT_HTTP_LOW_SPEED_LIMIT, '1000');
      assert.equal(pullCall.env.GIT_HTTP_LOW_SPEED_TIME, '30');

      const fallbackPush = calls.find((c) => c.args[0] === '-c' && c.args.includes('push'));
      assert.ok(fallbackPush, 'Expected gh auth git-credential fallback push');
      assert.equal(fallbackPush.args[1], `credential.helper=!${stubGhPath} auth git-credential`);

      // 2. Real local bare remote rebase conflict: -X theirs must keep local hunk
      delete process.env.GIT_BRANCH;
      execFileSync('git', ['init', '--bare', '-b', 'main', bareDir], { stdio: 'pipe' });
      execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'Test Bot'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'bot@example.test'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['remote', 'add', 'origin', bareDir], { cwd: repoDir, stdio: 'pipe' });
      fs.writeFileSync(path.join(repoDir, 'data', 'pages.json'), '{\n  "v": "base"\n}\n', 'utf8');
      execFileSync('git', ['add', 'data/pages.json'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'base'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repoDir, stdio: 'pipe' });

      // Divergent remote commit edits the same line
      execFileSync('git', ['clone', bareDir, cloneDir], { stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'Remote Bot'], { cwd: cloneDir, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'remote@example.test'], { cwd: cloneDir, stdio: 'pipe' });
      fs.writeFileSync(path.join(cloneDir, 'data', 'pages.json'), '{\n  "v": "remote"\n}\n', 'utf8');
      execFileSync('git', ['add', 'data/pages.json'], { cwd: cloneDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'remote edit'], { cwd: cloneDir, stdio: 'pipe' });
      execFileSync('git', ['push', 'origin', 'main'], { cwd: cloneDir, stdio: 'pipe' });

      // Local dirty change edits the same line; defaultGitPush must keep local hunk on rebase
      fs.writeFileSync(path.join(repoDir, 'data', 'pages.json'), '{\n  "v": "local"\n}\n', 'utf8');
      const realRes = await defaultGitPush({
        config: { rootDir: repoDir },
        record: { page_id: '99999', project_name: '衝突測試' },
        logger: { log: () => {}, warn: () => {}, error: () => {} },
      });
      assert.equal(realRes.pushed, true);
      const mergedContent = fs.readFileSync(path.join(repoDir, 'data', 'pages.json'), 'utf8');
      assert.equal(mergedContent, '{\n  "v": "local"\n}\n');
      const remoteContent = execFileSync('git', ['show', 'main:data/pages.json'], {
        cwd: bareDir,
        encoding: 'utf8',
      });
      assert.equal(remoteContent, '{\n  "v": "local"\n}\n');
    } finally {
      process.env.PATH = prevPath;
      if (prevBranch === undefined) {
        delete process.env.GIT_BRANCH;
      } else {
        process.env.GIT_BRANCH = prevBranch;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
    assert.equal(noSuffixRelaxed.bucket, 'local_developers');

    const rosterData = JSON.parse(fs.readFileSync(rosterPath, 'utf8'));
    assert.ok(rosterData.local_developers.includes('新銳建設'));
    assert.ok(rosterData.local_developers.includes('甲山林'));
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
    assert.equal(defaults.category, 'taichung_project');
    assert.equal(defaults.noCrawl, false);
    assert.equal(defaults.push, undefined);
    assert.equal(defaults.requires_auth, undefined);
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
    assert.ok(stdout.includes('--push'));
    assert.ok(stdout.includes('--developer'));
  });
});

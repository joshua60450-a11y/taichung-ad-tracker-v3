import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCliArgs } from '../src/cli/crawl.js';
import { ROOT_DIR, getConfig } from '../src/config/env.js';
import {
  isDormantPageEligibleForSkip,
  runLayer1PagePool,
  runPipeline,
  sortLayer1Pages,
} from '../src/pipeline/run-pipeline.js';
import { StateStore } from '../src/pipeline/state-store.js';

function assertWellFormedXml(xmlText, label) {
  assert.match(xmlText, /^<\?xml version="1\.0" encoding="UTF-8"\?>/, `${label}: missing XML declaration`);
  assert.match(xmlText, /<!DOCTYPE plist PUBLIC /, `${label}: missing plist DOCTYPE`);

  const stripped = xmlText
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  const stack = [];
  const tagRe = /<(\/?)([A-Za-z_][A-Za-z0-9_.-]*)(?:\s[^>]*)?(\/?)>/g;
  let match;
  let tagCount = 0;

  while ((match = tagRe.exec(stripped)) !== null) {
    tagCount += 1;
    const isClosing = match[1] === '/';
    const tagName = match[2];
    const isSelfClosing = match[3] === '/';

    if (isClosing && isSelfClosing) {
      assert.fail(`${label}: invalid tag </${tagName}/>`);
    } else if (isSelfClosing) {
      continue;
    } else if (!isClosing) {
      stack.push(tagName);
    } else {
      const opened = stack.pop();
      assert.equal(opened, tagName, `${label}: mismatched closing tag </${tagName}> (expected </${opened}>)`);
    }
  }

  assert.ok(tagCount > 0, `${label}: expected XML tags`);
  assert.deepEqual(stack, [], `${label}: unclosed XML tags remain: ${stack.join(', ')}`);
}

describe('macOS launchd Schedule Scripts & Background Environment Hardening', () => {
  const scripts = [
    'scripts/install-launchd.sh',
    'scripts/run-scheduled.sh',
    'scripts/run-catchup.sh',
    'scripts/status-launchd.sh',
    'scripts/uninstall-launchd.sh',
  ];

  for (const relPath of scripts) {
    it(`passes bash -n syntax validation: ${relPath}`, () => {
      const absPath = path.join(ROOT_DIR, relPath);
      assert.ok(fs.existsSync(absPath), `Missing script: ${relPath}`);
      execFileSync('bash', ['-n', absPath]);
    });
  }

  it('sets AUTO_GIT_PUSH=true, GIT_BRANCH=main, and new concurrency/dormant/drain defaults in .env.example & getConfig()', () => {
    const envExample = fs.readFileSync(path.join(ROOT_DIR, '.env.example'), 'utf8');
    assert.match(envExample, /^AUTO_GIT_PUSH=true$/m);
    assert.match(envExample, /^GIT_BRANCH=main$/m);
    assert.match(envExample, /^AUTO_SYNC_MOI=true$/m);
    assert.match(envExample, /^MOI_SYNC_INTERVAL_DAYS=7$/m);
    assert.match(envExample, /^CRAWLER_CONCURRENCY=2$/m);
    assert.match(envExample, /^CRAWLER_DORMANT_INTERVAL_HOURS=24$/m);
    assert.match(envExample, /^DISCOVERY_TRACK_B_BATCH=24$/m);
    assert.match(envExample, /^DISCOVERY_TRACK_C_BATCH=24$/m);
    assert.match(envExample, /^GEMINI_DRAIN_ALL_ON_SCHEDULE=true$/m);
    assert.match(envExample, /^GEMINI_DRAIN_MAX_LOOPS=15$/m);
    assert.match(envExample, /^GEMINI_QUOTA_COOLDOWN_MS=65000$/m);
    assert.match(envExample, /^DISCOVERY_AUTH_PROBE_MOI=true$/m);

    const defCfg = getConfig({});
    assert.equal(defCfg.crawler.concurrency, 2);
    assert.equal(defCfg.crawler.dormantIntervalHours, 24);
    assert.equal(defCfg.gemini.drainAllOnSchedule, true);
    assert.equal(defCfg.gemini.drainMaxLoops, 15);
    assert.equal(defCfg.gemini.quotaCooldownMs, 65000);
    assert.equal(defCfg.discovery.trackBBatch, 24);
    assert.equal(defCfg.discovery.trackCBatch, 24);
    assert.equal(defCfg.discovery.authProbeMoi, true);

    // Clamping & overrides
    assert.equal(getConfig({ CRAWLER_CONCURRENCY: '0' }).crawler.concurrency, 1);
    assert.equal(getConfig({ CRAWLER_CONCURRENCY: '9' }).crawler.concurrency, 3);
    assert.equal(getConfig({ CRAWLER_CONCURRENCY: '3' }).crawler.concurrency, 3);
    assert.equal(
      getConfig({
        CRAWLER_DORMANT_INTERVAL_HOURS: '0',
        GEMINI_DRAIN_ALL_ON_SCHEDULE: 'false',
        GEMINI_DRAIN_MAX_LOOPS: '25',
        GEMINI_QUOTA_COOLDOWN_MS: '0',
        DISCOVERY_AUTH_PROBE_MOI: 'false',
      }).crawler.dormantIntervalHours,
      0,
    );
    const customCfg = getConfig({
      GEMINI_DRAIN_ALL_ON_SCHEDULE: 'false',
      GEMINI_DRAIN_MAX_LOOPS: '25',
      GEMINI_QUOTA_COOLDOWN_MS: '0',
      DISCOVERY_AUTH_PROBE_MOI: 'false',
    });
    assert.equal(customCfg.gemini.drainAllOnSchedule, false);
    assert.equal(customCfg.gemini.drainMaxLoops, 25);
    assert.equal(customCfg.gemini.quotaCooldownMs, 0);
    assert.equal(customCfg.discovery.authProbeMoi, false);
  });

  it('validates all three plist templates as well-formed XML with expected schedules and environment keys', () => {
    const mainPlistPath = path.join(ROOT_DIR, 'launchd/com.taichung.adtracker.plist.template');
    const auditorPlistPath = path.join(ROOT_DIR, 'launchd/com.taichung.adtracker.auditor.plist.template');
    const healerPlistPath = path.join(ROOT_DIR, 'launchd/com.taichung.adtracker.healer.plist.template');

    const mainPlist = fs.readFileSync(mainPlistPath, 'utf8');
    const auditorPlist = fs.readFileSync(auditorPlistPath, 'utf8');
    const healerPlist = fs.readFileSync(healerPlistPath, 'utf8');

    assertWellFormedXml(mainPlist, 'com.taichung.adtracker.plist.template');
    assertWellFormedXml(auditorPlist, 'com.taichung.adtracker.auditor.plist.template');
    assertWellFormedXml(healerPlist, 'com.taichung.adtracker.healer.plist.template');

    for (const [label, plist] of [
      ['main', mainPlist],
      ['auditor', auditorPlist],
      ['healer', healerPlist],
    ]) {
      assert.ok(plist.includes('<key>HOME</key>'), `${label}: missing HOME`);
      assert.ok(plist.includes('<key>GIT_TERMINAL_PROMPT</key>'), `${label}: missing GIT_TERMINAL_PROMPT`);
      assert.ok(plist.includes('<string>Asia/Taipei</string>'), `${label}: missing Asia/Taipei`);
      assert.ok(plist.includes('__PROJECT_DIR__/scripts/run-scheduled.sh'), `${label}: missing run-scheduled.sh`);
      assert.ok(plist.includes('__EXTRA_PATHS__'), `${label}: missing __EXTRA_PATHS__`);
      assert.equal(plist.includes('__REPO_DIR__'), false, `${label}: invalid __REPO_DIR__ placeholder`);
      assert.equal(plist.includes('__NODE_BIN_DIR__'), false, `${label}: invalid __NODE_BIN_DIR__ placeholder`);
    }

    // Main daily crawl schedule: 11:00, 17:30, and 21:30
    assert.ok(mainPlist.includes('<string>com.taichung.adtracker</string>'));
    const mainSlots = Array.from(
      mainPlist.matchAll(/<key>Hour<\/key>\s*<integer>(\d+)<\/integer>\s*<key>Minute<\/key>\s*<integer>(\d+)<\/integer>/g),
    ).map((m) => `${m[1].padStart(2, '0')}:${m[2].padStart(2, '0')}`);
    assert.deepEqual(mainSlots, ['11:00', '17:30', '21:30']);

    // Auditor pending drainer schedule: 10:30, 14:00, 17:00, 20:00 with --audit-only
    assert.ok(auditorPlist.includes('<string>com.taichung.adtracker.auditor</string>'));
    assert.ok(auditorPlist.includes('<string>--audit-only</string>'));
    const auditorSlots = Array.from(
      auditorPlist.matchAll(/<key>Hour<\/key>\s*<integer>(\d+)<\/integer>\s*<key>Minute<\/key>\s*<integer>(\d+)<\/integer>/g),
    ).map((m) => `${m[1].padStart(2, '0')}:${m[2].padStart(2, '0')}`);
    assert.deepEqual(auditorSlots, ['10:30', '14:00', '17:00', '20:00']);
    assert.ok(auditorPlist.includes('auditor.stdout.log'));
    assert.ok(auditorPlist.includes('auditor.stderr.log'));

    // Healer 2-hour patrol schedule: 00:15, 02:15, ..., 22:15 with --heal-media
    assert.ok(healerPlist.includes('<string>com.taichung.adtracker.healer</string>'));
    assert.ok(healerPlist.includes('<string>--heal-media</string>'));
    assert.equal((healerPlist.match(/<integer>15<\/integer>/g) || []).length, 12);
    assert.ok(healerPlist.includes('healer.stdout.log'));
    assert.ok(healerPlist.includes('healer.stderr.log'));
  });

  it('install/uninstall/status scripts manage crawler, auditor, and healer launchd agents', () => {
    const installScript = fs.readFileSync(path.join(ROOT_DIR, 'scripts/install-launchd.sh'), 'utf8');
    const uninstallScript = fs.readFileSync(path.join(ROOT_DIR, 'scripts/uninstall-launchd.sh'), 'utf8');
    const scheduledScript = fs.readFileSync(path.join(ROOT_DIR, 'scripts/run-scheduled.sh'), 'utf8');
    const catchupScript = fs.readFileSync(path.join(ROOT_DIR, 'scripts/run-catchup.sh'), 'utf8');
    const statusScript = fs.readFileSync(path.join(ROOT_DIR, 'scripts/status-launchd.sh'), 'utf8');

    for (const content of [installScript, uninstallScript, statusScript]) {
      assert.ok(content.includes('com.taichung.adtracker'));
      assert.ok(content.includes('com.taichung.adtracker.auditor'));
      assert.ok(content.includes('com.taichung.adtracker.healer'));
    }
    assert.ok(installScript.includes('--run-now'));

    assert.ok(scheduledScript.includes('--audit-only --drain-all'));
    assert.ok(scheduledScript.includes('--heal-media'));
    assert.ok(scheduledScript.includes('node src/cli/heal-media.js'));
    assert.ok(scheduledScript.includes('GEMINI_DRAIN_ALL_ON_SCHEDULE'));
    assert.ok(scheduledScript.includes('npm run audit -- --fix'));
    assert.ok(scheduledScript.includes('data/seeds/'));

    assert.ok(catchupScript.includes('git pull --rebase'));
    assert.ok(catchupScript.includes('npm ci'));
    assert.ok(catchupScript.includes('sync-moi.js --optional'));
    assert.ok(catchupScript.includes('595175873683310'));
    assert.ok(catchupScript.includes('--audit-only --drain-all'));
    assert.ok(catchupScript.includes('install-launchd.sh'));
    assert.ok(catchupScript.includes('--no-push'));
    assert.ok(catchupScript.includes('AUTO_GIT_PUSH'));

    const catchupHelp = execFileSync('bash', [path.join(ROOT_DIR, 'scripts/run-catchup.sh'), '--help'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
    });
    assert.ok(catchupHelp.includes('--no-push'));
  });

  it('run-scheduled.sh enforces 3-way mutual exclusion across crawler.pid, auditor.pid, and healer.pid', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-sched-lock-'));
    const scriptsDir = path.join(tmpDir, 'scripts');
    const cacheDir = path.join(tmpDir, '.cache');
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.copyFileSync(
      path.join(ROOT_DIR, 'scripts/run-scheduled.sh'),
      path.join(scriptsDir, 'run-scheduled.sh'),
    );

    const dummyProc = spawn('sleep', ['15'], { stdio: 'ignore' });
    try {
      const crawlerPidPath = path.join(cacheDir, 'crawler.pid');
      const auditorPidPath = path.join(cacheDir, 'auditor.pid');
      const healerPidPath = path.join(cacheDir, 'healer.pid');

      // 1. Active crawler.pid -> --audit-only and --heal-media both skip
      fs.writeFileSync(crawlerPidPath, `${dummyProc.pid}\n`, 'utf8');

      const out1 = execFileSync('bash', [path.join(scriptsDir, 'run-scheduled.sh'), '--audit-only'], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      assert.ok(out1.includes('[SKIP]'), `Expected [SKIP] when crawler.pid is active, got: ${out1}`);
      assert.equal(fs.readFileSync(crawlerPidPath, 'utf8').trim(), String(dummyProc.pid));
      assert.equal(fs.existsSync(auditorPidPath), false, 'auditor.pid must not be created when skipping');

      const outHealCrawler = execFileSync('bash', [path.join(scriptsDir, 'run-scheduled.sh'), '--heal-media'], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      assert.ok(outHealCrawler.includes('[SKIP]'));
      assert.equal(fs.existsSync(healerPidPath), false, 'healer.pid must not be created when skipping');

      // 2. Active auditor.pid -> --audit-only, --heal-media, and full mode all skip
      fs.unlinkSync(crawlerPidPath);
      fs.writeFileSync(auditorPidPath, `${dummyProc.pid}\n`, 'utf8');

      const out2 = execFileSync('bash', [path.join(scriptsDir, 'run-scheduled.sh'), '--audit-only'], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      assert.ok(out2.includes('[SKIP]'));

      const outHealAuditor = execFileSync('bash', [path.join(scriptsDir, 'run-scheduled.sh'), '--heal-media'], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      assert.ok(outHealAuditor.includes('[SKIP]'));
      assert.equal(fs.existsSync(healerPidPath), false);

      const out3 = execFileSync('bash', [path.join(scriptsDir, 'run-scheduled.sh')], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      assert.ok(out3.includes('[SKIP]'));
      assert.equal(fs.existsSync(crawlerPidPath), false);

      // 3. Active healer.pid -> full mode, --audit-only, and second --heal-media all skip
      fs.unlinkSync(auditorPidPath);
      fs.writeFileSync(healerPidPath, `${dummyProc.pid}\n`, 'utf8');

      const outFullHealer = execFileSync('bash', [path.join(scriptsDir, 'run-scheduled.sh')], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      assert.ok(outFullHealer.includes('[SKIP]'));
      assert.equal(fs.existsSync(crawlerPidPath), false);

      const outAuditHealer = execFileSync('bash', [path.join(scriptsDir, 'run-scheduled.sh'), '--audit-only'], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      assert.ok(outAuditHealer.includes('[SKIP]'));
      assert.equal(fs.existsSync(auditorPidPath), false);

      const outHealSelf = execFileSync('bash', [path.join(scriptsDir, 'run-scheduled.sh'), '--heal-media'], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      assert.ok(outHealSelf.includes('[SKIP]'));
    } finally {
      dummyProc.kill('SIGKILL');
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes scripts/status-launchd.sh cleanly', () => {
    const output = execFileSync('bash', [path.join(ROOT_DIR, 'scripts/status-launchd.sh')], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
    });
    assert.ok(output.includes('[1] .env 自動推送設定'));
    assert.ok(output.includes('com.taichung.adtracker'));
    assert.ok(output.includes('com.taichung.adtracker.auditor'));
    assert.ok(output.includes('com.taichung.adtracker.healer'));
    assert.ok(output.includes('缺圖待巡邏素材：'));
    assert.ok(output.includes('[3] 目前是否有爬蟲正在背景執行'));
    assert.ok(output.includes('[4] 本機 web/data/meta.json 最新更新紀錄'));
  });

  it('supports --drain-all, --all-pages, and --concurrency <N> in src/cli/crawl.js and documents them in --help', () => {
    const def = parseCliArgs([]);
    assert.equal(def.drainAll, false);
    assert.equal(def.allPages, false);
    assert.equal(def.concurrency, null);

    const parsed = parseCliArgs(['--drain-all', '--all-pages', '--concurrency', '3', '--page', '595175873683310']);
    assert.equal(parsed.drainAll, true);
    assert.equal(parsed.allPages, true);
    assert.equal(parsed.concurrency, 3);
    assert.deepEqual(parsed.onlyPageIds, ['595175873683310']);

    assert.equal(parseCliArgs(['--concurrency=1']).concurrency, 1);
    assert.equal(parseCliArgs(['--concurrency=0']).concurrency, 1);
    assert.equal(parseCliArgs(['--concurrency', '9']).concurrency, 3);

    const helpOut = execFileSync('node', [path.join(ROOT_DIR, 'src/cli/crawl.js'), '--help'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
    });
    assert.ok(helpOut.includes('--drain-all'));
    assert.ok(helpOut.includes('--all-pages'));
    assert.ok(helpOut.includes('--concurrency'));
  });
});

describe('Layer 1 Sorting, Dormant Tiering, Worker Pool & Pipeline Drain-All Integration', () => {
  it('sortLayer1Pages crawls never-crawled pages first, then oldest last_crawled_at', () => {
    const pages = [
      { page_id: 'newer', last_crawled_at: '2026-12-13T17:30:00+08:00' },
      { page_id: 'older', last_crawled_at: '2026-12-12T11:00:00+08:00' },
      { page_id: '595175873683310', page_name: '寶唐植未來' },
      { page_id: 'null_crawled', last_crawled_at: null },
    ];
    const sorted = sortLayer1Pages(pages).map((p) => p.page_id);
    assert.deepEqual(sorted, ['595175873683310', 'null_crawled', 'older', 'newer']);
  });

  it('isDormantPageEligibleForSkip skips only confirmed 0-ad end-of-results pages within dormantIntervalHours (default 24h)', () => {
    const now = new Date('2026-12-14T00:00:00+08:00');
    const recentDormant = {
      page_id: 'd1',
      last_active_ad_count: 0,
      last_reached_end: true,
      last_crawled_at: '2026-12-13T12:00:00+08:00', // 12h ago
    };
    const over24hDormant = {
      page_id: 'd_25h',
      last_active_ad_count: 0,
      last_reached_end: true,
      last_crawled_at: '2026-12-12T23:00:00+08:00', // 25h ago
    };
    const staleDormant = {
      page_id: 'd2',
      last_active_ad_count: 0,
      last_reached_end: true,
      last_crawled_at: '2026-12-12T00:00:00+08:00', // 48h ago
    };
    const incompleteZero = {
      page_id: 'd3',
      last_active_ad_count: 0,
      last_reached_end: false,
      last_crawled_at: '2026-12-13T12:00:00+08:00',
    };
    const activePage = {
      page_id: 'a1',
      last_active_ad_count: 2,
      last_reached_end: true,
      last_crawled_at: '2026-12-13T12:00:00+08:00',
    };

    assert.equal(isDormantPageEligibleForSkip(recentDormant, { now }), true);
    assert.equal(isDormantPageEligibleForSkip(over24hDormant, { now }), false);
    assert.equal(isDormantPageEligibleForSkip(over24hDormant, { now, dormantIntervalHours: 36 }), true);
    assert.equal(isDormantPageEligibleForSkip(recentDormant, { now, dormantIntervalHours: 24 }), true);
    assert.equal(isDormantPageEligibleForSkip(staleDormant, { now, dormantIntervalHours: 24 }), false);
    assert.equal(isDormantPageEligibleForSkip(incompleteZero, { now, dormantIntervalHours: 24 }), false);
    assert.equal(isDormantPageEligibleForSkip(activePage, { now, dormantIntervalHours: 24 }), false);
    assert.equal(
      isDormantPageEligibleForSkip(recentDormant, { now, dormantIntervalHours: 24, allPages: true }),
      false,
    );
    assert.equal(
      isDormantPageEligibleForSkip(recentDormant, {
        now,
        dormantIntervalHours: 24,
        targetPageIds: ['d1'],
      }),
      false,
    );
  });

  it('runLayer1PagePool runs at configured concurrency and downgrades to 1 upon rate_limited', async () => {
    const pages = [
      { page_id: 'p1' },
      { page_id: 'p2' },
      { page_id: 'p3' },
      { page_id: 'p4' },
      { page_id: 'p5' },
      { page_id: 'p6' },
    ];

    let inFlight = 0;
    let maxInFlightBeforeRateLimit = 0;
    let rateLimitedTriggered = false;
    const workersBeforeDowngrade = new Set();
    const workersStartedAfterDowngrade = [];
    let postDowngradeActive = 0;
    let maxPostDowngradeActive = 0;
    const completed = [];
    const cleanedWorkers = [];

    const stats = await runLayer1PagePool({
      pages,
      concurrency: 3,
      sleepFn: async () => {},
      randomFn: () => 0,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
      crawlPage: async (pageRec, { workerId, onRateLimit }) => {
        const isPostDowngrade = rateLimitedTriggered;
        inFlight += 1;
        if (!isPostDowngrade) {
          maxInFlightBeforeRateLimit = Math.max(maxInFlightBeforeRateLimit, inFlight);
          workersBeforeDowngrade.add(workerId);
        } else {
          workersStartedAfterDowngrade.push(workerId);
          postDowngradeActive += 1;
          maxPostDowngradeActive = Math.max(maxPostDowngradeActive, postDowngradeActive);
        }

        await new Promise((resolve) => setTimeout(resolve, 15));

        let rateLimited = false;
        if (pageRec.page_id === 'p1') {
          rateLimited = true;
          rateLimitedTriggered = true;
          onRateLimit();
        }
        inFlight -= 1;
        if (isPostDowngrade) {
          postDowngradeActive -= 1;
        }
        return { pageId: pageRec.page_id, usedAnon: true, rateLimited };
      },
      onPageDone: (pageRec, outcome) => {
        completed.push(`${pageRec.page_id}:${outcome.pageId}`);
      },
      onCleanupWorker: async (workerId) => {
        cleanedWorkers.push(workerId);
      },
    });

    assert.equal(stats.initialConcurrency, 3);
    assert.equal(stats.finalConcurrency, 1);
    assert.equal(stats.downgradedToOne, true);
    assert.ok(maxInFlightBeforeRateLimit >= 2, `Expected parallel execution >=2, got ${maxInFlightBeforeRateLimit}`);
    assert.ok(workersBeforeDowngrade.size >= 2);
    assert.ok(workersStartedAfterDowngrade.length >= 2);
    assert.ok(
      workersStartedAfterDowngrade.every((w) => w === 0),
      `Expected only worker 0 after downgrade, got ${JSON.stringify(workersStartedAfterDowngrade)}`,
    );
    assert.equal(maxPostDowngradeActive, 1);
    assert.equal(completed.length, 6);
    assert.deepEqual(cleanedWorkers.sort((a, b) => a - b), [0, 1, 2]);
  });

  it('runPipeline with drainAll=true invokes drainPendingQueueUntilEmpty to empty pending.json while drainAll=false keeps single-batch maxPerRun', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pipe-drain-'));
    const paths = {
      dataDir: path.join(tmpDir, 'data'),
      seedsDir: path.join(tmpDir, 'data', 'seeds'),
      pagesFile: path.join(tmpDir, 'data', 'pages.json'),
      pendingFile: path.join(tmpDir, 'data', 'pending.json'),
      rejectedAdsFile: path.join(tmpDir, 'data', 'rejected-ads.json'),
      discoveryStateFile: path.join(tmpDir, 'data', 'discovery-state.json'),
      cacheMediaDir: path.join(tmpDir, '.cache', 'media'),
      fbStorageStateFile: path.join(tmpDir, '.cache', 'fb.json'),
      webDir: path.join(tmpDir, 'web'),
      webDataDir: path.join(tmpDir, 'web', 'data'),
      webAdsFile: path.join(tmpDir, 'web', 'data', 'ads.json'),
      webMetaFile: path.join(tmpDir, 'web', 'data', 'meta.json'),
      webMediaDir: path.join(tmpDir, 'web', 'media'),
    };

    try {
      const store = new StateStore(paths);
      store.savePages({
        pages: {
          '595175873683310': {
            page_id: '595175873683310',
            page_name: '寶唐植未來',
            category: 'taichung_project',
            project_name: '寶唐植未來',
            district: '北屯區',
          },
        },
      });
      store.savePending({
        items: {
          ad_1: {
            ad_archive_id: 'ad_1',
            page_id: '595175873683310',
            page_name: '寶唐植未來',
            body: '台中北屯十四期新案 04-2222-1111',
            images: [],
            queued_at: '2026-12-13T10:00:00+08:00',
          },
          ad_2: {
            ad_archive_id: 'ad_2',
            page_id: '595175873683310',
            page_name: '寶唐植未來',
            body: '台中北屯十四期新案 04-2222-2222',
            images: [],
            queued_at: '2026-12-13T10:01:00+08:00',
          },
          ad_3: {
            ad_archive_id: 'ad_3',
            page_id: '595175873683310',
            page_name: '寶唐植未來',
            body: '台中北屯十四期新案 04-2222-3333',
            images: [],
            queued_at: '2026-12-13T10:02:00+08:00',
          },
        },
      });

      const mockAuditor = {
        async auditAd() {
          return {
            is_taichung_new_project: true,
            reject_reason: '',
            project_name: '寶唐植未來',
            developer: '寶唐建設',
            district: '北屯區',
            zone: '十四期重劃區',
            primary_appeal: '商圈機能',
            secondary_appeals: ['公園綠地'],
            room_types: ['2房', '3房'],
            price_highlight: '',
            cta_type: '預約賞屋',
            ai_summary: '台中市北屯區十四期新建案。',
            gemini_audited: true,
            gemini_model: 'gemini-3.5-flash-lite',
          };
        },
      };

      const cfg = {
        ...getConfig({}),
        paths,
        gemini: {
          apiKey: 'mock-key',
          primaryModel: 'gemini-3.5-flash-lite',
          fallbackModel: 'gemini-3.1-flash-lite',
          maxPerRun: 1,
          delayMs: 0,
          drainAllOnSchedule: true,
          drainMaxLoops: 10,
          quotaCooldownMs: 0,
        },
      };

      const quietLogger = { log: () => {}, warn: () => {}, error: () => {} };

      // 1. drainAll=false caps at maxPerRun=1
      const singleRes = await runPipeline(cfg, {
        auditOnly: true,
        drainAll: false,
        auditor: mockAuditor,
        logger: quietLogger,
      });
      assert.equal(singleRes.summary.gemini_audit.attempted, 1);
      assert.equal(singleRes.meta.counts.pending_queue, 2);
      assert.equal(singleRes.meta.pending_pages.length, 1);
      assert.equal(singleRes.meta.pending_pages[0].count, 2);

      // 2. drainAll=true drains the remaining 2 items across 2 batches (maxPerRun=1) down to 0
      const drainRes = await runPipeline(cfg, {
        auditOnly: true,
        drainAll: true,
        auditor: mockAuditor,
        logger: quietLogger,
      });
      assert.equal(drainRes.summary.gemini_audit.attempted, 2);
      assert.equal(drainRes.summary.gemini_audit.approved, 2);
      assert.equal(drainRes.summary.gemini_audit.loops, 2);
      assert.equal(drainRes.summary.gemini_audit.remaining, 0);
      assert.equal(drainRes.meta.counts.pending_queue, 0);
      assert.deepEqual(drainRes.meta.pending_pages, []);
      assert.equal(store.loadPublishedAds().length, 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('run-scheduled.sh exports git HTTP timeouts and fast-skips --audit-only when pending.json is empty', () => {
    const scriptText = fs.readFileSync(path.join(ROOT_DIR, 'scripts/run-scheduled.sh'), 'utf8');
    assert.ok(scriptText.includes('export GIT_HTTP_LOW_SPEED_LIMIT=1000'));
    assert.ok(scriptText.includes('export GIT_HTTP_LOW_SPEED_TIME=30'));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-auditor-noop-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'data'), { recursive: true });
      fs.copyFileSync(
        path.join(ROOT_DIR, 'scripts/run-scheduled.sh'),
        path.join(tmpDir, 'scripts/run-scheduled.sh'),
      );
      fs.writeFileSync(
        path.join(tmpDir, 'data/pending.json'),
        JSON.stringify({ version: 1, items: {} }, null, 2),
      );

      const out = execFileSync('bash', ['scripts/run-scheduled.sh', '--audit-only'], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      assert.match(out, /\[SKIP\] 待審佇列 \(data\/pending\.json\) 目前為空/);
      assert.equal(fs.existsSync(path.join(tmpDir, '.cache/auditor.pid')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('run-scheduled.sh uses git pull --rebase -X theirs and runs non-blocking sync-moi.js without --optional, writing stamp only on success', () => {
    const scriptText = fs.readFileSync(path.join(ROOT_DIR, 'scripts/run-scheduled.sh'), 'utf8');
    assert.ok(scriptText.includes('node src/cli/sync-moi.js >> "${MAIN_LOG}" 2>&1'));
    assert.equal(scriptText.includes('sync-moi.js --optional'), false);
    assert.ok(scriptText.includes('AUTO_SYNC_MOI'));
    assert.ok(scriptText.includes('MOI_SYNC_INTERVAL_DAYS'));
    assert.ok(scriptText.includes('last-moi-sync-at.txt'));
    assert.ok(scriptText.includes('git pull --rebase --autostash -X theirs origin "${GIT_BRANCH}"'));
    assert.equal(scriptText.includes('-X ours'), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-sched-moi-'));
    try {
      const binDir = path.join(tmpDir, 'bin');
      const scriptsDir = path.join(tmpDir, 'scripts');
      const cacheDir = path.join(tmpDir, '.cache');
      const callsLog = path.join(tmpDir, 'calls.log');
      const stampPath = path.join(cacheDir, 'last-moi-sync-at.txt');

      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(scriptsDir, { recursive: true });
      fs.mkdirSync(cacheDir, { recursive: true });

      fs.copyFileSync(
        path.join(ROOT_DIR, 'scripts/run-scheduled.sh'),
        path.join(scriptsDir, 'run-scheduled.sh'),
      );

      const stubNodePath = path.join(binDir, 'node');
      fs.writeFileSync(
        stubNodePath,
        `#!/usr/bin/env bash
if [[ "$1" == "-v" ]]; then
  echo "v22.0.0"
  exit 0
fi
echo "node $*" >> "${callsLog}"
if [[ "$1" == "src/cli/sync-moi.js" && "\${MOI_FAIL:-0}" == "1" ]]; then
  exit 1
fi
exit 0
`,
        'utf8',
      );
      fs.chmodSync(stubNodePath, 0o755);

      const stubNpmPath = path.join(binDir, 'npm');
      fs.writeFileSync(
        stubNpmPath,
        `#!/usr/bin/env bash
echo "npm $*" >> "${callsLog}"
exit 0
`,
        'utf8',
      );
      fs.chmodSync(stubNpmPath, 0o755);

      fs.writeFileSync(path.join(tmpDir, '.env'), 'AUTO_GIT_PUSH=false\nMOI_SYNC_INTERVAL_DAYS=7\n', 'utf8');

      const runEnv = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || ''}`,
      };
      delete runEnv.AUTO_SYNC_MOI;
      delete runEnv.MOI_SYNC_INTERVAL_DAYS;
      delete runEnv.FORCE_MOI_SYNC;

      // 1. Missing stamp + MOI_FAIL=1 -> runs sync-moi WITHOUT --optional, non-blocking, does NOT write stamp
      const out1 = execFileSync('bash', ['scripts/run-scheduled.sh'], {
        cwd: tmpDir,
        env: { ...runEnv, MOI_FAIL: '1' },
        encoding: 'utf8',
      });
      assert.ok(out1.includes('[MOI] 執行每週自動內政部備查清冊同步 (sync-moi)...'));
      assert.ok(out1.includes('⚠ [MOI] 備查清冊同步失敗，將保留上次時間戳於下次排程自動重試'));
      assert.equal(fs.existsSync(stampPath), false, 'last-moi-sync-at.txt must NOT be created on failure');

      let calls = fs.readFileSync(callsLog, 'utf8').trim().split('\n');
      assert.equal(calls.filter((l) => l === 'node src/cli/sync-moi.js').length, 1);
      assert.equal(calls.some((l) => l.includes('--optional')), false);
      assert.ok(calls.some((l) => l.includes('crawl.js --drain-all')));

      // 2. Missing stamp + MOI_FAIL=0 -> succeeds and writes epoch stamp
      fs.writeFileSync(callsLog, '', 'utf8');
      const outOk = execFileSync('bash', ['scripts/run-scheduled.sh'], {
        cwd: tmpDir,
        env: { ...runEnv, MOI_FAIL: '0' },
        encoding: 'utf8',
      });
      assert.ok(outOk.includes('✓ [MOI] 備查清冊同步完成'));
      assert.ok(fs.existsSync(stampPath), 'Expected last-moi-sync-at.txt to be created on success');
      const stampOk = Number.parseInt(fs.readFileSync(stampPath, 'utf8').trim(), 10);
      assert.ok(Number.isFinite(stampOk) && stampOk > 0);

      // 3. Fresh stamp -> skips sync-moi
      fs.writeFileSync(callsLog, '', 'utf8');
      const out2 = execFileSync('bash', ['scripts/run-scheduled.sh'], {
        cwd: tmpDir,
        env: runEnv,
        encoding: 'utf8',
      });
      assert.equal(out2.includes('[MOI] 執行每週自動內政部備查清冊同步'), false);
      calls = fs.readFileSync(callsLog, 'utf8').trim().split('\n');
      assert.equal(calls.filter((l) => l.includes('sync-moi.js')).length, 0);

      // 4. Stale stamp (>= 7 days) + MOI_FAIL=1 -> retries sync-moi and preserves previous stamp
      const staleEpoch = String(Math.floor(Date.now() / 1000) - 8 * 86400);
      fs.writeFileSync(stampPath, `${staleEpoch}\n`, 'utf8');
      fs.writeFileSync(callsLog, '', 'utf8');
      const out3 = execFileSync('bash', ['scripts/run-scheduled.sh'], {
        cwd: tmpDir,
        env: { ...runEnv, MOI_FAIL: '1' },
        encoding: 'utf8',
      });
      assert.ok(out3.includes('[MOI] 執行每週自動內政部備查清冊同步'));
      assert.ok(out3.includes('⚠ [MOI] 備查清冊同步失敗，將保留上次時間戳於下次排程自動重試'));
      assert.equal(fs.readFileSync(stampPath, 'utf8').trim(), staleEpoch);
      calls = fs.readFileSync(callsLog, 'utf8').trim().split('\n');
      assert.equal(calls.filter((l) => l === 'node src/cli/sync-moi.js').length, 1);

      // 5. FORCE_MOI_SYNC=true + MOI_FAIL=0 -> runs even with fresh stamp and updates stamp
      fs.writeFileSync(callsLog, '', 'utf8');
      const out4 = execFileSync('bash', ['scripts/run-scheduled.sh'], {
        cwd: tmpDir,
        env: { ...runEnv, FORCE_MOI_SYNC: 'true', MOI_FAIL: '0' },
        encoding: 'utf8',
      });
      assert.ok(out4.includes('✓ [MOI] 備查清冊同步完成'));
      const refreshedStamp = Number.parseInt(fs.readFileSync(stampPath, 'utf8').trim(), 10);
      assert.ok(refreshedStamp > Number.parseInt(staleEpoch, 10));
      calls = fs.readFileSync(callsLog, 'utf8').trim().split('\n');
      assert.equal(calls.filter((l) => l === 'node src/cli/sync-moi.js').length, 1);

      // 6. AUTO_SYNC_MOI=false in .env -> skips even when stamp missing
      fs.unlinkSync(stampPath);
      fs.writeFileSync(
        path.join(tmpDir, '.env'),
        'AUTO_GIT_PUSH=false\nAUTO_SYNC_MOI=false\n',
        'utf8',
      );
      fs.writeFileSync(callsLog, '', 'utf8');
      execFileSync('bash', ['scripts/run-scheduled.sh'], {
        cwd: tmpDir,
        env: runEnv,
        encoding: 'utf8',
      });
      calls = fs.readFileSync(callsLog, 'utf8').trim().split('\n');
      assert.equal(calls.filter((l) => l.includes('sync-moi.js')).length, 0);
      assert.equal(fs.existsSync(stampPath), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});



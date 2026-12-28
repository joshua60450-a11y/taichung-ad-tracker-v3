#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PAGE_CATEGORIES, TAICHUNG_DISTRICTS } from '../config/constants.js';
import { getConfig, loadDotEnv } from '../config/env.js';
import { learnDeveloperToRoster } from '../discovery/track-b-developers.js';
import { StateStore } from '../pipeline/state-store.js';

const GIT_TRACK_PATHS = [
  'web/data',
  'web/media',
  'data/pages.json',
  'data/pending.json',
  'data/rejected-ads.json',
  'data/discovery-state.json',
  'data/seeds',
];

const SCHEDULE_LOCK_FILES = Object.freeze([
  { file: 'crawler.pid', label: '全量爬蟲排程' },
  { file: 'auditor.pid', label: '佇列排空排程' },
  { file: 'healer.pid', label: '缺圖巡邏排程' },
]);

function resolveGhBinary(envPath = process.env.PATH || '') {
  for (const dir of String(envPath).split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'gh');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore missing or non-executable entries
    }
  }
  return '';
}

export function checkActiveScheduleLocks(cacheDir, { killFn = null } = {}) {
  if (!cacheDir) return [];
  const checkPid = killFn || ((pid, sig) => process.kill(pid, sig));
  const active = [];

  for (const { file, label } of SCHEDULE_LOCK_FILES) {
    const pidPath = path.join(cacheDir, file);
    if (!fs.existsSync(pidPath)) continue;

    let raw = '';
    try {
      raw = fs.readFileSync(pidPath, 'utf8').trim();
    } catch {
      continue;
    }
    if (!/^[1-9]\d*$/.test(raw)) continue;

    const pid = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;

    try {
      checkPid(pid, 0);
      active.push({ file, label, pid, pidPath });
    } catch (err) {
      if (err?.code === 'EPERM') {
        active.push({ file, label, pid, pidPath });
      }
      // ESRCH means stale lockfile; ignore
    }
  }

  return active;
}

export function printTrackHelp(logger = console) {
  logger.log(`
單指令新增並立即抓取審核建案粉專 (npm run track)

用法：
  npm run track -- <view_all_page_id | Meta廣告檔案庫網址 | FB粉專網址 | profile.php?id=615...> [選項]

選項：
  --category <type>     分類：taichung_project | multi_city_developer | manual_watchlist | rejected（既有粉專預設保留原分類；新粉專預設 taichung_project）
  --name <page_name>    粉專顯示名稱
  --project <name>      建案名稱（例：雙橡園4117）
  --developer <name>    建商／代銷名稱（同步寫入 pages.json 並自動學習加入 Track B 名錄）
  --district <區>       台中 29 行政區之一（例：西屯區）
  --zone <重劃區>       重劃區／生活圈（例：十四期重劃區）
  --notes <文字>        備註
  --requires-auth       標記為受限粉專（需透過本機 Facebook 登入憑證抓取）
  --no-requires-auth    取消受限粉專標記
  --no-crawl            僅解析寫入粉專與名錄並更新 meta.json，不立即執行抓取與 Gemini 審核
  --force               略過背景排程鎖檢查（crawler.pid / auditor.pid / healer.pid），強制執行
  --push                完成後自動 git commit / pull --rebase / push
  --no-push             停用自動推送（即使 AUTO_GIT_PUSH=true 也不推送）
  --help, -h            顯示說明

範例：
  npm run track -- "https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=TW&view_all_page_id=108372615294012" --project "精銳WORLD" --developer "精銳建設" --district "西屯區"
  npm run track -- "https://www.facebook.com/profile.php?id=61551234567890" --project "惠宇MY PARK" --developer "惠宇建設" --district "南屯區" --push
  npm run track -- 1243655765747690 --category multi_city_developer --name "華固建設" --developer "華固建設" --requires-auth --no-crawl
`);
}

export function parseTrackCliArgs(argv = []) {
  const opts = {
    input: null,
    category: null,
    page_name: '',
    project_name: '',
    developer: '',
    district: '',
    zone: '',
    notes: '',
    requires_auth: undefined,
    noCrawl: false,
    force: false,
    push: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? '');
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--category' && i + 1 < argv.length) {
      opts.category = argv[++i];
    } else if (arg.startsWith('--category=')) {
      opts.category = arg.slice('--category='.length);
    } else if (arg === '--name' && i + 1 < argv.length) {
      opts.page_name = argv[++i];
    } else if (arg.startsWith('--name=')) {
      opts.page_name = arg.slice('--name='.length);
    } else if (arg === '--project' && i + 1 < argv.length) {
      opts.project_name = argv[++i];
    } else if (arg.startsWith('--project=')) {
      opts.project_name = arg.slice('--project='.length);
    } else if (arg === '--developer' && i + 1 < argv.length) {
      opts.developer = argv[++i];
    } else if (arg.startsWith('--developer=')) {
      opts.developer = arg.slice('--developer='.length);
    } else if (arg === '--district' && i + 1 < argv.length) {
      opts.district = argv[++i];
    } else if (arg.startsWith('--district=')) {
      opts.district = arg.slice('--district='.length);
    } else if (arg === '--zone' && i + 1 < argv.length) {
      opts.zone = argv[++i];
    } else if (arg.startsWith('--zone=')) {
      opts.zone = arg.slice('--zone='.length);
    } else if (arg === '--notes' && i + 1 < argv.length) {
      opts.notes = argv[++i];
    } else if (arg.startsWith('--notes=')) {
      opts.notes = arg.slice('--notes='.length);
    } else if (arg === '--requires-auth') {
      opts.requires_auth = true;
    } else if (arg === '--no-requires-auth') {
      opts.requires_auth = false;
    } else if (arg === '--no-crawl') {
      opts.noCrawl = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--push') {
      opts.push = true;
    } else if (arg === '--no-push') {
      opts.push = false;
    } else if (!arg.startsWith('-') && !opts.input) {
      opts.input = arg;
    }
  }

  return opts;
}

export async function defaultGitPush({
  config,
  record,
  logger = console,
  execFileSyncImpl = execFileSync,
} = {}) {
  const cwd = config?.rootDir || process.cwd();
  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_HTTP_LOW_SPEED_LIMIT: '1000',
    GIT_HTTP_LOW_SPEED_TIME: '30',
  };

  try {
    execFileSyncImpl('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd,
      env: gitEnv,
      stdio: 'pipe',
    });
  } catch {
    logger.warn?.('[git] 非 git 工作目錄，已略過自動推送。');
    return { pushed: false, reason: 'not_git_repo' };
  }

  const dirtyStatus = String(
    execFileSyncImpl('git', ['status', '--porcelain'], {
      cwd,
      env: gitEnv,
      encoding: 'utf8',
    }) || '',
  ).trim();

  if (!dirtyStatus) {
    logger.log?.('[git] 工作區無資料變更，略過 commit / push。');
    return { pushed: false, reason: 'clean' };
  }

  const existingPaths = GIT_TRACK_PATHS.filter((relPath) =>
    fs.existsSync(path.join(cwd, relPath)),
  );
  if (existingPaths.length === 0) {
    logger.log?.('[git] 無可追蹤資料路徑變更，略過 commit / push。');
    return { pushed: false, reason: 'clean' };
  }

  execFileSyncImpl('git', ['add', '--', ...existingPaths], {
    cwd,
    env: gitEnv,
    stdio: 'pipe',
  });

  const staged = String(
    execFileSyncImpl('git', ['diff', '--cached', '--name-only'], {
      cwd,
      env: gitEnv,
      encoding: 'utf8',
    }) || '',
  ).trim();

  if (!staged) {
    logger.log?.('[git] 無資料檔案異動，略過 commit / push。');
    return { pushed: false, reason: 'clean' };
  }

  const label = record?.project_name || record?.page_name || record?.page_id || 'page';
  const commitMsg = `chore(data): track ${record?.page_id || ''} (${label})`.trim();
  execFileSyncImpl('git', ['commit', '-m', commitMsg], {
    cwd,
    env: gitEnv,
    stdio: 'pipe',
  });

  const branch =
    (process.env.GIT_BRANCH || '').trim() ||
    String(
      execFileSyncImpl('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd,
        env: gitEnv,
        encoding: 'utf8',
      }) || '',
    ).trim() ||
    'main';

  try {
    // In git rebase, -X theirs keeps our local replayed commit hunks on conflict.
    execFileSyncImpl('git', ['pull', '--rebase', '--autostash', '-X', 'theirs', 'origin', branch], {
      cwd,
      env: gitEnv,
      stdio: 'pipe',
    });
  } catch {
    logger.warn?.('[git] git pull --rebase 發生衝突或網路異常，嘗試中止 rebase 後直接推送...');
    try {
      execFileSyncImpl('git', ['rebase', '--abort'], {
        cwd,
        env: gitEnv,
        stdio: 'pipe',
      });
    } catch {
      // ignore if no rebase is active
    }
  }

  try {
    execFileSyncImpl('git', ['push', 'origin', branch], {
      cwd,
      env: gitEnv,
      stdio: 'pipe',
    });
  } catch (pushErr) {
    const ghPath = resolveGhBinary(gitEnv.PATH);
    if (!ghPath) {
      throw pushErr;
    }
    const ghHelperArg = /\s/.test(ghPath)
      ? `credential.helper=!"${ghPath}" auth git-credential`
      : `credential.helper=!${ghPath} auth git-credential`;
    execFileSyncImpl('git', ['-c', ghHelperArg, 'push', 'origin', branch], {
      cwd,
      env: gitEnv,
      stdio: 'pipe',
    });
  }

  logger.log?.(`✓ 已自動推送至 origin/${branch}`);
  return { pushed: true, branch, commitMsg };
}

export async function runTrackCommand(
  opts,
  {
    config = null,
    resolvePageIdImpl = null,
    runPipelineImpl = null,
    gitPushImpl = null,
    logger = console,
  } = {},
) {
  if (!opts?.input || !String(opts.input).trim()) {
    throw new Error('請提供粉專 ID 或網址');
  }

  if (opts.category !== undefined && opts.category !== null && !PAGE_CATEGORIES.includes(opts.category)) {
    throw new Error(`無效的 --category：${opts.category}。允許值：${PAGE_CATEGORIES.join(', ')}`);
  }

  const district = String(opts.district || '').trim();
  if (district && !TAICHUNG_DISTRICTS.includes(district)) {
    throw new Error(`無效的台中行政區 --district：${district}。請使用台中市 29 行政區標準名稱。`);
  }

  const resolvedConfig = config || getConfig();
  const cacheDir =
    resolvedConfig.paths?.cacheDir ||
    (resolvedConfig.paths?.cacheMediaDir
      ? path.dirname(resolvedConfig.paths.cacheMediaDir)
      : path.join(resolvedConfig.rootDir || process.cwd(), '.cache'));

  const activeLocks = checkActiveScheduleLocks(cacheDir);
  if (activeLocks.length > 0 && !opts.force) {
    const desc = activeLocks.map((lock) => `${lock.label} (${lock.file}, PID=${lock.pid})`).join('、');
    throw new Error(
      `偵測到背景排程仍在執行中：${desc}。為避免狀態檔或 git 衝突，已中止執行；請待排程完成後重試，或加上 --force 強制覆蓋執行。`,
    );
  }
  if (activeLocks.length > 0 && opts.force) {
    const desc = activeLocks.map((lock) => `${lock.label} (PID=${lock.pid})`).join('、');
    logger.warn?.(`[WARN] 已指定 --force，略過背景排程鎖檢查（執行中：${desc}）。`);
  }

  const stateStore = new StateStore(resolvedConfig.paths);

  let resolveCanonicalPageId = resolvePageIdImpl;
  if (!resolveCanonicalPageId) {
    ({ resolveCanonicalPageId } = await import('../crawler/resolve-page-id.js'));
  }

  logger.log?.(`正在解析並反查真實 view_all_page_id：${opts.input}`);
  const resolved = await resolveCanonicalPageId(opts.input, { playwrightFallback: true });
  if (!resolved?.pageId) {
    throw new Error(`無法解析粉專識別碼或網址：${opts.input}`);
  }

  const existingPage = stateStore.loadPages().pages?.[String(resolved.pageId)] || null;
  const category = opts.category ?? existingPage?.category ?? 'taichung_project';
  if (!PAGE_CATEGORIES.includes(category)) {
    throw new Error(`無效的 --category：${category}。允許值：${PAGE_CATEGORIES.join(', ')}`);
  }

  const pagePayload = {
    page_id: resolved.pageId,
    page_name: String(
      opts.page_name || opts.name || resolved.pageName || existingPage?.page_name || '',
    ).trim(),
    category,
    project_name: String(
      opts.project_name || opts.project || existingPage?.project_name || '',
    ).trim(),
    developer: String(opts.developer || existingPage?.developer || '').trim(),
    district: district || existingPage?.district || '',
    zone: String(opts.zone || existingPage?.zone || '').trim(),
    notes: String(opts.notes || existingPage?.notes || '').trim(),
    converted_from_profile_id:
      resolved.convertedFromProfileId ?? existingPage?.converted_from_profile_id ?? null,
    resolved_source: resolved.source ?? existingPage?.resolved_source ?? null,
    discovered_via: existingPage?.discovered_via || 'track_d_manual',
  };

  const reqAuth = opts.requires_auth ?? opts.requiresAuth;
  if (reqAuth !== undefined) {
    pagePayload.requires_auth = Boolean(reqAuth);
  }

  const record = stateStore.upsertPage(pagePayload);
  logger.log?.(`\n✓ 已寫入 data/pages.json：${record.page_id} (${record.category})`);
  if (resolved.convertedFromProfileId && resolved.convertedFromProfileId !== resolved.pageId) {
    logger.log?.(
      `  [自動轉換] 已將 profile.php?id=${resolved.convertedFromProfileId} 反查轉換為真實 view_all_page_id=${resolved.pageId} (${resolved.source})`,
    );
  }

  let learnedDeveloper = null;
  const developerInput = String(opts.developer || '').trim();
  if (developerInput && resolvedConfig.paths?.seedsDir) {
    learnedDeveloper = learnDeveloperToRoster(resolvedConfig.paths.seedsDir, developerInput, {
      bucket: category === 'multi_city_developer' ? 'multi_city_developers' : null,
      strictSuffix: false,
      requireExistingFile: true,
    });
    if (learnedDeveloper.added) {
      logger.log?.(
        `  [Auto-Learn] 已將建商／代銷「${learnedDeveloper.developer}」加入 Track B 名錄 (${learnedDeveloper.bucket})`,
      );
    }
  }

  const noCrawl = Boolean(opts.noCrawl ?? opts.no_crawl);
  let pipelineResult = null;
  let meta = null;

  if (!noCrawl) {
    let runPipeline = runPipelineImpl;
    if (!runPipeline) {
      ({ runPipeline } = await import('../pipeline/run-pipeline.js'));
    }
    logger.log?.(`\n[Track] 開始立即抓取並審核粉專 ${resolved.pageId}...`);
    pipelineResult = await runPipeline(resolvedConfig, {
      onlyPageIds: [resolved.pageId],
      drainAll: true,
      logger,
    });
    meta = pipelineResult?.meta || null;
  } else {
    const { buildSystemMeta } = await import('../pipeline/run-pipeline.js');
    meta = stateStore.saveMeta(buildSystemMeta({ stateStore, config: resolvedConfig }));
    logger.log?.('\n[Track] 已指定 --no-crawl，僅更新 data/pages.json 與 web/data/meta.json。');
  }

  const shouldPush =
    opts.push === true ||
    (opts.push !== false && String(process.env.AUTO_GIT_PUSH || '').toLowerCase() === 'true');
  let pushResult = { pushed: false, reason: 'disabled' };

  if (shouldPush) {
    const pushFn = gitPushImpl || defaultGitPush;
    pushResult = await pushFn({
      config: resolvedConfig,
      pageId: resolved.pageId,
      record,
      opts,
      logger,
    });
  }

  return {
    record,
    resolved,
    learnedDeveloper,
    pipelineResult,
    meta,
    pushResult,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseTrackCliArgs(process.argv.slice(2));
  if (opts.help) {
    printTrackHelp();
  } else if (!opts.input) {
    printTrackHelp();
    process.exit(1);
  } else {
    loadDotEnv();
    const config = getConfig();
    runTrackCommand(opts, { config })
      .then((result) => {
        console.log('\n=== Track 完成 ===');
        console.log(JSON.stringify(result.record, null, 2));
        if (result.pipelineResult?.summary) {
          console.log('\n=== 抓取與審核摘要 ===');
          console.log(JSON.stringify(result.pipelineResult.summary, null, 2));
        }
      })
      .catch((err) => {
        console.error(`\n[ERROR] ${err.message}`);
        process.exit(1);
      });
  }
}

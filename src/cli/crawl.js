#!/usr/bin/env node
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { getConfig, loadDotEnv } from '../config/env.js';
import { inspectStorageStateFile } from '../crawler/fb-auth.js';

export function getHelpText() {
  return `
台中新建案 Meta 付費廣告追蹤爬蟲 (v3)

用法：
  npm run crawl                                完整執行（優先輪流審核 pending → Layer 1 已知粉專 → Layer 2 四軌發現 → Layer 3 Gemini 審核）
  npm run crawl -- --page <page_id>            僅抓取並優先 Gemini 審核指定粉專（支援逗號或重複指定多個 ID，自動帶入 FB 登入測試）
  npm run crawl -- --drain-all                 抓取後持續循環審核直到 data/pending.json 清空（支援 429 冷卻重試）
  npm run crawl -- --all-pages                 強制重抓所有粉專（含 36 小時內無廣告的休眠粉專）
  npm run crawl -- --concurrency <1-3>         設定 Layer 1 未登入安全併發數（預設 2，範圍 1..3，遇限流自動降為 1）
  npm run discover:sweep                       全台中深度掃描（一次掃完全部 Track A/B/C 關鍵字＋輪流審核新粉專，自動定期重啟 Chromium）
  npm run discover:sweep -- --sweep-track c    僅全掃 Track C（全台中 29 區 × 重劃區 × 04-2/04-3 市話）
  npm run discover:sweep -- --max-queries 60   限制本次深度掃描最多跑 60 組關鍵字
  npm run crawl -- --skip-discovery            僅抓 Layer 1 已知粉專 + Gemini 審核
  npm run crawl -- --discover-only             僅跑 Layer 2 Discovery (Track A/B/C) 寫入 pending.json
  npm run crawl -- --audit-only                僅以粉專輪流方式消化 data/pending.json 呼叫 Gemini 審核
  npm run crawl -- --audit-only --drain-all    僅執行 Layer 3 審核並持續循環清空 data/pending.json
  npm run crawl -- --moi-csv <path>            同步匯入內政部預售屋備查清冊 CSV 後執行
`;
}

function clampConcurrency(rawValue) {
  const parsed = Number.parseInt(String(rawValue ?? ''), 10);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(3, Math.max(1, parsed));
}

export function parseCliArgs(argv) {
  const args = {
    skipDiscovery: false,
    discoverOnly: false,
    auditOnly: false,
    fullSweep: false,
    drainAll: false,
    allPages: false,
    concurrency: null,
    sweepTrack: 'all',
    maxQueries: null,
    moiCsvPath: null,
    onlyPageIds: null,
    help: false,
  };
  const pageIds = [];
  const pushPageIds = (raw) => {
    for (const part of String(raw || '').split(',')) {
      const trimmed = part.trim();
      if (trimmed && !pageIds.includes(trimmed)) {
        pageIds.push(trimmed);
      }
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--skip-discovery') args.skipDiscovery = true;
    else if (token === '--discover-only') args.discoverOnly = true;
    else if (token === '--audit-only') args.auditOnly = true;
    else if (token === '--full-sweep') args.fullSweep = true;
    else if (token === '--drain-all') args.drainAll = true;
    else if (token === '--all-pages') args.allPages = true;
    else if (token === '--concurrency' && argv[i + 1]) {
      args.concurrency = clampConcurrency(argv[++i]);
    } else if (token.startsWith('--concurrency=')) {
      args.concurrency = clampConcurrency(token.slice('--concurrency='.length));
    } else if (token === '--sweep-track' && argv[i + 1]) {
      args.sweepTrack = argv[++i].toLowerCase();
    } else if (token.startsWith('--sweep-track=')) {
      args.sweepTrack = token.split('=')[1].toLowerCase();
    } else if (token === '--max-queries' && argv[i + 1]) {
      args.maxQueries = Number.parseInt(argv[++i], 10) || null;
    } else if (token.startsWith('--max-queries=')) {
      args.maxQueries = Number.parseInt(token.split('=')[1], 10) || null;
    } else if (token === '--page' && argv[i + 1]) {
      pushPageIds(argv[++i]);
    } else if (token.startsWith('--page=')) {
      pushPageIds(token.slice('--page='.length));
    } else if (token === '--moi-csv' && argv[i + 1]) {
      args.moiCsvPath = argv[++i];
    } else if (token.startsWith('--moi-csv=')) {
      args.moiCsvPath = token.slice('--moi-csv='.length);
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    }
  }
  if (pageIds.length > 0) {
    args.onlyPageIds = pageIds;
  }
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const cliArgs = parseCliArgs(argv);
  if (cliArgs.help) {
    console.log(getHelpText());
    return;
  }

  loadDotEnv();
  const config = getConfig();
  const { runPipeline } = await import('../pipeline/run-pipeline.js');

  const effectiveConcurrency = cliArgs.concurrency ?? config.crawler.concurrency;
  const fbAuthStatus = inspectStorageStateFile(config.crawler.fbAuth.storageStatePath);
  const fbAuthLabel = fbAuthStatus.valid
    ? '本機憑證已就緒'
    : fbAuthStatus.expired
      ? '本機憑證已過期（請執行 npm run fb-login）'
      : '尚未登入（公開未登入模式）';

  console.log('=== 台中新建案 Meta 付費廣告追蹤系統 v3 ===');
  console.log(`儲存模式：${config.r2.enabled ? 'Cloudflare R2 (AWS SigV4)' : '本機 web/media/ 模式'}`);
  console.log(`Gemini 模型：${config.gemini.primaryModel} (備援：${config.gemini.fallbackModel})`);
  console.log(`FB 登入模式：${config.crawler.fbAuth.mode} (${fbAuthLabel})`);
  console.log(
    `Layer 1 併發數：${effectiveConcurrency} | 休眠粉專略過：${cliArgs.allPages ? '停用 (--all-pages)' : `${config.crawler.dormantIntervalHours} 小時`} | 排空模式：${cliArgs.drainAll ? '開啟 (--drain-all)' : '單批上限'}`,
  );
  if (cliArgs.onlyPageIds) {
    console.log(`模式：指定粉專精準更新 (--page=${cliArgs.onlyPageIds.join(',')})`);
  } else if (cliArgs.fullSweep) {
    console.log(`模式：全台中深度掃描 (--full-sweep, track=${cliArgs.sweepTrack})`);
  } else if (cliArgs.auditOnly) {
    console.log(`模式：僅審核待審佇列 (--audit-only${cliArgs.drainAll ? ' --drain-all' : ''})`);
  }

  try {
    const { summary, meta } = await runPipeline(config, cliArgs);
    console.log('\n=== 執行完成摘要 ===');
    console.log(JSON.stringify(summary, null, 2));
    console.log(`\n最新統計 (台灣時間 ${meta.last_updated})：`);
    console.log(
      `  投放中廣告：${meta.counts.active_ads} 組（含多版本 ${meta.counts.active_variants} 筆）| 已下架：${meta.counts.ended_ads} 組 | 待審佇列：${meta.counts.pending_queue} 筆`,
    );
  } catch (err) {
    console.error('\n[FATAL]', err);
    process.exit(1);
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isDirectRun) {
  await main();
}

#!/usr/bin/env node
import { getConfig, loadDotEnv } from '../config/env.js';
import { runPipeline } from '../pipeline/run-pipeline.js';

loadDotEnv();

function parseCliArgs(argv) {
  const args = {
    skipDiscovery: false,
    discoverOnly: false,
    auditOnly: false,
    fullSweep: false,
    sweepTrack: 'all',
    maxQueries: null,
    moiCsvPath: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--skip-discovery') args.skipDiscovery = true;
    else if (token === '--discover-only') args.discoverOnly = true;
    else if (token === '--audit-only') args.auditOnly = true;
    else if (token === '--full-sweep') args.fullSweep = true;
    else if (token === '--sweep-track' && argv[i + 1]) {
      args.sweepTrack = argv[++i].toLowerCase();
    } else if (token.startsWith('--sweep-track=')) {
      args.sweepTrack = token.split('=')[1].toLowerCase();
    } else if (token === '--max-queries' && argv[i + 1]) {
      args.maxQueries = Number.parseInt(argv[++i], 10) || null;
    } else if (token.startsWith('--max-queries=')) {
      args.maxQueries = Number.parseInt(token.split('=')[1], 10) || null;
    } else if (token === '--moi-csv' && argv[i + 1]) {
      args.moiCsvPath = argv[++i];
    } else if (token === '--help' || token === '-h') {
      console.log(`
台中新建案 Meta 付費廣告追蹤爬蟲 (v3)

用法：
  npm run crawl                                完整執行（優先輪流審核 pending → Layer 1 已知粉專 → Layer 2 四軌發現 → Layer 3 Gemini 審核）
  npm run discover:sweep                       全台中深度掃描（一次掃完全部 Track A/B/C 關鍵字＋輪流審核新粉專，自動定期重啟 Chromium）
  npm run discover:sweep -- --sweep-track c    僅全掃 Track C（全台中 29 區 × 重劃區 × 04-2/04-3 市話）
  npm run discover:sweep -- --max-queries 60   限制本次深度掃描最多跑 60 組關鍵字
  npm run crawl -- --skip-discovery            僅抓 Layer 1 已知粉專 + Gemini 審核
  npm run crawl -- --discover-only             僅跑 Layer 2 Discovery (Track A/B/C) 寫入 pending.json
  npm run crawl -- --audit-only                僅以粉專輪流方式消化 data/pending.json 呼叫 Gemini 審核
  npm run crawl -- --moi-csv <path>            同步匯入內政部預售屋備查清冊 CSV 後執行
`);
      process.exit(0);
    }
  }
  return args;
}

const cliArgs = parseCliArgs(process.argv.slice(2));
const config = getConfig();

console.log('=== 台中新建案 Meta 付費廣告追蹤系統 v3 ===');
console.log(`儲存模式：${config.r2.enabled ? 'Cloudflare R2 (AWS SigV4)' : '本機 web/media/ 模式'}`);
console.log(`Gemini 模型：${config.gemini.primaryModel} (備援：${config.gemini.fallbackModel})`);
if (cliArgs.fullSweep) {
  console.log(`模式：全台中深度掃描 (--full-sweep, track=${cliArgs.sweepTrack})`);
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

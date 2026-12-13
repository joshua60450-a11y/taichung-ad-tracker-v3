#!/usr/bin/env node
import { PAGE_CATEGORIES, TAICHUNG_DISTRICTS } from '../config/constants.js';
import { getConfig, loadDotEnv } from '../config/env.js';
import { resolveCanonicalPageId } from '../crawler/resolve-page-id.js';
import { buildSystemMeta } from '../pipeline/run-pipeline.js';
import { StateStore } from '../pipeline/state-store.js';

loadDotEnv();

function printHelp() {
  console.log(`
Track D 手動新增／更新追蹤粉專工具 (npm run add-page)

用法：
  npm run add-page -- <view_all_page_id | Meta廣告檔案庫網址 | FB粉專網址 | profile.php?id=615...> [選項]

選項：
  --category <type>     分類：taichung_project | multi_city_developer | manual_watchlist | rejected（預設：manual_watchlist）
  --name <page_name>    粉專顯示名稱
  --project <name>      建案名稱（例：雙橡園4117）
  --developer <name>    建商／代銷名稱（例：雙橡園開發）
  --district <區>       台中 29 行政區之一（例：西屯區）
  --zone <重劃區>       重劃區／生活圈（例：十四期重劃區）
  --notes <文字>        備註
  --requires-auth       標記為受限粉專（需透過本機 Facebook 登入憑證抓取，例如華固建設）
  --no-requires-auth    取消受限粉專標記

範例：
  npm run add-page -- "https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=TW&view_all_page_id=108372615294012" --category taichung_project --project "精銳WORLD" --district "西屯區"
  npm run add-page -- "https://www.facebook.com/profile.php?id=61551234567890" --category taichung_project --project "惠宇MY PARK" --district "南屯區"
  npm run add-page -- 1243655765747690 --category multi_city_developer --name "華固建設" --developer "華固建設" --requires-auth
  npm run add-page -- 112233445566 --category rejected --notes "彰化員林建案"
`);
}

function parseArgs(argv) {
  const opts = {
    input: null,
    category: 'manual_watchlist',
    page_name: '',
    project_name: '',
    developer: '',
    district: '',
    zone: '',
    notes: '',
    requires_auth: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else if (arg === '--category' && argv[i + 1]) {
      opts.category = argv[++i];
    } else if (arg === '--name' && argv[i + 1]) {
      opts.page_name = argv[++i];
    } else if (arg === '--project' && argv[i + 1]) {
      opts.project_name = argv[++i];
    } else if (arg === '--developer' && argv[i + 1]) {
      opts.developer = argv[++i];
    } else if (arg === '--district' && argv[i + 1]) {
      opts.district = argv[++i];
    } else if (arg === '--zone' && argv[i + 1]) {
      opts.zone = argv[++i];
    } else if (arg === '--notes' && argv[i + 1]) {
      opts.notes = argv[++i];
    } else if (arg === '--requires-auth') {
      opts.requires_auth = true;
    } else if (arg === '--no-requires-auth') {
      opts.requires_auth = false;
    } else if (!arg.startsWith('-') && !opts.input) {
      opts.input = arg;
    }
  }

  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.input) {
  printHelp();
  process.exit(1);
}

if (!PAGE_CATEGORIES.includes(opts.category)) {
  console.error(`無效的 --category：${opts.category}。允許值：${PAGE_CATEGORIES.join(', ')}`);
  process.exit(1);
}

if (opts.district && !TAICHUNG_DISTRICTS.includes(opts.district)) {
  console.error(`無效的台中行政區 --district：${opts.district}。請使用台中市 29 行政區標準名稱。`);
  process.exit(1);
}

const config = getConfig();
const stateStore = new StateStore(config.paths);

console.log(`正在解析並反查真實 view_all_page_id：${opts.input}`);
try {
  const resolved = await resolveCanonicalPageId(opts.input, { playwrightFallback: true });
  const pagePayload = {
    page_id: resolved.pageId,
    page_name: opts.page_name || resolved.pageName || '',
    category: opts.category,
    project_name: opts.project_name,
    developer: opts.developer,
    district: opts.district,
    zone: opts.zone,
    notes: opts.notes,
    converted_from_profile_id: resolved.convertedFromProfileId,
    resolved_source: resolved.source,
    discovered_via: 'track_d_manual',
  };
  if (opts.requires_auth !== undefined) {
    pagePayload.requires_auth = opts.requires_auth;
  }
  const record = stateStore.upsertPage(pagePayload);

  const meta = buildSystemMeta({ stateStore, config });
  stateStore.saveMeta(meta);

  console.log('\n✓ 已成功寫入 data/pages.json：');
  console.log(JSON.stringify(record, null, 2));
  if (resolved.convertedFromProfileId && resolved.convertedFromProfileId !== resolved.pageId) {
    console.log(
      `\n  [自動轉換] 已將 profile.php?id=${resolved.convertedFromProfileId} 反查轉換為真實 view_all_page_id=${resolved.pageId} (${resolved.source})`,
    );
  }
} catch (err) {
  console.error(`\n[ERROR] ${err.message}`);
  process.exit(1);
}

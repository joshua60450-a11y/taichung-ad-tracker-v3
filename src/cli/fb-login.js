#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { getConfig, loadDotEnv } from '../config/env.js';
import {
  ensureSecureFilePermissions,
  inspectStorageStateFile,
  isContextAuthenticated,
} from '../crawler/fb-auth.js';
import { launchCrawlerBrowser } from '../crawler/meta-ad-library.js';

loadDotEnv();

function printHelp() {
  console.log(`
Facebook 登入狀態管理工具 (npm run fb-login) — 用於受限粉專（例如華固建設）

用法：
  npm run fb-login              開啟 Chromium 視窗登入 Facebook，並將狀態存至本機 .cache/fb-storage-state.json
  npm run fb-login -- --status  檢查目前本機登入憑證是否有效、是否過期與目前 FB_AUTH_MODE
  npm run fb-login -- --logout  清除本機保存的 Facebook 登入憑證
  npm run fb-login -- --help    顯示此說明

安全性提醒：
  1. 建議使用專供觀測的「備用 Facebook 帳號」登入。
  2. 登入狀態僅存放在本機 .cache/fb-storage-state.json（權限 600，已列入 .gitignore 絕不推送到 GitHub）。
  3. 預設 FB_AUTH_MODE=gated_only 只對受限粉專使用此憑證，其餘 370+ 個公開粉專仍以未登入模式抓取。
`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const argv = process.argv.slice(2);
const config = getConfig();
const { mode, storageStatePath } = config.crawler.fbAuth;

if (argv.includes('--help') || argv.includes('-h')) {
  printHelp();
  process.exit(0);
}

if (argv.includes('--status')) {
  const status = inspectStorageStateFile(storageStatePath);
  console.log('=== Facebook 受限粉專登入狀態檢查 ===');
  console.log(`  模式 (FB_AUTH_MODE)：${mode}`);
  console.log(`  憑證路徑：${storageStatePath}`);
  if (status.valid) {
    console.log(`  憑證狀態：✓ 已就緒（包含 ${status.cookieCount} 個 Facebook Cookie，更新於 ${status.updatedAt}）`);
  } else if (status.expired) {
    console.log(`  憑證狀態：⚠ 已過期（請重新執行 npm run fb-login）`);
  } else {
    console.log(`  憑證狀態：✗ 尚未設定或無效（原因：${status.reason}，請執行 npm run fb-login）`);
  }
  process.exit(0);
}

if (argv.includes('--logout') || argv.includes('--clear')) {
  if (fs.existsSync(storageStatePath)) {
    fs.unlinkSync(storageStatePath);
    console.log(`✓ 已清除本機 Facebook 登入憑證：${storageStatePath}`);
  } else {
    console.log('本機目前未存放任何 Facebook 登入憑證。');
  }
  process.exit(0);
}

console.log('==============================================================');
console.log(' 台中新建案 Meta 廣告追蹤系統 — Facebook 本機安全登入設定');
console.log('==============================================================');
console.log('【說明與安全建議】');
console.log('  • 建議使用「備用 Facebook 帳號」進行登入，以降低主帳號風控風險。');
console.log(`  • 登入 Cookie 僅儲存於本機（權限 0600，絕不進入 Git）：${storageStatePath}`);
console.log(`  • 預設模式 FB_AUTH_MODE=${mode} 只會針對未登入被隱藏的受限粉專才帶入登入狀態。`);
console.log('\n即將開啟瀏覽器視窗，請在視窗中完成 Facebook 登入（最長等待 5 分鐘）...');

const { browser, context } = await launchCrawlerBrowser({
  headless: false,
  blockHeavyAssets: false,
});

try {
  const page = await context.newPage();
  await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 45_000 });

  const deadline = Date.now() + 5 * 60 * 1000;
  let loggedIn = false;

  while (Date.now() < deadline) {
    if (!browser.isConnected()) {
      throw new Error('瀏覽器視窗已關閉，尚未完成登入。');
    }

    const curUrl = page.url();
    const onAuthGate = /\/(?:login|checkpoint|two_step_verification|recover)\b/i.test(curUrl);
    const hasCookies = await isContextAuthenticated(context);

    if (hasCookies && !onAuthGate) {
      loggedIn = true;
      break;
    }

    await sleep(1500);
  }

  if (!loggedIn) {
    throw new Error('等待登入逾時（超過 5 分鐘），請重新執行 npm run fb-login。');
  }

  console.log('✓ 偵測到 Facebook 登入成功，正在驗證 Meta Ad Library 存取狀態...');
  await page.goto(
    'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=TW&media_type=all',
    { waitUntil: 'domcontentloaded', timeout: 45_000 },
  );
  await page.waitForTimeout(2500);

  const stillAuthenticated = await isContextAuthenticated(context);
  if (!stillAuthenticated) {
    throw new Error('進入 Meta Ad Library 後登入憑證無效，請重試。');
  }

  fs.mkdirSync(path.dirname(storageStatePath), { recursive: true });
  await context.storageState({ path: storageStatePath });
  ensureSecureFilePermissions(storageStatePath);

  console.log(`\n✓ 已安全保存登入憑證（權限 0600）：${storageStatePath}`);
  console.log('接下來可執行以下指令測試抓回受限粉專（例如華固建設）：');
  console.log('  npm run crawl -- --page 1243655765747690');
} catch (err) {
  console.error(`\n[ERROR] ${err.message}`);
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => {});
}

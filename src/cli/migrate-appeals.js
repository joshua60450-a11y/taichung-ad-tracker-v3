#!/usr/bin/env node
import { APPEAL_CATEGORIES, migrateAdAppeals } from '../config/constants.js';
import { getConfig, loadDotEnv } from '../config/env.js';
import { StateStore } from '../pipeline/state-store.js';

loadDotEnv();

/**
 * Migrates legacy appeal categories in `web/data/ads.json` to the 11 standardized appeals
 * WITHOUT re-running Gemini (`npm run migrate-appeals`).
 */
export function migrateAdsAppealsFile(config, { dryRun = false } = {}) {
  const stateStore = new StateStore(config.paths);
  const ads = stateStore.loadPublishedAds();

  let changedCount = 0;
  const distribution = Object.fromEntries(APPEAL_CATEGORIES.map((c) => [c, 0]));
  const updatedAds = ads.map((ad) => {
    const { ad: migrated, changed } = migrateAdAppeals(ad);
    if (changed) changedCount += 1;
    if (distribution[migrated.primary_appeal] !== undefined) {
      distribution[migrated.primary_appeal] += 1;
    }
    return migrated;
  });

  if (!dryRun && changedCount > 0) {
    stateStore.savePublishedAds(updatedAds);
  }

  return {
    total: ads.length,
    changedCount,
    unchangedCount: ads.length - changedCount,
    dryRun,
    primaryDistribution: distribution,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`
核心訴求分類免重跑 Gemini 升級工具 (npm run migrate-appeals)

將既有的 web/data/ads.json 舊訴求分類對映轉換為新版 11 項標準訴求：
  ${APPEAL_CATEGORIES.join(' / ')}

用法：
  npm run migrate-appeals              直接轉換並原子寫回 web/data/ads.json
  npm run migrate-appeals -- --dry-run 預覽轉換筆數與分佈（不寫入檔案）
`);
    process.exit(0);
  }

  const dryRun = argv.includes('--dry-run');
  const config = getConfig();
  const result = migrateAdsAppealsFile(config, { dryRun });

  console.log('=== 訴求分類升級結果 ===');
  console.log(`模式：${dryRun ? 'Dry-Run 預覽（未寫入）' : '已寫回 web/data/ads.json'}`);
  console.log(`總筆數：${result.total} | 已轉換：${result.changedCount} | 無需變更：${result.unchangedCount}`);
  console.log('主訴求分佈：', JSON.stringify(result.primaryDistribution, null, 2));
}

#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { getConfig, loadDotEnv } from '../config/env.js';
import { buildSystemMeta } from '../pipeline/run-pipeline.js';
import { StateStore } from '../pipeline/state-store.js';
import { guessMimeFromPath } from '../storage/media-store.js';
import { R2Client } from '../storage/r2-client.js';

loadDotEnv();

/**
 * One-click migration from local `web/media/` mode to Cloudflare R2 (`npm run migrate-r2`).
 *
 * Scans `web/data/ads.json` for local `media/<ad_id>/<file>` paths, uploads each file to R2
 * via native AWS SigV4, rewrites URLs to R2 public URLs atomically, and optionally deletes
 * local copies when `--clean-local` is passed.
 */
export async function migrateLocalMediaToR2(
  config,
  { dryRun = false, cleanLocal = false, fetchImpl = globalThis.fetch, logger = console } = {},
) {
  if (!config.r2?.enabled) {
    throw new Error(
      '尚未設定完整的 Cloudflare R2 環境變數（R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET / R2_PUBLIC_URL）。請先參閱 docs/R2_SETUP.md 完成設定。',
    );
  }

  const stateStore = new StateStore(config.paths);
  const r2Client = new R2Client(config.r2, { fetchImpl });
  const ads = stateStore.loadPublishedAds();

  const stats = {
    adsScanned: ads.length,
    filesMigrated: 0,
    filesSkippedMissing: 0,
    filesCleaned: 0,
    dryRun,
  };

  const migrateRelPath = async (adId, relPath) => {
    if (!relPath || !relPath.startsWith('media/')) return relPath;
    const absPath = path.join(config.paths.webDir, relPath);
    if (!fs.existsSync(absPath)) {
      stats.filesSkippedMissing += 1;
      logger.warn?.(`  [skip] Local file not found: ${relPath}`);
      return relPath;
    }

    const fileName = path.basename(absPath);
    const key = `ads/${adId}/${fileName}`;

    if (dryRun) {
      stats.filesMigrated += 1;
      return r2Client.getPublicObjectUrl(key);
    }

    const buffer = fs.readFileSync(absPath);
    const mimeType = guessMimeFromPath(absPath);
    const uploaded = await r2Client.putObject(key, buffer, mimeType);
    stats.filesMigrated += 1;

    if (cleanLocal) {
      fs.unlinkSync(absPath);
      stats.filesCleaned += 1;
    }
    return uploaded.publicUrl;
  };

  const updatedAds = [];
  for (const ad of ads) {
    const adId = String(ad.ad_archive_id);
    const nextImages = [];
    for (const img of ad.images || []) {
      nextImages.push(await migrateRelPath(adId, img));
    }
    const nextVideo = ad.video_url ? await migrateRelPath(adId, ad.video_url) : null;
    const nextPoster = ad.video_poster_url
      ? await migrateRelPath(adId, ad.video_poster_url)
      : null;

    updatedAds.push({
      ...ad,
      images: nextImages,
      video_url: nextVideo,
      video_poster_url: nextPoster,
      media_storage: dryRun ? ad.media_storage : 'r2',
    });
  }

  if (!dryRun && updatedAds.length > 0) {
    stateStore.savePublishedAds(updatedAds);
    const meta = buildSystemMeta({ stateStore, config });
    stateStore.saveMeta(meta);
  }

  return stats;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`
一鍵搬遷本機 web/media/ 媒體至 Cloudflare R2 (npm run migrate-r2)

用法：
  npm run migrate-r2                    上傳全部本機媒體並改寫 web/data/ads.json 為 R2 網址
  npm run migrate-r2 -- --dry-run       預覽將搬遷的檔案與對應 R2 網址（不實際上傳）
  npm run migrate-r2 -- --clean-local   上傳成功後自動刪除本機 web/media/ 舊檔
`);
    process.exit(0);
  }

  const config = getConfig();
  try {
    const stats = await migrateLocalMediaToR2(config, {
      dryRun: argv.includes('--dry-run'),
      cleanLocal: argv.includes('--clean-local'),
    });
    console.log('✓ R2 搬遷完成：', JSON.stringify(stats, null, 2));
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    process.exit(1);
  }
}

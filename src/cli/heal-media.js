#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config/env.js';
import {
  buildAdLibraryUrl,
  crawlAdLibraryTarget,
  launchCrawlerBrowser,
} from '../crawler/meta-ad-library.js';
import { MediaStore } from '../storage/media-store.js';

export function isAdMissingMedia(ad) {
  if (!ad || typeof ad !== 'object') return false;
  if (ad.status !== 'active') return false;
  const hasImages = Array.isArray(ad.images) && ad.images.length > 0;
  const hasVideo = Boolean(ad.video_url || ad.video_poster_url);
  return !hasImages && !hasVideo;
}

export function groupMissingMediaAdsByPage(ads, { limitPages = 25 } = {}) {
  const byPage = new Map();
  for (const ad of Array.isArray(ads) ? ads : []) {
    if (!isAdMissingMedia(ad)) continue;
    const pageId = String(ad.page_id || '').trim();
    if (!pageId) continue;
    if (!byPage.has(pageId)) {
      byPage.set(pageId, {
        pageId,
        pageName: ad.page_name || ad.project_name || pageId,
        ads: [],
      });
    }
    byPage.get(pageId).ads.push(ad);
  }
  const groups = Array.from(byPage.values());
  groups.sort((a, b) => b.ads.length - a.ads.length);
  return limitPages > 0 ? groups.slice(0, limitPages) : groups;
}

function parseArgs(argv) {
  let limitPages = 25;
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--limit' && argv[i + 1]) {
      limitPages = Math.max(1, Number.parseInt(argv[i + 1], 10) || 25);
      i += 1;
    } else if (argv[i] === '--dry-run') {
      dryRun = true;
    }
  }
  return { limitPages, dryRun };
}

async function main() {
  const { limitPages, dryRun } = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const adsFile = config.paths.webAdsFile;

  if (!fs.existsSync(adsFile)) {
    console.log('[heal-media] web/data/ads.json not found; nothing to heal.');
    return;
  }

  const ads = JSON.parse(fs.readFileSync(adsFile, 'utf8'));
  const groups = groupMissingMediaAdsByPage(ads, { limitPages });
  const totalMissing = (Array.isArray(ads) ? ads : []).filter(isAdMissingMedia).length;

  console.log(
    `[heal-media] Found ${totalMissing} active ad(s) missing media; patrolling top ${groups.length} page(s) (limit=${limitPages})...`,
  );

  if (groups.length === 0 || dryRun) {
    return;
  }

  const mediaStore = new MediaStore({
    webMediaDir: config.paths.webMediaDir,
    cacheMediaDir: config.paths.cacheMediaDir,
    r2: config.r2,
  });

  const adById = new Map(ads.map((a) => [String(a.ad_archive_id), a]));
  const { browser, context } = await launchCrawlerBrowser(config.crawler);
  let healedCount = 0;

  try {
    const page = await context.newPage();
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i];
      const url = buildAdLibraryUrl({
        pageId: group.pageId,
        country: config.crawler.pageCountry || 'ALL',
        activeStatus: 'active',
      });
      console.log(
        `[heal-media] (${i + 1}/${groups.length}) Crawling ${group.pageName} (${group.pageId}) for ${group.ads.length} missing ad(s)...`,
      );
      try {
        const result = await crawlAdLibraryTarget(page, url, {
          maxAds: 120,
          scrollRounds: 4,
          delayMs: config.crawler.delayMs,
        });
        const freshById = new Map(
          (result?.ads || []).map((fa) => [String(fa.ad_archive_id), fa]),
        );

        for (const targetAd of group.ads) {
          const fresh = freshById.get(String(targetAd.ad_archive_id));
          if (!fresh) continue;
          const persisted = await mediaStore.persistAdMedia(fresh, { cacheOnly: false });
          const hasNewImages = Array.isArray(persisted.images) && persisted.images.length > 0;
          const hasNewVideo = Boolean(persisted.video_url || persisted.video_poster_url);
          if (!hasNewImages && !hasNewVideo) continue;

          const stored = adById.get(String(targetAd.ad_archive_id));
          if (stored) {
            if (hasNewImages) stored.images = persisted.images;
            if (persisted.video_url) stored.video_url = persisted.video_url;
            if (persisted.video_poster_url) stored.video_poster_url = persisted.video_poster_url;
            if (persisted.media_type) stored.media_type = persisted.media_type;
            healedCount += 1;
          }
        }
      } catch (err) {
        console.warn(`[heal-media] Failed page ${group.pageId}: ${err.message}`);
      }
    }
  } finally {
    await browser.close();
  }

  if (healedCount > 0) {
    const tmpFile = `${adsFile}.tmp`;
    fs.writeFileSync(tmpFile, `${JSON.stringify(ads, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpFile, adsFile);
    console.log(`[heal-media] ✓ Healed media for ${healedCount} ad(s) and updated ${path.basename(adsFile)}.`);
  } else {
    console.log('[heal-media] No additional media could be recovered in this patrol.');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('[heal-media] Fatal error:', err);
    process.exit(1);
  });
}

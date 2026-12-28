import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT_DIR } from '../src/config/env.js';
import {
  getAdMissingMediaFlags,
  getPageCooldownHours,
  groupMissingMediaAdsByPage,
  healMissingMedia,
  healSingleAdMedia,
  isAdMissingMedia,
  parseHealCliArgs,
} from '../src/cli/heal-media.js';
import { StateStore } from '../src/pipeline/state-store.js';
import { MediaStore } from '../src/storage/media-store.js';

function makeTempConfig(tmpDir) {
  return {
    rootDir: tmpDir,
    paths: {
      pagesFile: path.join(tmpDir, 'data', 'pages.json'),
      pendingFile: path.join(tmpDir, 'data', 'pending.json'),
      rejectedAdsFile: path.join(tmpDir, 'data', 'rejected-ads.json'),
      discoveryStateFile: path.join(tmpDir, 'data', 'discovery-state.json'),
      cacheMediaDir: path.join(tmpDir, '.cache', 'media'),
      fbStorageStateFile: path.join(tmpDir, '.cache', 'fb-storage-state.json'),
      webDir: path.join(tmpDir, 'web'),
      webDataDir: path.join(tmpDir, 'web', 'data'),
      webAdsFile: path.join(tmpDir, 'web', 'data', 'ads.json'),
      webMetaFile: path.join(tmpDir, 'web', 'data', 'meta.json'),
      webMediaDir: path.join(tmpDir, 'web', 'media'),
    },
    r2: { enabled: false },
    crawler: {
      headless: true,
      pageCountry: 'ALL',
      maxScrolls: 80,
      scrollWaitMs: 1800,
      blockHeavyAssets: true,
      fbAuth: {
        mode: 'gated_only',
        storageStatePath: path.join(tmpDir, '.cache', 'fb-storage-state.json'),
        authDelayMs: 3000,
      },
    },
  };
}

function makeAuditedAd(overrides = {}) {
  return {
    ad_archive_id: 'ad_default',
    page_id: 'page_1',
    page_name: '測試建案粉專',
    project_name: '測試建案',
    status: 'active',
    is_active: true,
    media_type: 'image',
    images: [],
    video_url: null,
    video_poster_url: null,
    media_storage: 'local',
    is_taichung_new_project: true,
    gemini_audited: true,
    district: '北屯區',
    ...overrides,
  };
}

describe('Media Healer Patrol (src/cli/heal-media.js)', () => {
  it('identifies active missing-media ads (including poster-only and posterless videos) and computes exponential backoff cooldowns up to 48h', () => {
    assert.equal(isAdMissingMedia(makeAuditedAd()), true);
    assert.deepEqual(getAdMissingMediaFlags(makeAuditedAd()), {
      missingImages: true,
      missingVideo: false,
      missingPoster: false,
    });
    assert.equal(isAdMissingMedia(makeAuditedAd({ status: 'ended' })), false);
    assert.equal(isAdMissingMedia(makeAuditedAd({ images: ['media/1/img_1.jpg'] })), false);
    assert.equal(
      isAdMissingMedia(makeAuditedAd({ media_type: 'video', video_poster_url: 'media/1/poster.jpg' })),
      true,
    );
    assert.deepEqual(
      getAdMissingMediaFlags(makeAuditedAd({ media_type: 'video', video_poster_url: 'media/1/poster.jpg' })),
      { missingImages: false, missingVideo: true, missingPoster: false },
    );
    assert.equal(
      isAdMissingMedia(makeAuditedAd({ media_type: 'video', video_url: 'https://r2.example/v.mp4' })),
      true,
    );
    assert.deepEqual(
      getAdMissingMediaFlags(makeAuditedAd({ media_type: 'video', video_url: 'https://r2.example/v.mp4' })),
      { missingImages: false, missingVideo: false, missingPoster: true },
    );
    assert.equal(
      isAdMissingMedia(
        makeAuditedAd({
          media_type: 'video',
          video_poster_url: 'media/1/poster.jpg',
          video_url: 'https://r2.example/v.mp4',
        }),
      ),
      false,
    );
    assert.deepEqual(
      getAdMissingMediaFlags(
        makeAuditedAd({ media_type: 'unknown', images: [], video_poster_url: 'media/1/poster.jpg' }),
      ),
      { missingImages: true, missingVideo: true, missingPoster: false },
    );
    assert.deepEqual(
      getAdMissingMediaFlags(
        makeAuditedAd({ media_type: 'image', images: ['media/1/img_1.jpg'], video_url: 'media/1/v.mp4' }),
      ),
      { missingImages: false, missingVideo: false, missingPoster: true },
    );

    assert.equal(getPageCooldownHours(0, 6), 0);
    assert.equal(getPageCooldownHours(1, 6), 6);
    assert.equal(getPageCooldownHours(2, 6), 12);
    assert.equal(getPageCooldownHours(3, 6), 24);
    assert.equal(getPageCooldownHours(4, 6), 48);
    assert.equal(getPageCooldownHours(9, 6), 48);
  });

  it('sorts never-attempted pages first, filters pages in cooldown unless forced, and parses CLI args', () => {
    const now = new Date('2026-12-14T16:00:00+08:00');
    const ads = [
      makeAuditedAd({ ad_archive_id: 'a1', page_id: 'p_cool' }),
      makeAuditedAd({ ad_archive_id: 'a2', page_id: 'p_cool' }),
      makeAuditedAd({ ad_archive_id: 'a3', page_id: 'p_old' }),
      makeAuditedAd({ ad_archive_id: 'a4', page_id: 'p_never_small' }),
      makeAuditedAd({ ad_archive_id: 'a5', page_id: 'p_never_big' }),
      makeAuditedAd({ ad_archive_id: 'a6', page_id: 'p_never_big' }),
    ];

    const state = {
      pages: {
        p_cool: { last_attempted_at: '2026-12-14T14:00:00+08:00', consecutive_misses: 1 }, // 2h ago < 6h
        p_old: { last_attempted_at: '2026-12-14T08:00:00+08:00', consecutive_misses: 1 }, // 8h ago >= 6h
      },
    };

    const grouped = groupMissingMediaAdsByPage(ads, { limitPages: 25, state, cooldownHours: 6, now });
    assert.deepEqual(
      grouped.map((g) => g.pageId),
      ['p_never_big', 'p_never_small', 'p_old'],
    );

    const limited = groupMissingMediaAdsByPage(ads, { limitPages: 2, state, cooldownHours: 6, now });
    assert.deepEqual(
      limited.map((g) => g.pageId),
      ['p_never_big', 'p_never_small'],
    );

    const forced = groupMissingMediaAdsByPage(ads, {
      limitPages: 25,
      state,
      cooldownHours: 6,
      now,
      force: true,
    });
    assert.equal(forced.length, 4);

    const parsed = parseHealCliArgs(['--limit=10', '--cooldown-hours', '12', '--page', '123', '--force', '--dry-run']);
    assert.deepEqual(parsed, {
      limitPages: 10,
      cooldownHours: 12,
      onlyPageIds: ['123'],
      force: true,
      dryRun: true,
      help: false,
    });
  });

  it('heals missing image and video ads atomically via StateStore + MediaStore, records cooldowns, and cleans cache', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-healer-'));
    try {
      const config = makeTempConfig(tmpDir);
      const stateStore = new StateStore(config.paths);
      stateStore.savePages({
        pages: {
          page_img: { page_id: 'page_img', page_name: '圖片建案', category: 'taichung_project' },
          page_vid: { page_id: 'page_vid', page_name: '影片建案', category: 'taichung_project' },
          page_miss: { page_id: 'page_miss', page_name: '無圖建案', category: 'taichung_project' },
        },
      });
      stateStore.savePublishedAds([
        makeAuditedAd({ ad_archive_id: 'ad_img', page_id: 'page_img', media_type: 'image' }),
        makeAuditedAd({ ad_archive_id: 'ad_vid', page_id: 'page_vid', media_type: 'video' }),
        makeAuditedAd({ ad_archive_id: 'ad_miss', page_id: 'page_miss', media_type: 'image' }),
      ]);

      const fakeBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const mediaStore = new MediaStore(config, {
        fetchImpl: async (url) => ({
          ok: true,
          headers: {
            get: () => (url.endsWith('.mp4') ? 'video/mp4' : 'image/png'),
          },
          arrayBuffer: async () => fakeBytes,
        }),
      });

      const logs = [];
      const logger = {
        log: (m) => logs.push(m),
        warn: (m) => logs.push(m),
      };

      const crawlCalls = [];
      const t0 = new Date('2026-12-14T16:15:00+08:00');

      // 1. Dry-run performs 0 crawls and leaves ads untouched
      const dryRes = await healMissingMedia({
        config,
        dryRun: true,
        mediaStoreOverride: mediaStore,
        crawlPageImpl: async () => {
          throw new Error('Should not crawl during --dry-run');
        },
        logger,
        now: t0,
      });
      assert.deepEqual(dryRes, {
        totalMissing: 3,
        eligiblePages: 3,
        patrolledPages: 0,
        healedCount: 0,
        rateLimited: false,
      });

      // 2. Real patrol heals page_img and page_vid, misses page_miss
      const run1 = await healMissingMedia({
        config,
        mediaStoreOverride: mediaStore,
        crawlPageImpl: async ({ pageId }) => {
          crawlCalls.push(pageId);
          if (pageId === 'page_img') {
            return {
              ads: [
                {
                  ad_archive_id: 'ad_img',
                  source_image_urls: [
                    'https://scontent.example/1.png',
                    'https://scontent.example/2.png',
                  ],
                },
              ],
            };
          }
          if (pageId === 'page_vid') {
            return {
              ads: [
                {
                  ad_archive_id: 'ad_vid',
                  source_video_poster_urls: ['https://scontent.example/poster.png'],
                  source_video_urls: ['https://video.example/clip.mp4'],
                },
              ],
            };
          }
          return { ads: [] };
        },
        logger,
        now: t0,
      });

      assert.deepEqual(run1, {
        totalMissing: 3,
        eligiblePages: 3,
        patrolledPages: 3,
        healedCount: 2,
        rateLimited: false,
      });
      assert.equal(crawlCalls.length, 3);

      const updatedAds = stateStore.loadPublishedAds();
      const imgAd = updatedAds.find((a) => a.ad_archive_id === 'ad_img');
      assert.equal(imgAd.images.length, 2);
      assert.equal(imgAd.media_type, 'carousel');
      assert.equal(imgAd.media_storage, 'local');
      assert.equal(fs.existsSync(path.join(config.paths.cacheMediaDir, 'ad_img')), false);

      const vidAd = updatedAds.find((a) => a.ad_archive_id === 'ad_vid');
      assert.ok(vidAd.video_poster_url);
      assert.ok(vidAd.video_url);
      assert.equal(vidAd.media_type, 'video');
      assert.equal(fs.existsSync(path.join(config.paths.cacheMediaDir, 'ad_vid')), false);

      // 3. Immediate re-run 1 hour later skips page_miss due to 6h cooldown
      const run2 = await healMissingMedia({
        config,
        mediaStoreOverride: mediaStore,
        crawlPageImpl: async ({ pageId }) => {
          crawlCalls.push(pageId);
          return { ads: [] };
        },
        logger,
        now: new Date('2026-12-14T17:15:00+08:00'),
      });
      assert.equal(run2.eligiblePages, 0);
      assert.equal(run2.patrolledPages, 0);

      // 4. Using force: true retries page_miss and resets consecutive_misses when healed
      const run3 = await healMissingMedia({
        config,
        force: true,
        mediaStoreOverride: mediaStore,
        crawlPageImpl: async () => ({
          ads: [
            {
              ad_archive_id: 'ad_miss',
              source_image_urls: ['https://scontent.example/recovered.png'],
            },
          ],
        }),
        logger,
        now: new Date('2026-12-14T17:30:00+08:00'),
      });
      assert.equal(run3.healedCount, 1);

      const stateFile = path.join(path.dirname(config.paths.cacheMediaDir), 'heal-media-state.json');
      const savedState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.equal(savedState.pages.page_miss.consecutive_misses, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stops patrol immediately on rate limit without marking unvisited pages as missed', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-healer-rl-'));
    try {
      const config = makeTempConfig(tmpDir);
      const stateStore = new StateStore(config.paths);
      stateStore.savePages({ pages: {} });
      stateStore.savePublishedAds([
        makeAuditedAd({ ad_archive_id: 'ad_a', page_id: 'p_a' }),
        makeAuditedAd({ ad_archive_id: 'ad_b', page_id: 'p_b' }),
        makeAuditedAd({ ad_archive_id: 'ad_c', page_id: 'p_c' }),
      ]);

      const fakeBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      const mediaStore = new MediaStore(config, {
        fetchImpl: async () => ({
          ok: true,
          headers: { get: () => 'image/png' },
          arrayBuffer: async () => fakeBytes,
        }),
      });

      const visited = [];
      const res = await healMissingMedia({
        config,
        mediaStoreOverride: mediaStore,
        crawlPageImpl: async ({ pageId }) => {
          visited.push(pageId);
          if (pageId === 'p_a') {
            return {
              ads: [{ ad_archive_id: 'ad_a', source_image_urls: ['https://scontent.example/a.png'] }],
            };
          }
          if (pageId === 'p_b') {
            return { ads: [], rateLimitCode: 1675004, endReason: 'rate_limited' };
          }
          throw new Error('Should not visit p_c after rate limit on p_b');
        },
        logger: { log: () => {}, warn: () => {} },
      });

      assert.deepEqual(visited, ['p_a', 'p_b']);
      assert.equal(res.rateLimited, true);
      assert.equal(res.patrolledPages, 1);
      assert.equal(res.healedCount, 1);

      const savedState = JSON.parse(
        fs.readFileSync(path.join(path.dirname(config.paths.cacheMediaDir), 'heal-media-state.json'), 'utf8'),
      );
      assert.ok(savedState.pages.p_a);
      assert.equal(savedState.pages.p_b, undefined);
      assert.equal(savedState.pages.p_c, undefined);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not poison cooldown on transient navigation_error and stops early after 2 consecutive network errors', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-healer-net-'));
    try {
      const config = makeTempConfig(tmpDir);
      const stateStore = new StateStore(config.paths);
      stateStore.savePages({ pages: {} });
      stateStore.savePublishedAds([
        makeAuditedAd({ ad_archive_id: 'ad_1', page_id: 'p_1' }),
        makeAuditedAd({ ad_archive_id: 'ad_2', page_id: 'p_2' }),
        makeAuditedAd({ ad_archive_id: 'ad_3', page_id: 'p_3' }),
      ]);

      const mediaStore = new MediaStore(config, { fetchImpl: async () => ({ ok: false }) });
      const visited = [];
      const res = await healMissingMedia({
        config,
        mediaStoreOverride: mediaStore,
        crawlPageImpl: async ({ pageId }) => {
          visited.push(pageId);
          return {
            ads: [],
            reachedEnd: false,
            endReason: 'navigation_error',
            error: 'net::ERR_INTERNET_DISCONNECTED',
          };
        },
        logger: { log: () => {}, warn: () => {} },
      });

      assert.deepEqual(visited, ['p_1', 'p_2']);
      assert.equal(res.patrolledPages, 0);
      assert.equal(res.healedCount, 0);
      assert.equal(res.rateLimited, false);

      const stateFile = path.join(path.dirname(config.paths.cacheMediaDir), 'heal-media-state.json');
      assert.equal(fs.existsSync(stateFile), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('passes CLI smoke run against live web/data/ads.json with --dry-run', () => {
    const out = execFileSync('node', [path.join(ROOT_DIR, 'src/cli/heal-media.js'), '--dry-run'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
    });
    assert.match(out, /\[heal-media\] Found \d+ active ad\(s\) missing media/);
  });

  it('healSingleAdMedia heals only missing fields, preserves existing valid assets, keeps media_type video, and ignores already-filled fields', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-healer-sel-'));
    try {
      const config = makeTempConfig(tmpDir);
      const cacheCalls = [];
      const cleanedIds = [];

      const mockMediaStore = {
        async cacheAdMedia(fresh, opts) {
          cacheCalls.push({ id: fresh.ad_archive_id, opts });
          if (fresh.ad_archive_id === 'v_poster_only') {
            return {
              images: [],
              videoPoster: { localPath: '/tmp/clobber-poster.jpg' },
              video: { localPath: '/tmp/recovered.mp4' },
            };
          }
          if (fresh.ad_archive_id === 'v_posterless') {
            return {
              images: [],
              videoPoster: { localPath: '/tmp/recovered-poster.jpg' },
              video: { localPath: '/tmp/clobber-video.mp4' },
            };
          }
          if (fresh.ad_archive_id === 'v_blank') {
            return {
              images: [],
              videoPoster: { localPath: '/tmp/step1-poster.jpg' },
              video: null,
            };
          }
          return { images: [], videoPoster: null, video: null };
        },
        async publishAdMedia(adId, cachedMedia) {
          return {
            images: [],
            video_poster_url: cachedMedia.videoPoster ? `media/${adId}/poster.jpg` : null,
            video_url: cachedMedia.video ? `media/${adId}/video.mp4` : null,
            storage_mode: 'local',
          };
        },
        cleanupAdCache(adId) {
          cleanedIds.push(adId);
        },
      };

      // 1. Poster-only video: ONLY requests video, preserves existing poster URL
      const posterOnly = makeAuditedAd({
        ad_archive_id: 'v_poster_only',
        media_type: 'video',
        video_poster_url: 'https://r2.example/orig-poster.jpg',
        video_url: null,
      });
      const r1 = await healSingleAdMedia(
        posterOnly,
        { ad_archive_id: 'v_poster_only' },
        mockMediaStore,
      );
      assert.deepEqual(r1, { healed: true, filledFields: ['video_url'] });
      assert.deepEqual(cacheCalls[0].opts, {
        includeImages: false,
        includeVideo: true,
        includePoster: false,
      });
      assert.equal(posterOnly.video_poster_url, 'https://r2.example/orig-poster.jpg');
      assert.equal(posterOnly.video_url, 'media/v_poster_only/video.mp4');
      assert.equal(posterOnly.media_type, 'video');

      // 2. Posterless video: ONLY requests poster, preserves existing video URL
      const posterless = makeAuditedAd({
        ad_archive_id: 'v_posterless',
        media_type: 'video',
        video_poster_url: null,
        video_url: 'https://r2.example/orig-video.mp4',
      });
      const r2 = await healSingleAdMedia(
        posterless,
        { ad_archive_id: 'v_posterless' },
        mockMediaStore,
      );
      assert.deepEqual(r2, { healed: true, filledFields: ['video_poster_url'] });
      assert.deepEqual(cacheCalls[1].opts, {
        includeImages: false,
        includeVideo: false,
        includePoster: true,
      });
      assert.equal(posterless.video_url, 'https://r2.example/orig-video.mp4');
      assert.equal(posterless.video_poster_url, 'media/v_posterless/poster.jpg');
      assert.equal(posterless.media_type, 'video');

      // 3. Blank video recovering poster only keeps media_type 'video'
      const blankVid = makeAuditedAd({
        ad_archive_id: 'v_blank',
        media_type: 'video',
        video_poster_url: null,
        video_url: null,
      });
      const r3 = await healSingleAdMedia(
        blankVid,
        { ad_archive_id: 'v_blank' },
        mockMediaStore,
      );
      assert.deepEqual(r3, { healed: true, filledFields: ['video_poster_url'] });
      assert.equal(blankVid.media_type, 'video');
      assert.deepEqual(getAdMissingMediaFlags(blankVid), {
        missingImages: false,
        missingVideo: true,
        missingPoster: false,
      });

      // 4. Complete ad is skipped completely without calling cacheAdMedia or cleanupAdCache
      const completeCountBefore = cacheCalls.length;
      const r4 = await healSingleAdMedia(
        posterOnly,
        { ad_archive_id: 'v_poster_only' },
        mockMediaStore,
      );
      assert.deepEqual(r4, { healed: false, filledFields: [] });
      assert.equal(cacheCalls.length, completeCountBefore);
      assert.deepEqual(cleanedIds, ['v_poster_only', 'v_posterless', 'v_blank']);

      // 5. No-op when cacheAdMedia returns only unrequested field does not count as healed
      const fakeHealerStore = {
        async cacheAdMedia() {
          return {
            images: [],
            videoPoster: { localPath: '/tmp/unrequested.jpg' },
            video: null,
          };
        },
        async publishAdMedia() {
          return {
            images: [],
            video_poster_url: 'media/v_noop/poster.jpg',
            video_url: null,
            storage_mode: 'local',
          };
        },
        cleanupAdCache() {},
      };
      const noopAd = makeAuditedAd({
        ad_archive_id: 'v_noop',
        media_type: 'video',
        video_poster_url: 'https://r2.example/existing.jpg',
        video_url: null,
      });
      const r5 = await healSingleAdMedia(noopAd, { ad_archive_id: 'v_noop' }, fakeHealerStore);
      assert.deepEqual(r5, { healed: false, filledFields: [] });
      assert.equal(noopAd.video_poster_url, 'https://r2.example/existing.jpg');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

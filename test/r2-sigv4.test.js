import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signR2Request } from '../src/storage/r2-client.js';
import { MediaStore } from '../src/storage/media-store.js';
import { migrateLocalMediaToR2 } from '../src/cli/migrate-r2.js';
import { StateStore } from '../src/pipeline/state-store.js';

describe('Cloudflare R2 Native AWS SigV4 & Dual-Mode Media Store', () => {
  it('computes deterministic AWS SigV4 Authorization header for R2 PutObject', () => {
    const signed = signR2Request({
      method: 'PUT',
      accountId: 'abcdef1234567890',
      bucket: 'taichung-ads',
      key: 'ads/12345/img_1.jpg',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLEKEY',
      body: Buffer.from('hello-r2'),
      contentType: 'image/jpeg',
      date: new Date('2026-12-09T03:00:00.000Z'),
    });

    assert.equal(
      signed.url,
      'https://abcdef1234567890.r2.cloudflarestorage.com/taichung-ads/ads/12345/img_1.jpg',
    );
    assert.equal(signed.headers['x-amz-date'], '20261209T030000Z');
    assert.match(
      signed.headers.Authorization,
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261209\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
  });

  it('operates in local web/media/ mode by default and migrates cleanly to R2 via migrateLocalMediaToR2', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-r2-'));
    const paths = {
      pagesFile: path.join(tmpDir, 'data', 'pages.json'),
      pendingFile: path.join(tmpDir, 'data', 'pending.json'),
      rejectedAdsFile: path.join(tmpDir, 'data', 'rejected-ads.json'),
      discoveryStateFile: path.join(tmpDir, 'data', 'discovery-state.json'),
      cacheMediaDir: path.join(tmpDir, '.cache', 'media'),
      webDir: path.join(tmpDir, 'web'),
      webAdsFile: path.join(tmpDir, 'web', 'data', 'ads.json'),
      webMetaFile: path.join(tmpDir, 'web', 'data', 'meta.json'),
      webMediaDir: path.join(tmpDir, 'web', 'media'),
    };

    const fakeImg = Buffer.from('fake-jpeg-bytes');
    const localConfig = {
      r2: { enabled: false },
      gemini: { primaryModel: 'gemini-3.5-flash-lite', fallbackModel: 'gemini-3.1-flash-lite' },
      paths,
    };

    const localStore = new MediaStore(localConfig, {
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => fakeImg,
      }),
    });

    assert.equal(localStore.mode, 'local');
    const cached = await localStore.cacheAdMedia({
      ad_archive_id: 'ad_local_1',
      source_image_urls: ['https://cdn.example.com/a.jpg'],
    });
    const published = await localStore.publishAdMedia('ad_local_1', cached);
    assert.deepEqual(published.images, ['media/ad_local_1/img_1.jpg']);
    assert.ok(fs.existsSync(path.join(paths.webMediaDir, 'ad_local_1', 'img_1.jpg')));

    // Save Gemini-audited ad referencing local path
    const stateStore = new StateStore(paths);
    stateStore.savePublishedAds([
      {
        ad_archive_id: 'ad_local_1',
        page_id: '1001',
        project_name: '十四期範例案',
        status: 'active',
        gemini_audited: true,
        is_taichung_new_project: true,
        images: published.images,
        video_url: null,
        video_poster_url: null,
        media_storage: 'local',
      },
    ]);

    // Now simulate adding R2 keys and running migrate-r2 --clean-local
    const uploadedUrls = [];
    const r2Config = {
      ...localConfig,
      r2: {
        enabled: true,
        accountId: 'acc123',
        accessKeyId: 'key123',
        secretAccessKey: 'sec123',
        bucket: 'tc-media',
        publicUrl: 'https://pub-demo.r2.dev',
      },
    };

    const migration = await migrateLocalMediaToR2(r2Config, {
      cleanLocal: true,
      fetchImpl: async (url, init) => {
        uploadedUrls.push({ url, method: init.method, auth: init.headers.Authorization });
        return { ok: true, headers: { get: () => '"etag123"' } };
      },
      logger: { warn: () => {} },
    });

    assert.equal(migration.filesMigrated, 1);
    assert.equal(migration.filesCleaned, 1);
    assert.equal(uploadedUrls.length, 1);
    assert.equal(uploadedUrls[0].method, 'PUT');
    assert.match(uploadedUrls[0].auth, /^AWS4-HMAC-SHA256/);

    const updatedAds = stateStore.loadPublishedAds();
    assert.deepEqual(updatedAds[0].images, ['https://pub-demo.r2.dev/ads/ad_local_1/img_1.jpg']);
    assert.equal(updatedAds[0].media_storage, 'r2');
    assert.equal(fs.existsSync(path.join(paths.webMediaDir, 'ad_local_1', 'img_1.jpg')), false);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

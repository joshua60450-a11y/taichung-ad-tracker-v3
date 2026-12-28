import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_VIDEO_BYTES,
  MediaStore,
  validateMediaBuffer,
} from '../src/storage/media-store.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP_BYTES = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
const MP4_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const WEBM_BYTES = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);

function makeTempConfig(tmpDir) {
  return {
    r2: { enabled: false },
    paths: {
      cacheMediaDir: path.join(tmpDir, '.cache', 'media'),
      webMediaDir: path.join(tmpDir, 'web', 'media'),
    },
  };
}

describe('MediaStore validation, timeout, 50MB video limit & fallback loops', () => {
  it('validateMediaBuffer rejects HTML/XML/JSON/text/empty/mismatched payloads and accepts valid images & videos', () => {
    assert.equal(validateMediaBuffer(Buffer.alloc(0), 'image/jpeg', 'image').valid, false);
    assert.equal(validateMediaBuffer(Buffer.from('<html>err</html>'), 'text/html', 'image').valid, false);
    assert.equal(validateMediaBuffer(Buffer.from('plain error'), 'text/plain', 'video').valid, false);
    assert.equal(validateMediaBuffer(Buffer.from('{"error":"denied"}'), 'application/json', 'image').valid, false);
    assert.equal(validateMediaBuffer(Buffer.from('<?xml version="1.0"?><err/>'), 'application/xml', 'image').valid, false);
    assert.equal(validateMediaBuffer(Buffer.from('<!DOCTYPE html>'), 'application/xhtml+xml', 'video').valid, false);
    assert.equal(validateMediaBuffer(Buffer.from('<svg/>'), 'image/svg+xml', 'image').valid, false);

    // Leading bytes spoofing with image/jpeg or video/mp4 Content-Type
    assert.equal(validateMediaBuffer(Buffer.from('  <!DOCTYPE html><html>403</html>'), 'image/jpeg', 'image').valid, false);
    assert.equal(validateMediaBuffer(Buffer.from('\uFEFF<html>bad</html>'), 'video/mp4', 'video').valid, false);
    assert.equal(validateMediaBuffer(Buffer.from('<?xml version="1.0"?>'), 'image/png', 'image').valid, false);
    assert.equal(validateMediaBuffer(Buffer.from(' {"code":403}'), 'video/mp4', 'video').valid, false);

    // Cross-kind mismatch
    assert.equal(validateMediaBuffer(MP4_BYTES, 'video/mp4', 'image').valid, false);
    assert.equal(validateMediaBuffer(JPEG_BYTES, 'image/jpeg', 'video').valid, false);

    // Unknown bytes with missing/generic content-type
    assert.equal(validateMediaBuffer(Buffer.from('Access Denied'), 'application/octet-stream', 'image').valid, false);
    assert.equal(validateMediaBuffer(Buffer.from('Access Denied'), '', 'video').valid, false);

    // Valid binary signatures even when Content-Type is generic or empty
    assert.equal(validateMediaBuffer(JPEG_BYTES, 'application/octet-stream', 'image').valid, true);
    assert.equal(validateMediaBuffer(PNG_BYTES, '', 'image').valid, true);
    assert.equal(validateMediaBuffer(WEBP_BYTES, '', 'image').valid, true);
    assert.equal(validateMediaBuffer(GIF_BYTES, '', 'image').valid, true);
    assert.equal(validateMediaBuffer(MP4_BYTES, 'application/octet-stream', 'video').valid, true);
    assert.equal(validateMediaBuffer(WEBM_BYTES, '', 'video').valid, true);

    // Valid declared image/video MIME with non-HTML binary bytes
    assert.equal(validateMediaBuffer(Buffer.from('fake-jpeg-bytes'), 'image/jpeg', 'image').valid, true);
    assert.equal(DEFAULT_MAX_IMAGE_BYTES, 18 * 1024 * 1024);
    assert.equal(DEFAULT_MAX_VIDEO_BYTES, 50 * 1024 * 1024);
  });

  it('downloadToCache enforces AbortController timeout, rejects HTML error pages, and validates reused cache files on disk', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mediastore-'));
    try {
      const config = makeTempConfig(tmpDir);

      // 1. Timeout via AbortController
      const slowStore = new MediaStore(config, {
        fetchImpl: async (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              reject(init.signal.reason || new Error('aborted'));
            });
          }),
      });
      await assert.rejects(
        () => slowStore.downloadToCache('ad_timeout', 'https://cdn.example/slow.jpg', 'img_1', { timeoutMs: 25 }),
        /timed out|abort/i,
      );

      // 2. HTML error page disguised as image/jpeg is rejected and never saved
      const htmlStore = new MediaStore(config, {
        fetchImpl: async () => ({
          ok: true,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
          arrayBuffer: async () => Buffer.from('<!doctype html><html>403 Forbidden</html>'),
        }),
      });
      await assert.rejects(
        () => htmlStore.downloadToCache('ad_html', 'https://cdn.example/bad.jpg', 'img_1'),
        /Invalid media/,
      );
      const badDir = path.join(config.paths.cacheMediaDir, 'ad_html');
      assert.equal(fs.existsSync(badDir) ? fs.readdirSync(badDir).length : 0, 0);

      // 3. Corrupt HTML file already on disk is deleted and re-downloaded cleanly
      const cacheDir = path.join(config.paths.cacheMediaDir, 'ad_corrupt');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'img_1.jpg'), Buffer.from('<html>stale error</html>'));

      let fetchCount = 0;
      const healStore = new MediaStore(config, {
        fetchImpl: async () => {
          fetchCount += 1;
          return {
            ok: true,
            headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
            arrayBuffer: async () => JPEG_BYTES,
          };
        },
      });
      const first = await healStore.downloadToCache('ad_corrupt', 'https://cdn.example/ok.jpg', 'img_1');
      assert.equal(first.fromCache, false);
      assert.equal(fetchCount, 1);

      const second = await healStore.downloadToCache('ad_corrupt', 'https://cdn.example/ok.jpg', 'img_1');
      assert.equal(second.fromCache, true);
      assert.equal(fetchCount, 1);

      // 4. Rejects Content-Length exceeding maxBytes before buffering body
      let arrayBufCalled = false;
      const bigStore = new MediaStore(config, {
        fetchImpl: async () => ({
          ok: true,
          headers: {
            get: (k) => {
              if (k.toLowerCase() === 'content-type') return 'video/mp4';
              if (k.toLowerCase() === 'content-length') return String(60 * 1024 * 1024);
              return null;
            },
          },
          arrayBuffer: async () => {
            arrayBufCalled = true;
            return MP4_BYTES;
          },
        }),
      });
      await assert.rejects(
        () =>
          bigStore.downloadToCache('ad_big', 'https://cdn.example/huge.mp4', 'video', {
            maxBytes: DEFAULT_MAX_VIDEO_BYTES,
          }),
        /exceeds max size/,
      );
      assert.equal(arrayBufCalled, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('cacheAdMedia tries per-slot image fallbacks, all poster URLs, HD->SD video URLs with maxVideoBytes, and respects selective include flags', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mediastore-fb-'));
    try {
      const config = makeTempConfig(tmpDir);
      const requested = [];
      const largeHdBuf = Buffer.concat([MP4_BYTES, Buffer.alloc(1024)]);

      const store = new MediaStore(config, {
        fetchImpl: async (url) => {
          requested.push(url);
          if (url === 'https://cdn.example/slot1-orig.jpg') {
            return { ok: false, status: 403, headers: { get: () => '' } };
          }
          if (url === 'https://cdn.example/slot1-resized.jpg') {
            return {
              ok: true,
              headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
              arrayBuffer: async () => JPEG_BYTES,
            };
          }
          if (url === 'https://cdn.example/slot2-orig.jpg') {
            return {
              ok: true,
              headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/png' : null) },
              arrayBuffer: async () => PNG_BYTES,
            };
          }
          if (url === 'https://cdn.example/poster-1.jpg') {
            return {
              ok: true,
              headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
              arrayBuffer: async () => Buffer.from('<html>403</html>'),
            };
          }
          if (url === 'https://cdn.example/poster-2.jpg') {
            return {
              ok: true,
              headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
              arrayBuffer: async () => JPEG_BYTES,
            };
          }
          if (url === 'https://cdn.example/video-hd.mp4') {
            return {
              ok: true,
              headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'video/mp4' : null) },
              arrayBuffer: async () => largeHdBuf,
            };
          }
          if (url === 'https://cdn.example/video-sd.mp4') {
            return {
              ok: true,
              headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'video/mp4' : null) },
              arrayBuffer: async () => MP4_BYTES,
            };
          }
          return { ok: false, status: 404, headers: { get: () => '' } };
        },
      });

      const ad = {
        ad_archive_id: 'ad_fb_1',
        source_image_urls: ['https://cdn.example/slot1-orig.jpg', 'https://cdn.example/slot2-orig.jpg'],
        source_image_fallback_urls: [['https://cdn.example/slot1-resized.jpg'], []],
        source_video_poster_urls: ['https://cdn.example/poster-1.jpg', 'https://cdn.example/poster-2.jpg'],
        source_video_urls: ['https://cdn.example/video-hd.mp4', 'https://cdn.example/video-sd.mp4'],
      };

      const cached = await store.cacheAdMedia(ad, { maxVideoBytes: 512 });
      assert.equal(cached.images.length, 2);
      assert.ok(cached.videoPoster);
      assert.ok(cached.video);
      assert.equal(cached.video.size, MP4_BYTES.length);
      assert.ok(requested.includes('https://cdn.example/slot1-orig.jpg'));
      assert.ok(requested.includes('https://cdn.example/slot1-resized.jpg'));
      assert.ok(requested.includes('https://cdn.example/poster-1.jpg'));
      assert.ok(requested.includes('https://cdn.example/poster-2.jpg'));
      assert.ok(requested.includes('https://cdn.example/video-hd.mp4'));
      assert.ok(requested.includes('https://cdn.example/video-sd.mp4'));

      // Selective flags: only download video, ignoring images/poster and cached_media images/poster
      requested.length = 0;
      const selective = await store.cacheAdMedia(
        { ...ad, ad_archive_id: 'ad_fb_2' },
        { includeImages: false, includePoster: false, includeVideo: true },
      );
      assert.equal(selective.images.length, 0);
      assert.equal(selective.videoPoster, null);
      assert.ok(selective.video);
      assert.deepEqual(requested, ['https://cdn.example/video-hd.mp4']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

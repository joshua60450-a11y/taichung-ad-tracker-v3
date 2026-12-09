import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from '../utils/fs-atomic.js';
import { R2Client } from './r2-client.js';

/**
 * Dual-Mode Media Store & 429 Pending Media Cache Manager.
 *
 * Modes:
 * - Cloudflare R2 mode (when R2_* env vars are set): uploads approved ad media via native AWS SigV4
 *   and returns absolute public R2 URLs.
 * - Local `web/media/` mode (default when R2 keys are not set): stores approved ad media under
 *   `web/media/<ad_archive_id>/...` and returns relative paths `media/<ad_archive_id>/...`
 *   so GitHub Pages serves them seamlessly.
 *
 * Pre-audit cache (`.cache/media/`):
 * - Downloads Meta CDN images/videos into `.cache/media/<ad_archive_id>/` BEFORE Gemini audit
 *   (and persists them on 429 quota exhaustion so Meta signed URL expiration never loses media!).
 */

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
};

const EXT_TO_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

export function guessMimeFromPath(filePath, fallback = 'application/octet-stream') {
  const ext = path.extname(filePath || '').toLowerCase();
  return EXT_TO_MIME[ext] || fallback;
}

export function guessExtFromMimeOrUrl(contentType, url, fallback = '.jpg') {
  const normalizedMime = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (MIME_TO_EXT[normalizedMime]) return MIME_TO_EXT[normalizedMime];
  try {
    const pathname = new URL(url).pathname;
    const ext = path.extname(pathname).toLowerCase();
    if (EXT_TO_MIME[ext]) return ext;
  } catch {
    // Ignore invalid URL
  }
  return fallback;
}

export class MediaStore {
  constructor(config, { fetchImpl = globalThis.fetch } = {}) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.mode = config.r2?.enabled ? 'r2' : 'local';
    this.r2Client = this.mode === 'r2' ? new R2Client(config.r2, { fetchImpl }) : null;
    this.cacheDir = config.paths.cacheMediaDir;
    this.webMediaDir = config.paths.webMediaDir;
  }

  /**
   * Downloads a single remote media URL into `.cache/media/<adId>/<basename>.<ext>`.
   * Reuses existing cached file if already present on disk.
   */
  async downloadToCache(adId, url, baseName, { maxBytes = 18 * 1024 * 1024 } = {}) {
    if (!url || !/^https?:\/\//i.test(url)) return null;
    const adCacheDir = path.join(this.cacheDir, String(adId));
    ensureDir(adCacheDir);

    // Reuse previously cached file for this baseName if present
    const existing = fs
      .readdirSync(adCacheDir)
      .find((f) => f.startsWith(`${baseName}.`) && fs.statSync(path.join(adCacheDir, f)).size > 0);
    if (existing) {
      const fullPath = path.join(adCacheDir, existing);
      return {
        localPath: fullPath,
        mimeType: guessMimeFromPath(fullPath),
        size: fs.statSync(fullPath).size,
        fromCache: true,
      };
    }

    const res = await this.fetchImpl(url, {
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    });
    if (!res.ok) {
      throw new Error(`Failed to download media (${res.status}): ${url.slice(0, 120)}`);
    }

    const contentType = res.headers?.get?.('content-type') || '';
    const arrayBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.length === 0) return null;
    if (buffer.length > maxBytes) {
      throw new Error(`Media exceeds max size (${buffer.length} > ${maxBytes})`);
    }

    const ext = guessExtFromMimeOrUrl(contentType, url, baseName.includes('video') ? '.mp4' : '.jpg');
    const finalMime = EXT_TO_MIME[ext] || contentType.split(';')[0].trim() || 'image/jpeg';
    const localPath = path.join(adCacheDir, `${baseName}${ext}`);
    fs.writeFileSync(localPath, buffer);

    return {
      localPath,
      mimeType: finalMime,
      size: buffer.length,
      fromCache: false,
    };
  }

  /**
   * Caches an ad's primary images, video poster, and video (if <= 18MB) into `.cache/media/<adId>/`.
   * Called before Gemini audit AND preserved whenever a 429 quota error pauses auditing.
   */
  async cacheAdMedia(ad, { maxImages = 4, includeVideo = true } = {}) {
    const adId = String(ad.ad_archive_id);
    const cached = {
      images: [],
      video: null,
      videoPoster: null,
    };

    // Preserve already-cached file paths if valid on disk
    if (ad.cached_media) {
      for (const imgPath of ad.cached_media.images || []) {
        if (imgPath && fs.existsSync(imgPath)) {
          cached.images.push({
            localPath: imgPath,
            mimeType: guessMimeFromPath(imgPath, 'image/jpeg'),
          });
        }
      }
      if (ad.cached_media.videoPoster && fs.existsSync(ad.cached_media.videoPoster)) {
        cached.videoPoster = {
          localPath: ad.cached_media.videoPoster,
          mimeType: guessMimeFromPath(ad.cached_media.videoPoster, 'image/jpeg'),
        };
      }
      if (ad.cached_media.video && fs.existsSync(ad.cached_media.video)) {
        cached.video = {
          localPath: ad.cached_media.video,
          mimeType: guessMimeFromPath(ad.cached_media.video, 'video/mp4'),
        };
      }
    }

    // Download missing images
    if (cached.images.length === 0) {
      const imageUrls = (ad.source_image_urls || []).slice(0, maxImages);
      for (let i = 0; i < imageUrls.length; i += 1) {
        try {
          const item = await this.downloadToCache(adId, imageUrls[i], `img_${i + 1}`);
          if (item) cached.images.push(item);
        } catch {
          // Continue trying remaining assets
        }
      }
    }

    // Download video poster
    if (!cached.videoPoster && (ad.source_video_poster_urls || []).length > 0) {
      try {
        cached.videoPoster = await this.downloadToCache(
          adId,
          ad.source_video_poster_urls[0],
          'poster',
        );
      } catch {
        // Ignore
      }
    }

    // Download video (for multimodal analysis & storage)
    if (includeVideo && !cached.video && (ad.source_video_urls || []).length > 0) {
      try {
        cached.video = await this.downloadToCache(adId, ad.source_video_urls[0], 'video');
      } catch {
        // Video might exceed 18MB or be expired; poster + copy still work
      }
    }

    return cached;
  }

  /**
   * Publishes a cached local media file to either Cloudflare R2 (R2 mode)
   * or `web/media/<adId>/<filename>` (Local mode).
   */
  async publishFile(adId, localPath, targetFileName = null) {
    if (!localPath || !fs.existsSync(localPath)) return null;
    const fileName = targetFileName || path.basename(localPath);
    const mimeType = guessMimeFromPath(localPath);
    const buffer = fs.readFileSync(localPath);

    if (this.mode === 'r2') {
      const key = `ads/${adId}/${fileName}`;
      const uploaded = await this.r2Client.putObject(key, buffer, mimeType);
      return uploaded.publicUrl;
    }

    // Local `web/media/` mode
    const targetDir = path.join(this.webMediaDir, String(adId));
    ensureDir(targetDir);
    const destPath = path.join(targetDir, fileName);
    fs.writeFileSync(destPath, buffer);
    return `media/${adId}/${fileName}`;
  }

  /**
   * Publishes all cached assets of a Gemini-approved ad into final storage (R2 or `web/media/`).
   */
  async publishAdMedia(adId, cachedMedia) {
    const published = {
      images: [],
      video_url: null,
      video_poster_url: null,
      storage_mode: this.mode,
    };

    for (const img of cachedMedia?.images || []) {
      const url = await this.publishFile(adId, img.localPath);
      if (url) published.images.push(url);
    }

    if (cachedMedia?.videoPoster?.localPath) {
      published.video_poster_url = await this.publishFile(adId, cachedMedia.videoPoster.localPath);
    }

    if (cachedMedia?.video?.localPath) {
      published.video_url = await this.publishFile(adId, cachedMedia.video.localPath);
    }

    return published;
  }

  /**
   * Removes cached files in `.cache/media/<adId>` after an ad is finalized (approved or rejected).
   */
  cleanupAdCache(adId) {
    const adCacheDir = path.join(this.cacheDir, String(adId));
    if (fs.existsSync(adCacheDir)) {
      fs.rmSync(adCacheDir, { recursive: true, force: true });
    }
  }
}

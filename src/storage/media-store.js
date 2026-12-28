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

export const DEFAULT_MAX_IMAGE_BYTES = 18 * 1024 * 1024;
export const DEFAULT_MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 25_000;

const REJECTED_MIME_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/xhtml+xml',
]);

function detectMediaSignature(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image'; // JPEG
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return 'image'; // PNG
  }
  if (buf.length >= 6) {
    const hdr6 = buf.subarray(0, 6).toString('ascii');
    if (hdr6 === 'GIF87a' || hdr6 === 'GIF89a') return 'image'; // GIF
  }
  if (buf.length >= 12) {
    const riff = buf.subarray(0, 4).toString('ascii');
    const brand = buf.subarray(8, 12).toString('ascii');
    if (riff === 'RIFF' && brand === 'WEBP') return 'image'; // WebP
    if (riff === 'RIFF' && brand === 'AVI ') return 'video'; // AVI
  }
  if (buf.length >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return 'video'; // MP4 / MOV (ISO BMFF)
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return 'video'; // WebM / MKV (EBML)
  }
  return null;
}

/**
 * Validates downloaded or cached media bytes against Content-Type, HTML/XML/JSON error page
 * prefixes, and basic image/video sanity (valid MIME or binary signature).
 *
 * @param {Buffer|Uint8Array} buffer
 * @param {string} [contentType]
 * @param {'image'|'video'|null} [expectedKind]
 * @returns {{ valid: boolean, reason: string | null }}
 */
export function validateMediaBuffer(buffer, contentType = '', expectedKind = null) {
  const buf = Buffer.isBuffer(buffer) ? buffer : buffer ? Buffer.from(buffer) : Buffer.alloc(0);
  if (buf.length === 0) {
    return { valid: false, reason: 'empty_buffer' };
  }

  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (
    mime.startsWith('text/') ||
    REJECTED_MIME_TYPES.has(mime) ||
    mime.endsWith('+json') ||
    mime.endsWith('+xml')
  ) {
    return { valid: false, reason: `rejected_content_type:${mime}` };
  }

  if (expectedKind === 'image' && mime.startsWith('video/')) {
    return { valid: false, reason: `unexpected_content_type:${mime}` };
  }
  if (expectedKind === 'video' && mime.startsWith('image/')) {
    return { valid: false, reason: `unexpected_content_type:${mime}` };
  }

  const headSlice = buf.subarray(0, Math.min(buf.length, 128));
  const bomOffset =
    headSlice.length >= 3 &&
    headSlice[0] === 0xef &&
    headSlice[1] === 0xbb &&
    headSlice[2] === 0xbf
      ? 3
      : 0;
  const headText = headSlice.subarray(bomOffset).toString('latin1').trimStart().toLowerCase();
  if (
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.startsWith('<?xml') ||
    headText.startsWith('<head') ||
    headText.startsWith('<body') ||
    headText.startsWith('<script') ||
    headText.startsWith('{')
  ) {
    return { valid: false, reason: 'html_or_json_payload' };
  }

  const sigKind = detectMediaSignature(buf);
  const hasValidImageMime = mime.startsWith('image/') && mime !== 'image/svg+xml';
  const hasValidVideoMime = mime.startsWith('video/');

  if (expectedKind === 'image') {
    if (hasValidImageMime || sigKind === 'image') {
      return { valid: true, reason: null };
    }
    return { valid: false, reason: `invalid_image_signature_or_mime:${mime || 'none'}` };
  }
  if (expectedKind === 'video') {
    if (hasValidVideoMime || sigKind === 'video') {
      return { valid: true, reason: null };
    }
    return { valid: false, reason: `invalid_video_signature_or_mime:${mime || 'none'}` };
  }
  if (hasValidImageMime || hasValidVideoMime || sigKind) {
    return { valid: true, reason: null };
  }
  return { valid: false, reason: `invalid_media_signature_or_mime:${mime || 'none'}` };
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

  _validateCachedFileOnDisk(filePath, expectedKind, maxBytes = Infinity) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
      const stat = fs.statSync(filePath);
      if (stat.size <= 0 || stat.size > maxBytes) return null;
      const mimeType = guessMimeFromPath(filePath, '');
      const buf = fs.readFileSync(filePath);
      const validation = validateMediaBuffer(buf, mimeType, expectedKind);
      if (!validation.valid) return null;
      return {
        localPath: filePath,
        mimeType: mimeType || (expectedKind === 'video' ? 'video/mp4' : 'image/jpeg'),
        size: stat.size,
      };
    } catch {
      return null;
    }
  }

  /**
   * Downloads a single remote media URL into `.cache/media/<adId>/<basename>.<ext>`.
   * Validates reused cached files and downloaded responses against Content-Type / magic bytes,
   * and enforces an AbortController timeout (`timeoutMs`).
   */
  async downloadToCache(
    adId,
    url,
    baseName,
    {
      maxBytes = DEFAULT_MAX_IMAGE_BYTES,
      timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
      expectedKind = null,
    } = {},
  ) {
    if (!url || !/^https?:\/\//i.test(url)) return null;
    const resolvedKind = expectedKind || (baseName.includes('video') ? 'video' : 'image');
    const adCacheDir = path.join(this.cacheDir, String(adId));
    ensureDir(adCacheDir);

    // Reuse previously cached file for this baseName only after validating bytes on disk
    const existingFiles = fs
      .readdirSync(adCacheDir)
      .filter((f) => f.startsWith(`${baseName}.`));
    for (const fileName of existingFiles) {
      const fullPath = path.join(adCacheDir, fileName);
      const validated = this._validateCachedFileOnDisk(fullPath, resolvedKind, maxBytes);
      if (validated) {
        return {
          ...validated,
          fromCache: true,
        };
      }
      try {
        fs.unlinkSync(fullPath);
      } catch {
        // Ignore stale cache removal errors
      }
    }

    const controller = new AbortController();
    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(
            () => controller.abort(new Error(`Media download timed out after ${timeoutMs}ms`)),
            timeoutMs,
          )
        : null;

    try {
      const res = await this.fetchImpl(url, {
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
      });
      if (!res.ok) {
        throw new Error(`Failed to download media (${res.status}): ${url.slice(0, 120)}`);
      }

      const contentType = res.headers?.get?.('content-type') || '';
      const contentLength = Number(res.headers?.get?.('content-length'));
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        throw new Error(`Media exceeds max size (${contentLength} > ${maxBytes})`);
      }

      const arrayBuf = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      if (buffer.length === 0) return null;
      if (buffer.length > maxBytes) {
        throw new Error(`Media exceeds max size (${buffer.length} > ${maxBytes})`);
      }

      const validation = validateMediaBuffer(buffer, contentType, resolvedKind);
      if (!validation.valid) {
        throw new Error(`Invalid media (${validation.reason}): ${url.slice(0, 120)}`);
      }

      const ext = guessExtFromMimeOrUrl(
        contentType,
        url,
        resolvedKind === 'video' ? '.mp4' : '.jpg',
      );
      const finalMime =
        EXT_TO_MIME[ext] ||
        contentType.split(';')[0].trim() ||
        (resolvedKind === 'video' ? 'video/mp4' : 'image/jpeg');
      const localPath = path.join(adCacheDir, `${baseName}${ext}`);
      fs.writeFileSync(localPath, buffer);

      return {
        localPath,
        mimeType: finalMime,
        size: buffer.length,
        fromCache: false,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Caches an ad's primary images (<= 18MB each), video poster (<= 18MB), and video (<= 50MB)
   * into `.cache/media/<adId>/`, trying all fallback URLs per asset before giving up.
   * Called before Gemini audit, on 429 deferral, and during selective media healing.
   */
  async cacheAdMedia(
    ad,
    {
      maxImages = 4,
      includeVideo = true,
      includeImages = true,
      includePoster = true,
      maxBytes = DEFAULT_MAX_IMAGE_BYTES,
      maxVideoBytes = DEFAULT_MAX_VIDEO_BYTES,
      timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
    } = {},
  ) {
    const adId = String(ad.ad_archive_id);
    const cached = {
      images: [],
      video: null,
      videoPoster: null,
    };

    // Preserve already-cached file paths only for requested kinds and if valid on disk
    if (ad.cached_media) {
      if (includeImages) {
        for (const imgPath of ad.cached_media.images || []) {
          const valid = this._validateCachedFileOnDisk(imgPath, 'image', maxBytes);
          if (valid) cached.images.push(valid);
        }
      }
      if (includePoster && ad.cached_media.videoPoster) {
        const valid = this._validateCachedFileOnDisk(
          ad.cached_media.videoPoster,
          'image',
          maxBytes,
        );
        if (valid) cached.videoPoster = valid;
      }
      if (includeVideo && ad.cached_media.video) {
        const valid = this._validateCachedFileOnDisk(
          ad.cached_media.video,
          'video',
          maxVideoBytes,
        );
        if (valid) cached.video = valid;
      }
    }

    // Download missing images (trying each slot's primary + fallback URLs)
    if (includeImages && cached.images.length === 0) {
      const imageUrls = (ad.source_image_urls || []).slice(0, maxImages);
      const fallbackMatrix = Array.isArray(ad.source_image_fallback_urls)
        ? ad.source_image_fallback_urls
        : [];
      for (let i = 0; i < imageUrls.length; i += 1) {
        const slotCandidates = [
          imageUrls[i],
          ...(Array.isArray(fallbackMatrix[i]) ? fallbackMatrix[i] : []),
        ].filter((u, idx, arr) => typeof u === 'string' && u.trim() && arr.indexOf(u) === idx);
        for (const candidateUrl of slotCandidates) {
          try {
            const item = await this.downloadToCache(adId, candidateUrl, `img_${i + 1}`, {
              maxBytes,
              timeoutMs,
              expectedKind: 'image',
            });
            if (item) {
              cached.images.push(item);
              break;
            }
          } catch {
            // Try next fallback URL for this slot
          }
        }
      }
    }

    // Download video poster (trying ALL poster URLs until one succeeds)
    if (includePoster && !cached.videoPoster) {
      const seenPosters = new Set();
      for (const posterUrl of ad.source_video_poster_urls || []) {
        if (!posterUrl || seenPosters.has(posterUrl)) continue;
        seenPosters.add(posterUrl);
        try {
          const item = await this.downloadToCache(adId, posterUrl, 'poster', {
            maxBytes,
            timeoutMs,
            expectedKind: 'image',
          });
          if (item) {
            cached.videoPoster = item;
            break;
          }
        } catch {
          // Try next poster URL
        }
      }
    }

    // Download video (trying ALL video URLs with maxVideoBytes, e.g. HD -> SD fallback)
    if (includeVideo && !cached.video) {
      const seenVideos = new Set();
      for (const videoUrl of ad.source_video_urls || []) {
        if (!videoUrl || seenVideos.has(videoUrl)) continue;
        seenVideos.add(videoUrl);
        try {
          const item = await this.downloadToCache(adId, videoUrl, 'video', {
            maxBytes: maxVideoBytes,
            timeoutMs,
            expectedKind: 'video',
          });
          if (item) {
            cached.video = item;
            break;
          }
        } catch {
          // Video URL may exceed maxVideoBytes, return 403/HTML, or time out; try next URL
        }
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

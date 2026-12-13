#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { getConfig, loadDotEnv } from '../config/env.js';
import {
  MOI_OPENDATA_URL,
  parseMoiCsv,
  parseMoiJson,
  syncMoiProjectsToSeeds,
} from '../discovery/track-a-moi.js';

export const DEFAULT_MOI_URL = MOI_OPENDATA_URL;
const DEFAULT_TIMEOUT_MS = 20_000;

export function printSyncMoiHelp(logger = console) {
  logger.log(`
內政部預售屋備查清冊同步工具（臺中市限定）(sync-moi)

用法：
  node src/cli/sync-moi.js [選項]

選項：
  --csv <path>       從本機 CSV / ZIP / JSON 檔案匯入並嚴格篩選臺中市建案
  --url <url>        從指定 MOI Open Data 網址下載 CSV / ZIP / JSON
                     （預設：${DEFAULT_MOI_URL}）
  --seeds-dir <dir>  指定種子檔目錄（預設：data/seeds）
  --optional         網路抓取或遠端解析失敗時僅輸出警告並以 exit 0 結束（供排程腳本使用）
  --dry-run          僅解析與預覽差異，不寫入 data/seeds/*.json
  --timeout <ms>     遠端下載逾時毫秒數（預設：${DEFAULT_TIMEOUT_MS}）
  --help, -h         顯示說明

功能：
  1. 支援本機或遠端 ZIP / CSV / JSON（自動識別 UTF-8 BOM 與 Big5 編碼）。
  2. 嚴格過濾僅保留「臺中市 / 台中市」預售屋資料，合併更新 data/seeds/moi-taichung-presale.json。
  3. 自動萃取新建商／起造人並去重寫入 data/seeds/taichung-developers.json（local_developers）。
`);
}

export function parseSyncCliArgs(argv) {
  const args = {
    csvPath: null,
    url: null,
    seedsDir: null,
    optional: false,
    dryRun: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      args.help = true;
    } else if (token === '--optional') {
      args.optional = true;
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if ((token === '--csv' || token === '--file' || token === '--zip') && argv[i + 1]) {
      args.csvPath = argv[++i];
    } else if (token.startsWith('--csv=')) {
      args.csvPath = token.slice('--csv='.length);
    } else if (token.startsWith('--file=')) {
      args.csvPath = token.slice('--file='.length);
    } else if (token.startsWith('--zip=')) {
      args.csvPath = token.slice('--zip='.length);
    } else if (token === '--url' && argv[i + 1]) {
      args.url = argv[++i];
    } else if (token.startsWith('--url=')) {
      args.url = token.slice('--url='.length);
    } else if (token === '--seeds-dir' && argv[i + 1]) {
      args.seedsDir = argv[++i];
    } else if (token.startsWith('--seeds-dir=')) {
      args.seedsDir = token.slice('--seeds-dir='.length);
    } else if (token === '--timeout' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed > 0) args.timeoutMs = parsed;
    } else if (token.startsWith('--timeout=')) {
      const parsed = Number.parseInt(token.slice('--timeout='.length), 10);
      if (Number.isFinite(parsed) && parsed > 0) args.timeoutMs = parsed;
    }
  }

  return args;
}

/**
 * Decodes CSV/JSON text bytes, supporting UTF-8 (with optional BOM) and falling back to Big5
 * when UTF-8 decoding produces replacement characters.
 */
export function decodeTextBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    return String(buffer || '');
  }
  if (buffer.length === 0) return '';

  // UTF-8 BOM
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8');
  }

  const utf8Text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  if (!utf8Text.includes('\uFFFD')) {
    return utf8Text;
  }

  try {
    const big5Text = new TextDecoder('big5', { fatal: false }).decode(buffer);
    const utf8Bad = (utf8Text.match(/\uFFFD/g) || []).length;
    const big5Bad = (big5Text.match(/\uFFFD/g) || []).length;
    if (big5Bad < utf8Bad) {
      return big5Text;
    }
  } catch {
    // Big5 decoder unavailable in minimal ICU builds; keep UTF-8 result
  }

  return utf8Text;
}

function isZipBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  return (
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    ((buffer[2] === 0x03 && buffer[3] === 0x04) ||
      (buffer[2] === 0x05 && buffer[3] === 0x06))
  );
}

/**
 * Zero-dependency ZIP archive reader supporting STORE (method 0) and DEFLATE (method 8).
 */
export function extractZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('無效的 ZIP 檔案格式（資料長度不足）');
  }

  const minEocdPos = Math.max(0, buffer.length - 65_557);
  let eocdPos = -1;
  for (let pos = buffer.length - 22; pos >= minEocdPos; pos -= 1) {
    if (buffer.readUInt32LE(pos) === 0x06054b50) {
      const cdSize = buffer.readUInt32LE(pos + 12);
      const cdOffset = buffer.readUInt32LE(pos + 16);
      if (cdOffset + cdSize <= pos) {
        eocdPos = pos;
        break;
      }
    }
  }

  const entries = [];
  if (eocdPos >= 0) {
    const totalEntries = buffer.readUInt16LE(eocdPos + 10);
    const cdOffset = buffer.readUInt32LE(eocdPos + 16);
    let offset = cdOffset;

    for (let i = 0; i < totalEntries && offset + 46 <= eocdPos; i += 1) {
      if (buffer.readUInt32LE(offset) !== 0x02014b50) {
        throw new Error('ZIP 中央目錄標頭損毀');
      }
      const flags = buffer.readUInt16LE(offset + 8);
      const compressionMethod = buffer.readUInt16LE(offset + 10);
      const compressedSize = buffer.readUInt32LE(offset + 20);
      const fileNameLen = buffer.readUInt16LE(offset + 28);
      const extraLen = buffer.readUInt16LE(offset + 30);
      const commentLen = buffer.readUInt16LE(offset + 32);
      const localHeaderOffset = buffer.readUInt32LE(offset + 42);

      const rawName = buffer.subarray(offset + 46, offset + 46 + fileNameLen);
      const fileName = (flags & 0x0800) !== 0 ? rawName.toString('utf8') : decodeTextBuffer(rawName);
      offset += 46 + fileNameLen + extraLen + commentLen;

      if (fileName.endsWith('/')) continue;
      if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        throw new Error(`ZIP 檔案本體標頭損毀：${fileName}`);
      }
      const lfNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const lfExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lfNameLen + lfExtraLen;
      if (dataStart + compressedSize > buffer.length) {
        throw new Error(`ZIP 檔案內容截斷：${fileName}`);
      }
      const compressedSlice = buffer.subarray(dataStart, dataStart + compressedSize);
      let data;
      if (compressionMethod === 0) {
        data = Buffer.from(compressedSlice);
      } else if (compressionMethod === 8) {
        data = zlib.inflateRawSync(compressedSlice);
      } else {
        throw new Error(`不支援的 ZIP 壓縮格式 (${compressionMethod})：${fileName}`);
      }
      entries.push({ fileName, data });
    }
    return entries;
  }

  // Fallback: scan local file headers sequentially when EOCD is absent
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const flags = buffer.readUInt16LE(offset + 6);
    const compressionMethod = buffer.readUInt16LE(offset + 8);
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const lfNameLen = buffer.readUInt16LE(offset + 26);
    const lfExtraLen = buffer.readUInt16LE(offset + 28);
    const rawName = buffer.subarray(offset + 30, offset + 30 + lfNameLen);
    const fileName = (flags & 0x0800) !== 0 ? rawName.toString('utf8') : decodeTextBuffer(rawName);
    const dataStart = offset + 30 + lfNameLen + lfExtraLen;
    if (compressedSize === 0 && (flags & 0x0008) !== 0) {
      throw new Error('無 EOCD 且使用資料描述符之串流 ZIP 無法解析');
    }
    const compressedSlice = buffer.subarray(dataStart, dataStart + compressedSize);
    offset = dataStart + compressedSize;
    if (fileName.endsWith('/')) continue;
    const data =
      compressionMethod === 0
        ? Buffer.from(compressedSlice)
        : compressionMethod === 8
          ? zlib.inflateRawSync(compressedSlice)
          : null;
    if (data) entries.push({ fileName, data });
  }

  if (entries.length === 0) {
    throw new Error('ZIP 檔案未包含可讀取內容');
  }
  return entries;
}

/**
 * Parses a ZIP, JSON, or CSV payload buffer into Taichung MOI project records.
 */
export function parseMoiBuffer(buffer, { filename = '', contentType = '' } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('MOI 資料內容為空');
  }

  if (!isZipBuffer(buffer)) {
    const preview = decodeTextBuffer(buffer.subarray(0, Math.min(buffer.length, 512))).trim();
    if (/^(?:<!doctype\s+html|<html\b|<head\b|<\?xml\b[^>]*>\s*<html\b)/i.test(preview)) {
      throw new Error('MOI 來源回傳 HTML 頁面而非 CSV/ZIP/JSON 資料（可能為系統維護或限流）');
    }
  }

  if (isZipBuffer(buffer) || /\.zip(?:$|\?)/i.test(filename) || /zip/i.test(contentType)) {
    const entries = extractZipEntries(buffer);
    const merged = new Map();
    let recognizedFiles = 0;

    const mergeIntoMap = (projects) => {
      for (const proj of projects) {
        const key = proj.project_name.toLowerCase();
        const prev = merged.get(key);
        if (!prev) {
          merged.set(key, proj);
        } else {
          merged.set(key, {
            ...prev,
            district: proj.district || prev.district || '',
            zone: proj.zone || prev.zone || '',
            developer: proj.developer || prev.developer || '',
            filing_id: proj.filing_id || prev.filing_id || '',
          });
        }
      }
    };

    for (const entry of entries) {
      if (/\.csv$/i.test(entry.fileName)) {
        recognizedFiles += 1;
        const text = decodeTextBuffer(entry.data);
        mergeIntoMap(parseMoiCsv(text, { sourceFileName: entry.fileName }));
      } else if (/\.json$/i.test(entry.fileName)) {
        recognizedFiles += 1;
        const text = decodeTextBuffer(entry.data);
        const parsed = JSON.parse(text);
        mergeIntoMap(parseMoiJson(parsed));
      }
    }

    if (recognizedFiles === 0) {
      throw new Error('ZIP 壓縮檔內未找到任何 CSV 或 JSON 檔案');
    }
    return Array.from(merged.values());
  }

  const text = decodeTextBuffer(buffer);
  const trimmed = text.trim();
  if (/^[\[{]/.test(trimmed) || /\.json(?:$|\?)/i.test(filename) || /json/i.test(contentType)) {
    const parsed = JSON.parse(trimmed);
    return parseMoiJson(parsed);
  }

  return parseMoiCsv(text, { sourceFileName: filename });
}

export async function fetchMoiBuffer(url, { fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; TaichungAdTracker/3.0)',
        Accept: 'application/zip, text/csv, application/json, */*',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
    }
    const arrayBuf = await res.arrayBuffer();
    const contentType = res.headers?.get?.('content-type') || '';
    return {
      buffer: Buffer.from(arrayBuf),
      contentType,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runSyncMoi(
  argv = process.argv.slice(2),
  { fetchImpl = fetch, logger = console } = {},
) {
  const args = parseSyncCliArgs(argv);
  if (args.help) {
    printSyncMoiHelp(logger);
    return { exitCode: 0, helped: true };
  }

  const config = getConfig();
  const seedsDir = args.seedsDir ? path.resolve(args.seedsDir) : config.paths.seedsDir;

  let projects = [];
  let sourceLabel = '';

  if (args.csvPath) {
    const resolvedPath = path.resolve(args.csvPath);
    if (!fs.existsSync(resolvedPath)) {
      const msg = `找不到本機 MOI 檔案：${resolvedPath}`;
      logger.error(`[ERROR] ${msg}`);
      return { exitCode: 1, error: msg };
    }
    try {
      const buf = fs.readFileSync(resolvedPath);
      projects = parseMoiBuffer(buf, { filename: resolvedPath });
      sourceLabel = resolvedPath;
    } catch (err) {
      logger.error(`[ERROR] 解析本機 MOI 檔案失敗：${err.message}`);
      return { exitCode: 1, error: err.message };
    }
  } else {
    const targetUrl = args.url || DEFAULT_MOI_URL;
    sourceLabel = targetUrl;
    try {
      const { buffer, contentType } = await fetchMoiBuffer(targetUrl, {
        fetchImpl,
        timeoutMs: args.timeoutMs,
      });
      projects = parseMoiBuffer(buffer, { filename: targetUrl, contentType });
    } catch (err) {
      if (args.optional) {
        logger.warn(
          `[WARN] 內政部預售屋清冊遠端同步失敗，已依 --optional 安全略過：${err.message}`,
        );
        return { exitCode: 0, skippedOptional: true, warning: err.message };
      }
      logger.error(`[ERROR] 內政部預售屋清冊同步失敗：${err.message}`);
      return { exitCode: 1, error: err.message };
    }
  }

  const summary = syncMoiProjectsToSeeds({
    seedsDir,
    projects,
    dryRun: args.dryRun,
    source: sourceLabel,
  });

  const modeTag = args.dryRun ? ' [DRY-RUN]' : '';
  logger.log(`=== 內政部預售屋備查清冊同步完成${modeTag} ===`);
  logger.log(`來源：${sourceLabel}`);
  logger.log(
    `臺中市建案：解析 ${summary.parsedProjects} 案｜新增 ${summary.addedProjectsCount} 案｜更新 ${summary.updatedProjectsCount} 案｜清冊總計 ${summary.totalProjects} 案`,
  );
  logger.log(
    `建商名錄萃取：擷取 ${summary.extractedDevelopersCount} 家｜新增 ${summary.addedDevelopersCount} 家至 local_developers｜在地建商總計 ${summary.totalLocalDevelopers} 家`,
  );
  if (summary.addedDevelopers.length > 0) {
    const preview = summary.addedDevelopers.slice(0, 20).join('、');
    const suffix = summary.addedDevelopers.length > 20 ? ` ...等共 ${summary.addedDevelopers.length} 家` : '';
    logger.log(`新增建商：${preview}${suffix}`);
  }

  return { exitCode: 0, source: sourceLabel, ...summary };
}

function isDirectExecution(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(metaUrl);
  }
}

if (isDirectExecution(import.meta.url)) {
  loadDotEnv();
  const result = await runSyncMoi(process.argv.slice(2));
  process.exit(result.exitCode ?? 0);
}

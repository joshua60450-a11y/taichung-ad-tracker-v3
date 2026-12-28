import fs from 'node:fs';
import path from 'node:path';
import { TAICHUNG_DISTRICTS } from '../config/constants.js';
import { readJsonSafe, writeJsonAtomic } from '../utils/fs-atomic.js';
import { normalizeForMatch } from '../utils/text.js';
import { formatTaipeiISO } from '../utils/time.js';

/**
 * Discovery Track A: MOI Pre-Sale Housing Filing Registry Reconciliation (內政部預售屋備查清冊 — 臺中市).
 *
 * - Loads local MOI Taichung pre-sale registry (`data/seeds/moi-taichung-presale.json`)
 * - Supports importing updated MOI Open Data CSV/JSON exports (filtering 縣市 === 臺中市 / 台中市)
 * - Reconciles against bound pages in `data/pages.json` (by `project_name` & `page_name`)
 * - Produces a rotating batch of unbound Taichung project search queries for Meta Ad Library!
 */

const DEFAULT_MOI_OPENDATA_URL =
  'https://plvr.land.moi.gov.tw/DownloadSeason?type=zip&fileName=b_lvr_land_b.csv';

/**
 * Default MOI Taichung pre-sale CSV/ZIP endpoint (plvr.land.moi.gov.tw).
 * Note: plvr.land.moi.gov.tw serves quarterly ZIP bundles at
 * `https://plvr.land.moi.gov.tw/DownloadSeason?season=<ROC_Y>S<Q>&type=zip&fileName=lvr_landcsv.zip`
 * (containing `b_lvr_land_b.csv` for Taichung pre-sale housing) and lists current releases at
 * `https://plvr.land.moi.gov.tw/DownloadOpenData`.
 * Override via the `MOI_OPENDATA_URL` environment variable or `sync-moi --url <url>`.
 */
export function getMoiOpenDataUrl(env = process.env) {
  const override = String(env?.MOI_OPENDATA_URL || '').trim();
  return override || DEFAULT_MOI_OPENDATA_URL;
}

export const MOI_OPENDATA_URL = getMoiOpenDataUrl();

const TAICHUNG_COUNTY_RE = /^[臺台]中市?$/;
const TAICHUNG_PREFIX_RE = /[臺台]中市?/;
const OTHER_COUNTY_PREFIX_RE =
  /(?:臺北|台北|新北|桃園|新竹|苗栗|彰化|南投|雲林|嘉義|臺南|台南|高雄|屏東|宜蘭|花蓮|臺東|台東|澎湖|金門|連江)[市縣]/;
const NON_TAICHUNG_LVR_FILENAME_RE = /(?:^|[\\/])([a-z])_lvr_land_[abc]\.csv$/i;

const DEV_NOISE_RE =
  /^(?:無|未知|不詳|自建|個人|自然人|個人自建|地主|私建|待查|暫無|無資料|na|n\/a|-+)$/i;
const DEV_EXPLICIT_SUFFIX_RE =
  /(?:建設|開發|營建|營造|地產|建築|建業|機構|興業|實業|企業|代銷|廣告|行銷|房地產)$/u;
const DEV_NON_BUILDER_RE =
  /(?:銀行|信託|合作金庫|農會|漁會|信用合作社|建築經理|建經|產險|人壽|保險|融資|當舖|仲介|房屋仲介|室內設計|裝潢|廚具|家具|診所|補習班|咖啡)/u;

function parseCsvRows(csvText) {
  const cleaned = csvText.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === '"') {
      if (inQuotes && cleaned[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      row.push(cur.trim());
      cur = '';
    } else if ((ch === '\r' || ch === '\n') && !inQuotes) {
      if (ch === '\r' && cleaned[i + 1] === '\n') i += 1;
      row.push(cur.trim());
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
      cur = '';
    } else {
      cur += ch;
    }
  }
  row.push(cur.trim());
  if (row.some((cell) => cell.length > 0)) {
    rows.push(row);
  }
  return rows;
}

function resolveTaichungDistrict(rawDistrict) {
  const norm = normalizeForMatch(rawDistrict || '');
  if (!norm) return '';
  if (OTHER_COUNTY_PREFIX_RE.test(norm) && !TAICHUNG_PREFIX_RE.test(norm)) return '';
  const cleaned = norm.replace(/^[臺台]中市?\s*/, '').trim();
  const exact = TAICHUNG_DISTRICTS.find(
    (d) => cleaned === d || cleaned === d.replace(/區$/, ''),
  );
  if (exact) return exact;
  return TAICHUNG_DISTRICTS.find((d) => cleaned.includes(d)) || '';
}

function isTaichungRecord({ county = '', district = '', address = '', hasCountyField = false }) {
  const c = normalizeForMatch(county || '');
  const d = normalizeForMatch(district || '');
  const a = normalizeForMatch(address || '');

  if (hasCountyField) {
    if (c) return TAICHUNG_COUNTY_RE.test(c);
    return TAICHUNG_PREFIX_RE.test(a) && !(OTHER_COUNTY_PREFIX_RE.test(a) && !TAICHUNG_PREFIX_RE.test(a));
  }

  if (OTHER_COUNTY_PREFIX_RE.test(d) && !TAICHUNG_PREFIX_RE.test(d)) return false;
  if (OTHER_COUNTY_PREFIX_RE.test(a) && !TAICHUNG_PREFIX_RE.test(a)) return false;
  if (TAICHUNG_PREFIX_RE.test(a)) return true;
  if (d) return Boolean(resolveTaichungDistrict(d));
  return false;
}

function upsertProjectRecord(byProject, item) {
  const projectName = normalizeForMatch(String(item?.project_name || ''));
  if (!projectName) return { status: 'skipped' };
  const key = projectName.toLowerCase();
  const normalized = {
    project_name: projectName,
    district: normalizeForMatch(String(item?.district || '')),
    zone: normalizeForMatch(String(item?.zone || '')),
    developer: normalizeForMatch(String(item?.developer || '')),
    filing_id: normalizeForMatch(String(item?.filing_id || '')),
  };

  const prev = byProject.get(key);
  if (!prev) {
    byProject.set(key, normalized);
    return { status: 'added', record: normalized };
  }

  const merged = {
    ...prev,
    project_name: prev.project_name || normalized.project_name,
    district: normalized.district || prev.district || '',
    zone: normalized.zone || prev.zone || '',
    developer: normalized.developer || prev.developer || '',
    filing_id: normalized.filing_id || prev.filing_id || '',
  };

  const changed =
    merged.district !== (prev.district || '') ||
    merged.zone !== (prev.zone || '') ||
    merged.developer !== (prev.developer || '') ||
    merged.filing_id !== (prev.filing_id || '');

  byProject.set(key, merged);
  return { status: changed ? 'updated' : 'unchanged', record: merged };
}

/**
 * Parses a standard MOI CSV text (handles UTF-8 BOM & quoted cells) and extracts Taichung pre-sale projects.
 */
export function parseMoiCsv(csvText, { sourceFileName = '' } = {}) {
  if (!csvText || typeof csvText !== 'string') return [];

  if (sourceFileName) {
    const lvrMatch = String(sourceFileName).match(NON_TAICHUNG_LVR_FILENAME_RE);
    if (lvrMatch && lvrMatch[1].toLowerCase() !== 'b') {
      return [];
    }
  }

  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return [];

  const headers = rows[0];
  const idxCounty = headers.findIndex((h) => /縣市|直轄市/.test(h));
  const idxDistrict = headers.findIndex((h) => /鄉鎮市區|行政區/.test(h));
  const idxProject = headers.findIndex((h) => /建案名稱|社區名稱|案名/.test(h));
  const idxBuilder = headers.findIndex((h) => /起造人|建商|開發商|建設公司/.test(h));
  const idxAgency = headers.findIndex((h) => /代銷|銷售業者|業者名稱/.test(h));
  const idxFiling = headers.findIndex((h) => /備查編號|備查字號|編號/.test(h));
  const idxAddress = headers.findIndex((h) => /土地位置|建物門牌|門牌|坐落|座落|基地位置|地址/.test(h));
  const idxZone = headers.findIndex((h) => /重劃區|生活圈|特區|區段/.test(h));

  if (idxProject === -1) return [];

  const byProject = new Map();
  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.length <= idxProject) continue;

    const projectName = normalizeForMatch(row[idxProject] || '');
    if (
      !projectName ||
      /^(?:building|project|community|case|transaction|land|none|無|-+)$/i.test(projectName)
    ) {
      continue;
    }

    const rawDistrict = idxDistrict >= 0 ? normalizeForMatch(row[idxDistrict] || '') : '';
    if (rawDistrict && /^(?:the\s+villages|district|township|urban\s+district)$/i.test(rawDistrict)) {
      continue;
    }

    const rawCounty = idxCounty >= 0 ? normalizeForMatch(row[idxCounty] || '') : '';
    const rawAddress = idxAddress >= 0 ? normalizeForMatch(row[idxAddress] || '') : '';

    if (
      !isTaichungRecord({
        county: rawCounty,
        district: rawDistrict,
        address: rawAddress,
        hasCountyField: idxCounty >= 0,
      })
    ) {
      continue;
    }

    const resolvedDistrict = resolveTaichungDistrict(rawDistrict) || (idxCounty >= 0 ? rawDistrict : '');
    const rawDev =
      (idxBuilder >= 0 ? row[idxBuilder] : '') ||
      (idxAgency >= 0 ? row[idxAgency] : '') ||
      '';
    const developer = normalizeForMatch(rawDev);
    const filingId = idxFiling >= 0 ? normalizeForMatch(row[idxFiling] || '') : '';
    const zone = idxZone >= 0 ? normalizeForMatch(row[idxZone] || '') : '';

    upsertProjectRecord(byProject, {
      project_name: projectName,
      district: resolvedDistrict,
      zone,
      developer,
      filing_id: filingId,
    });
  }

  return Array.from(byProject.values());
}

/**
 * Parses an MOI Open Data JSON payload (array or { projects / data / records } envelope),
 * strictly filtering to Taichung City.
 */
export function parseMoiJson(jsonData) {
  let list = [];
  if (Array.isArray(jsonData)) {
    list = jsonData;
  } else if (jsonData && typeof jsonData === 'object') {
    if (Array.isArray(jsonData.projects)) list = jsonData.projects;
    else if (Array.isArray(jsonData.data)) list = jsonData.data;
    else if (Array.isArray(jsonData.records)) list = jsonData.records;
    else if (Array.isArray(jsonData.list)) list = jsonData.list;
    else if (Array.isArray(jsonData.result?.records)) list = jsonData.result.records;
  }
  if (!Array.isArray(list) || list.length === 0) return [];

  const byProject = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rawCounty =
      item.county ?? item.city ?? item['縣市'] ?? item['縣市別'] ?? item['直轄市'] ?? '';
    const hasCountyField =
      'county' in item ||
      'city' in item ||
      '縣市' in item ||
      '縣市別' in item ||
      '直轄市' in item;
    const rawDistrict = item.district ?? item['鄉鎮市區'] ?? item['行政區'] ?? '';
    const rawAddress =
      item.address ??
      item['土地位置建物門牌'] ??
      item['坐落位置'] ??
      item['座落位置'] ??
      item['基地位置'] ??
      item['地址'] ??
      '';
    const projectName = normalizeForMatch(
      String(
        item.project_name ??
          item.projectName ??
          item.name ??
          item['建案名稱'] ??
          item['社區名稱'] ??
          item['案名'] ??
          '',
      ),
    );
    if (
      !projectName ||
      /^(?:building|project|community|case|transaction|land|none|無|-+)$/i.test(projectName)
    ) {
      continue;
    }

    if (
      !isTaichungRecord({
        county: String(rawCounty || ''),
        district: String(rawDistrict || ''),
        address: String(rawAddress || ''),
        hasCountyField,
      })
    ) {
      continue;
    }

    const district =
      resolveTaichungDistrict(String(rawDistrict || '')) ||
      (hasCountyField ? normalizeForMatch(String(rawDistrict || '')) : '');
    const developer = normalizeForMatch(
      String(
        item.developer ??
          item.builder ??
          item['起造人'] ??
          item['建商'] ??
          item['開發商'] ??
          item['建設公司'] ??
          item['代銷'] ??
          item['銷售業者'] ??
          '',
      ),
    );
    const filingId = normalizeForMatch(
      String(
        item.filing_id ?? item.filingId ?? item['備查編號'] ?? item['備查字號'] ?? item['編號'] ?? '',
      ),
    );
    const zone = normalizeForMatch(String(item.zone ?? item['重劃區'] ?? item['生活圈'] ?? ''));

    upsertProjectRecord(byProject, {
      project_name: projectName,
      district,
      zone,
      developer,
      filing_id: filingId,
    });
  }

  return Array.from(byProject.values());
}

function cleanMoiDeveloperName(rawName) {
  const normalized = normalizeForMatch(String(rawName || ''))
    .replace(/\s*(?:負責人|代表人|聯絡人)\s*[:：].*$/u, '')
    .replace(/(?:股份)?有限公司$/u, '')
    .replace(/[（(]股[)）](?:公司)?$/u, '')
    .trim();
  return normalizeForMatch(normalized);
}

/**
 * Extracts normalized, deduplicated builder/developer company names from MOI Taichung projects.
 * Filters out placeholders, project-name echoes, and non-builder trust/financial institutions.
 */
export function extractDevelopersFromMoiProjects(projects) {
  if (!Array.isArray(projects) || projects.length === 0) return [];
  const seen = new Set();
  const result = [];

  for (const proj of projects) {
    if (!proj || typeof proj !== 'object') continue;
    const rawDev = normalizeForMatch(String(proj.developer || ''));
    if (!rawDev) continue;
    const normProject = normalizeForMatch(String(proj.project_name || '')).toLowerCase();

    const parts = rawDev
      .split(/[、,，/／;；]+/)
      .map((part) => cleanMoiDeveloperName(part))
      .filter(Boolean);

    for (const dev of parts) {
      if (dev.length < 2 || dev.length > 30) continue;
      if (/^\d[\d\s-]*$/.test(dev)) continue;
      if (DEV_NOISE_RE.test(dev)) continue;
      if (DEV_NON_BUILDER_RE.test(dev)) continue;
      if (normProject && dev.toLowerCase() === normProject && !DEV_EXPLICIT_SUFFIX_RE.test(dev)) {
        continue;
      }

      const key = dev.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(dev);
    }
  }

  return result;
}

/**
 * Merges MOI Taichung projects into `moi-taichung-presale.json` and auto-extracts any new
 * Taichung builders/developers into `taichung-developers.json` (deduplicated across all 3 arrays).
 */
export function syncMoiProjectsToSeeds({ seedsDir, projects = [], dryRun = false, source = null }) {
  const registryPath = path.join(seedsDir, 'moi-taichung-presale.json');
  const developersPath = path.join(seedsDir, 'taichung-developers.json');

  const existingRegistry = readJsonSafe(registryPath, {
    description: '內政部預售屋備查清冊（臺中市）',
    source: getMoiOpenDataUrl(),
    projects: [],
  });
  const byProject = new Map();
  for (const item of existingRegistry.projects || []) {
    if (item?.project_name) {
      upsertProjectRecord(byProject, item);
    }
  }

  const validProjects = [];
  const addedProjects = [];
  const updatedProjects = [];

  for (const item of Array.isArray(projects) ? projects : []) {
    if (!item || typeof item !== 'object') continue;
    const hasCountyField =
      'county' in item ||
      'city' in item ||
      '縣市' in item ||
      '縣市別' in item ||
      '直轄市' in item;
    if (hasCountyField) {
      const county = String(
        item.county ?? item.city ?? item['縣市'] ?? item['縣市別'] ?? item['直轄市'] ?? '',
      );
      if (!isTaichungRecord({ county, district: item.district || '', address: item.address || '', hasCountyField: true })) {
        continue;
      }
    } else if (
      item.district &&
      OTHER_COUNTY_PREFIX_RE.test(String(item.district)) &&
      !TAICHUNG_PREFIX_RE.test(String(item.district))
    ) {
      continue;
    }

    const name = normalizeForMatch(String(item.project_name || ''));
    if (!name) continue;
    const normalizedItem = {
      project_name: name,
      district: resolveTaichungDistrict(item.district || '') || normalizeForMatch(String(item.district || '')),
      zone: normalizeForMatch(String(item.zone || '')),
      developer: normalizeForMatch(String(item.developer || '')),
      filing_id: normalizeForMatch(String(item.filing_id || '')),
    };
    validProjects.push(normalizedItem);

    const outcome = upsertProjectRecord(byProject, normalizedItem);
    if (outcome.status === 'added') addedProjects.push(outcome.record);
    else if (outcome.status === 'updated') updatedProjects.push(outcome.record);
  }

  const mergedProjects = Array.from(byProject.values());

  const existingDevs = readJsonSafe(developersPath, {
    description: '台中建商與代銷母體名錄（供 Track B 定期輪巡 Meta Ad Library）',
    local_developers: [],
    multi_city_developers: [],
    sales_agencies: [],
  });

  const existingMulti = Array.isArray(existingDevs.multi_city_developers)
    ? existingDevs.multi_city_developers
    : [];
  const existingAgencies = Array.isArray(existingDevs.sales_agencies)
    ? existingDevs.sales_agencies
    : [];
  const existingLocalRaw = Array.isArray(existingDevs.local_developers)
    ? existingDevs.local_developers
    : [];

  const existingDevKeys = new Set();
  for (const name of [...existingLocalRaw, ...existingMulti, ...existingAgencies]) {
    const norm = normalizeForMatch(String(name || ''));
    const cleaned = cleanMoiDeveloperName(norm);
    if (norm) existingDevKeys.add(norm.toLowerCase());
    if (cleaned) existingDevKeys.add(cleaned.toLowerCase());
  }

  const nextLocalDevelopers = [];
  const seenLocal = new Set();
  for (const name of existingLocalRaw) {
    const norm = normalizeForMatch(String(name || ''));
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (seenLocal.has(key)) continue;
    seenLocal.add(key);
    nextLocalDevelopers.push(norm);
  }

  const extractedDevelopers = extractDevelopersFromMoiProjects(validProjects);
  const addedDevelopers = [];
  for (const dev of extractedDevelopers) {
    const key = dev.toLowerCase();
    if (existingDevKeys.has(key) || seenLocal.has(key)) continue;
    existingDevKeys.add(key);
    seenLocal.add(key);
    nextLocalDevelopers.push(dev);
    addedDevelopers.push(dev);
  }

  if (!dryRun) {
    if (addedProjects.length > 0 || updatedProjects.length > 0 || !fs.existsSync(registryPath)) {
      writeJsonAtomic(registryPath, {
        description: existingRegistry.description || '內政部預售屋備查清冊（臺中市）',
        source: source || existingRegistry.source || getMoiOpenDataUrl(),
        updated_at: formatTaipeiISO(),
        projects: mergedProjects,
      });
    }

    if (addedDevelopers.length > 0 || !fs.existsSync(developersPath)) {
      writeJsonAtomic(developersPath, {
        ...existingDevs,
        local_developers: nextLocalDevelopers,
        multi_city_developers: existingMulti,
        sales_agencies: existingAgencies,
      });
    }
  }

  return {
    dryRun: Boolean(dryRun),
    totalProjects: mergedProjects.length,
    parsedProjects: validProjects.length,
    addedProjectsCount: addedProjects.length,
    updatedProjectsCount: updatedProjects.length,
    addedProjects,
    extractedDevelopersCount: extractedDevelopers.length,
    addedDevelopersCount: addedDevelopers.length,
    addedDevelopers,
    totalLocalDevelopers: nextLocalDevelopers.length,
  };
}

/**
 * Loads MOI Taichung pre-sale projects from disk (optionally merging a user-provided CSV file).
 */
export function loadMoiTaichungProjects(seedsDir, { importCsvPath = null } = {}) {
  const registryPath = path.join(seedsDir, 'moi-taichung-presale.json');
  const existing = readJsonSafe(registryPath, { projects: [] });
  const map = new Map();

  for (const item of existing.projects || []) {
    if (item?.project_name) {
      upsertProjectRecord(map, item);
    }
  }

  if (importCsvPath && fs.existsSync(importCsvPath)) {
    const csvText = fs.readFileSync(importCsvPath, 'utf8');
    const parsed = parseMoiCsv(csvText, { sourceFileName: importCsvPath });
    for (const item of parsed) {
      upsertProjectRecord(map, item);
    }
    const merged = Array.from(map.values());
    writeJsonAtomic(registryPath, {
      description: existing.description || '內政部預售屋備查清冊（臺中市）',
      source: importCsvPath,
      updated_at: formatTaipeiISO(),
      projects: merged,
    });
    return merged;
  }

  return Array.from(map.values());
}

/**
 * Computes which MOI Taichung pre-sale projects are NOT yet bound to any non-rejected page in `pages.json`.
 */
export function findUnboundMoiProjects(moiProjects, pagesState) {
  const pages = Object.values(pagesState?.pages || {}).filter((p) => p.category !== 'rejected');
  const boundTokens = pages.flatMap((p) => [
    normalizeForMatch(p.project_name || '').toLowerCase(),
    normalizeForMatch(p.page_name || '').toLowerCase(),
    ...(Array.isArray(p.aliases) ? p.aliases.map((a) => normalizeForMatch(a).toLowerCase()) : []),
  ]).filter(Boolean);

  const bound = [];
  const unbound = [];

  for (const proj of moiProjects) {
    const normName = normalizeForMatch(proj.project_name || '').toLowerCase();
    if (!normName) continue;
    const isBound = boundTokens.some(
      (token) => token.includes(normName) || (token.length >= 3 && normName.includes(token)),
    );
    if (isBound) {
      bound.push(proj);
    } else {
      unbound.push(proj);
    }
  }

  return { bound, unbound };
}

/**
 * Selects the next rotating batch of Track A search queries for unbound MOI projects.
 */
export function buildTrackAQueries(moiProjects, pagesState, { cursor = 0, batchSize = 10 } = {}) {
  const { unbound } = findUnboundMoiProjects(moiProjects, pagesState);
  if (unbound.length === 0) {
    return { queries: [], nextCursor: 0, totalUnbound: 0 };
  }

  const count = Math.min(batchSize, unbound.length);
  const queries = [];
  for (let i = 0; i < count; i += 1) {
    const idx = (cursor + i) % unbound.length;
    const proj = unbound[idx];
    queries.push({
      track: 'track_a_moi',
      query: proj.project_name,
      hint: {
        project_name: proj.project_name,
        district: proj.district || '',
        developer: proj.developer || '',
        zone: proj.zone || '',
      },
    });
  }

  return {
    queries,
    nextCursor: (cursor + count) % unbound.length,
    totalUnbound: unbound.length,
    referenceUrl: getMoiOpenDataUrl(),
  };
}

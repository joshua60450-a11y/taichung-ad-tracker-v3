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

const MOI_OPENDATA_JSON_URL =
  'https://plvr.land.moi.gov.tw/DownloadSeason?type=zip&fileName=b_lvr_land_b.csv';

/**
 * Parses a standard MOI CSV text (handles UTF-8 BOM & quoted cells) and extracts Taichung pre-sale projects.
 */
export function parseMoiCsv(csvText) {
  if (!csvText || typeof csvText !== 'string') return [];
  const cleaned = csvText.replace(/^\uFEFF/, '');
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const splitRow = (line) => {
    const cells = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        cells.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  };

  const headers = splitRow(lines[0]);
  const idxCounty = headers.findIndex((h) => /縣市|直轄市/.test(h));
  const idxDistrict = headers.findIndex((h) => /鄉鎮市區|行政區/.test(h));
  const idxProject = headers.findIndex((h) => /建案名稱|社區名稱|案名/.test(h));
  const idxDeveloper = headers.findIndex((h) => /起造人|建商|代銷/.test(h));
  const idxFiling = headers.findIndex((h) => /備查編號|編號/.test(h));

  if (idxProject === -1) return [];

  const byProject = new Map();
  for (let i = 1; i < lines.length; i += 1) {
    const row = splitRow(lines[i]);
    if (row.length <= idxProject) continue;

    // Skip English sub-header row present in MOI CSVs
    const county = idxCounty >= 0 ? row[idxCounty] : '臺中市';
    if (idxCounty >= 0 && county && !/^[臺台]中市?$/.test(county)) continue;

    const projectName = normalizeForMatch(row[idxProject] || '');
    if (!projectName || /^building|project|community/i.test(projectName)) continue;

    const rawDistrict = idxDistrict >= 0 ? normalizeForMatch(row[idxDistrict] || '') : '';
    const district = TAICHUNG_DISTRICTS.find((d) => rawDistrict.includes(d)) || rawDistrict;
    const developer = idxDeveloper >= 0 ? normalizeForMatch(row[idxDeveloper] || '') : '';
    const filingId = idxFiling >= 0 ? normalizeForMatch(row[idxFiling] || '') : '';

    if (!byProject.has(projectName)) {
      byProject.set(projectName, {
        project_name: projectName,
        district,
        zone: '',
        developer,
        filing_id: filingId,
      });
    }
  }

  return Array.from(byProject.values());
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
      map.set(normalizeForMatch(item.project_name), item);
    }
  }

  if (importCsvPath && fs.existsSync(importCsvPath)) {
    const csvText = fs.readFileSync(importCsvPath, 'utf8');
    const parsed = parseMoiCsv(csvText);
    for (const item of parsed) {
      map.set(normalizeForMatch(item.project_name), {
        ...(map.get(normalizeForMatch(item.project_name)) || {}),
        ...item,
      });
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
    referenceUrl: MOI_OPENDATA_JSON_URL,
  };
}

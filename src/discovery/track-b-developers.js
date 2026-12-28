import fs from 'node:fs';
import path from 'node:path';
import { isMultiCityDeveloperPage } from '../filters/prefilter.js';
import { readJsonSafe, writeJsonAtomic } from '../utils/fs-atomic.js';
import { normalizeForMatch } from '../utils/text.js';

/**
 * Discovery Track B: Taichung Developer & Sales-Agency Master Roster Rotation.
 */

const ROLE_PRIORITY = Object.freeze({
  taichung_developer: 1,
  multi_city_developer: 2,
  sales_agency: 3,
});

export function loadDeveloperRoster(seedsDir) {
  const rosterPath = path.join(seedsDir, 'taichung-developers.json');
  const data = readJsonSafe(rosterPath, {
    local_developers: [],
    multi_city_developers: [],
    sales_agencies: [],
  });

  const groups = [
    [data.local_developers, 'taichung_developer'],
    [data.multi_city_developers, 'multi_city_developer'],
    [data.sales_agencies, 'sales_agency'],
  ];

  const byKey = new Map();
  for (const [list, role] of groups) {
    if (!Array.isArray(list)) continue;
    for (const rawName of list) {
      if (typeof rawName !== 'string') continue;
      const name = normalizeForMatch(rawName);
      if (!name) continue;
      const key = name.toLowerCase();
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { name, role });
      } else if (ROLE_PRIORITY[role] > ROLE_PRIORITY[existing.role]) {
        existing.role = role;
      }
    }
  }

  return Array.from(byKey.values());
}

/**
 * Generic/colliding short words that must keep their corporate suffix (e.g. 櫻花建設, 時代建設)
 * so Meta Ad Library search stays focused on housing developers rather than unrelated brands.
 */
const AMBIGUOUS_BRAND_STEMS = new Set([
  '時代', '櫻花', '太子', '國泰', '大陸', '國美', '勤美', '麗寶',
  '有富', '創意家', '簡創', '凱爾', '大境', '品山', '北鑫', '林泰',
  '和宜', '和築', '佳泰', '佳茂', '大華', '立彩', '永福', '富來',
  '承園', '京日', '大熊', '新業', '統一', '遠東', '新光', '富邦',
  '勝發', '長安', '方舟', '生活家', '日興', '正佳', '順福', '福寶',
  '永宏', '誠居', '木東', '百共', '思創', '和瑞', '巨陽',
]);

const CORPORATE_SUFFIX_RE =
  /(?:房地產|營建機構|營建|建設|開發|機構|地產|建築團隊|建築行銷|建築|國際|集團|興業|實業|企業|廣告|行銷|代銷)$/u;

const LEGAL_FORM_SUFFIX_RE = /(?:\s*[（(]股[）)]\s*公司|股份有限公司|有限公司)$/u;

const EXTRA_STEM_SUFFIX_RE = /(?:發展|投資|建業|營造)$/u;

function stripLegalSuffix(name) {
  let s = normalizeForMatch(typeof name === 'string' ? name : String(name ?? ''));
  let prev;
  do {
    prev = s;
    s = s.replace(LEGAL_FORM_SUFFIX_RE, '').trim();
  } while (s !== prev && s.length > 0);
  return s;
}

/**
 * Extracts a normalized lowercase brand stem for deduplication across all roster buckets.
 * Strips legal forms (股份有限公司 / 有限公司 / (股)公司 / （股）公司) first, then strips
 * trailing CORPORATE_SUFFIX_RE (and 發展/投資/建業/營造) iteratively while keeping length >= 2.
 */
export function extractDeveloperStem(name) {
  let s = stripLegalSuffix(name);
  if (!s) return '';
  let prev;
  do {
    prev = s;
    const next = s
      .replace(LEGAL_FORM_SUFFIX_RE, '')
      .replace(CORPORATE_SUFFIX_RE, '')
      .replace(EXTRA_STEM_SUFFIX_RE, '')
      .trim();
    if (next.length >= 2) {
      s = next;
    }
  } while (s !== prev);
  return s.toLowerCase();
}

/**
 * Extracts a concise brand stem for Meta Ad Library search so pages like
 * 「豐邑翫美」(under 豐邑機構) or 「大城吾界」(0-text video under 大城營建) are never missed.
 */
export function deriveDeveloperSearchQuery(entry) {
  const name = String(entry?.name || '').trim();
  const role = entry?.role || 'taichung_developer';
  if (!name) return '';

  const stripped = name.replace(CORPORATE_SUFFIX_RE, '').trim();
  const useStem =
    stripped.length >= 2 &&
    stripped !== name &&
    !AMBIGUOUS_BRAND_STEMS.has(stripped);

  const keyword = useStem ? stripped : name;

  if (role === 'taichung_developer') {
    return keyword;
  }
  if (role === 'multi_city_developer') {
    return `${keyword} 台中`;
  }
  // sales_agency: keep full agency name + 台中 for precision
  return `${name} 台中`;
}

export function buildTrackBQueries(rosterEntries, { cursor = 0, batchSize = 8 } = {}) {
  if (!Array.isArray(rosterEntries) || rosterEntries.length === 0) {
    return { queries: [], nextCursor: 0, totalEntries: 0 };
  }

  const safeCursor =
    ((Number.isInteger(cursor) ? cursor : 0) % rosterEntries.length + rosterEntries.length) %
    rosterEntries.length;
  const safeBatchSize = Math.max(0, Number.isInteger(batchSize) ? batchSize : 8);
  const count = Math.min(safeBatchSize, rosterEntries.length);
  const queries = [];
  const seenQueries = new Set();

  for (let i = 0; i < count; i += 1) {
    const idx = (safeCursor + i) % rosterEntries.length;
    const entry = rosterEntries[idx];
    const query = deriveDeveloperSearchQuery(entry);
    if (!query || seenQueries.has(query)) continue;
    seenQueries.add(query);
    queries.push({
      track: 'track_b_developers',
      query,
      hint: {
        developer: entry.name,
        suggestedCategory:
          entry.role === 'multi_city_developer' || entry.role === 'sales_agency'
            ? 'multi_city_developer'
            : 'taichung_project',
      },
    });
  }

  return {
    queries,
    nextCursor: (safeCursor + count) % rosterEntries.length,
    totalEntries: rosterEntries.length,
  };
}

const VALID_ROSTER_BUCKETS = new Set([
  'local_developers',
  'multi_city_developers',
  'sales_agencies',
]);

const ROSTER_NOISE_RE =
  /^(?:無|未知|不詳|自建|個人|自然人|地主|待查|暫無|無資料|na|n\/a|-+)$/i;

const ROSTER_NON_BUILDER_RE =
  /(?:銀行|信託|合作金庫|農會|漁會|信用合作社|建築經理|建經|產險|人壽|保險|融資|當舖|仲介|房屋仲介|室內設計|裝潢|廚具|家具|診所|補習班|咖啡)/u;

const ROSTER_STRICT_SUFFIX_RE =
  /(?:建設|開發|營建|營造|地產|建築|建業|機構|興業|實業|企業|國際|集團|代銷|廣告|行銷|房地產)$/u;

const SALES_AGENCY_SUFFIX_RE = /(?:代銷|廣告|行銷)$/u;

// Splits compound developer strings while preserving single brand names:
// - Always split on × / ／ / / / 、 / , / & / ＆ / + / 與 / 及
// - Split on X / x only when surrounded by whitespace or between a builder suffix and CJK
// - Split on · / . / ． / - only immediately after a builder/agency suffix before CJK
const COMPOUND_DEVELOPER_SPLIT_RE =
  /\s*(?:[×／\/、,&＆+]|與|及)\s*|\s+[xX]\s+|(?<=(?:建設|開發|營建|營造|地產|建築|建業|機構|興業|實業|企業|國際|集團|代銷|廣告|行銷|房地產|投資))[xX·.．-](?=[\u4e00-\u9fff])/u;

function splitCompoundDevelopers(normalized) {
  return normalized
    .split(COMPOUND_DEVELOPER_SPLIT_RE)
    .map((part) => stripLegalSuffix(part))
    .filter(Boolean);
}

/**
 * Auto-learns validated developer(s) or sales agency(ies) into `taichung-developers.json`.
 * Splits compound developer strings, strips legal suffixes, deduplicates by exact normalized
 * lowercase name OR brand stem (length >= 2) across all 3 buckets, and routes sales agencies
 * and multi-city corporate developers to their respective buckets when `bucket` is omitted.
 */
export function learnDeveloperToRoster(
  seedsDir,
  developerName,
  { bucket = null, strictSuffix = true, requireExistingFile = false } = {},
) {
  const rawNormalized = normalizeForMatch(
    typeof developerName === 'string' ? developerName : String(developerName ?? ''),
  );
  if (!rawNormalized) {
    return { added: false, reason: 'empty', addedDevelopers: [] };
  }
  // Check whole-string noise before splitting so e.g. 'n/a' reports reason: 'noise'
  if (ROSTER_NOISE_RE.test(rawNormalized)) {
    return { added: false, reason: 'noise', developer: rawNormalized, addedDevelopers: [] };
  }

  const candidates = splitCompoundDevelopers(rawNormalized);
  if (candidates.length === 0) {
    return { added: false, reason: 'empty', addedDevelopers: [] };
  }

  const validCandidates = [];
  let firstReject = null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (ROSTER_NOISE_RE.test(candidate)) {
      if (!firstReject) firstReject = { reason: 'noise', developer: candidate };
      continue;
    }
    if (candidate.length < 2 || candidate.length > 24) {
      if (!firstReject) firstReject = { reason: 'invalid_length', developer: candidate };
      continue;
    }
    if (ROSTER_NON_BUILDER_RE.test(candidate)) {
      if (!firstReject) firstReject = { reason: 'non_builder', developer: candidate };
      continue;
    }
    if (strictSuffix && !ROSTER_STRICT_SUFFIX_RE.test(candidate)) {
      if (!firstReject) firstReject = { reason: 'missing_suffix', developer: candidate };
      continue;
    }
    validCandidates.push(candidate);
  }

  if (validCandidates.length === 0) {
    return {
      added: false,
      reason: firstReject?.reason || 'empty',
      developer: firstReject?.developer || rawNormalized,
      addedDevelopers: [],
    };
  }

  if (!seedsDir) {
    return {
      added: false,
      reason: 'roster_missing',
      developer: validCandidates[0],
      addedDevelopers: [],
    };
  }

  const rosterPath = path.join(seedsDir, 'taichung-developers.json');
  if (requireExistingFile && !fs.existsSync(rosterPath)) {
    return { added: false, reason: 'roster_missing' };
  }

  const data = readJsonSafe(rosterPath, {
    description: '台中建商與代銷母體名錄（供 Track B 定期輪巡 Meta Ad Library）',
    local_developers: [],
    multi_city_developers: [],
    sales_agencies: [],
  });

  const buckets = {
    local_developers: Array.isArray(data?.local_developers) ? [...data.local_developers] : [],
    multi_city_developers: Array.isArray(data?.multi_city_developers)
      ? [...data.multi_city_developers]
      : [],
    sales_agencies: Array.isArray(data?.sales_agencies) ? [...data.sales_agencies] : [],
  };

  const existingKeys = new Set();
  const existingStems = new Set();
  for (const list of [
    buckets.local_developers,
    buckets.multi_city_developers,
    buckets.sales_agencies,
  ]) {
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const norm = stripLegalSuffix(raw);
      if (!norm) continue;
      existingKeys.add(norm.toLowerCase());
      const stem = extractDeveloperStem(norm);
      if (stem.length >= 2) existingStems.add(stem);
    }
  }

  const addedDevelopers = [];
  let duplicateCandidate = null;
  for (const candidate of validCandidates) {
    const key = candidate.toLowerCase();
    const stem = extractDeveloperStem(candidate);
    if (existingKeys.has(key) || (stem.length >= 2 && existingStems.has(stem))) {
      if (!duplicateCandidate) duplicateCandidate = candidate;
      continue;
    }

    const targetBucket = VALID_ROSTER_BUCKETS.has(bucket)
      ? bucket
      : SALES_AGENCY_SUFFIX_RE.test(candidate)
        ? 'sales_agencies'
        : isMultiCityDeveloperPage(candidate)
          ? 'multi_city_developers'
          : 'local_developers';

    buckets[targetBucket].push(candidate);
    existingKeys.add(key);
    if (stem.length >= 2) existingStems.add(stem);
    addedDevelopers.push({ developer: candidate, bucket: targetBucket });
  }

  if (addedDevelopers.length === 0) {
    return {
      added: false,
      reason: 'duplicate',
      developer: duplicateCandidate || validCandidates[0],
      addedDevelopers: [],
    };
  }

  const updated = {
    ...(data && typeof data === 'object' ? data : {}),
    local_developers: buckets.local_developers,
    multi_city_developers: buckets.multi_city_developers,
    sales_agencies: buckets.sales_agencies,
  };
  writeJsonAtomic(rosterPath, updated);

  const total =
    buckets.local_developers.length +
    buckets.multi_city_developers.length +
    buckets.sales_agencies.length;

  return {
    added: true,
    developer: addedDevelopers[0].developer,
    bucket: addedDevelopers[0].bucket,
    total,
    addedDevelopers,
  };
}

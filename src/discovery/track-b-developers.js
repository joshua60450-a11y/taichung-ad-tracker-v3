import fs from 'node:fs';
import path from 'node:path';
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

/**
 * Auto-learns a validated developer or sales agency into `taichung-developers.json`.
 */
export function learnDeveloperToRoster(
  seedsDir,
  developerName,
  { bucket = null, strictSuffix = true, requireExistingFile = false } = {},
) {
  const developer = normalizeForMatch(
    typeof developerName === 'string' ? developerName : String(developerName ?? ''),
  );
  if (!developer) {
    return { added: false, reason: 'empty' };
  }
  if (ROSTER_NOISE_RE.test(developer)) {
    return { added: false, reason: 'noise', developer };
  }
  if (developer.length < 2 || developer.length > 24) {
    return { added: false, reason: 'invalid_length', developer };
  }
  if (ROSTER_NON_BUILDER_RE.test(developer)) {
    return { added: false, reason: 'non_builder', developer };
  }
  if (strictSuffix && !ROSTER_STRICT_SUFFIX_RE.test(developer)) {
    return { added: false, reason: 'missing_suffix', developer };
  }

  if (!seedsDir) {
    return { added: false, reason: 'roster_missing', developer };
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

  const localDevelopers = Array.isArray(data?.local_developers) ? [...data.local_developers] : [];
  const multiCityDevelopers = Array.isArray(data?.multi_city_developers)
    ? [...data.multi_city_developers]
    : [];
  const salesAgencies = Array.isArray(data?.sales_agencies) ? [...data.sales_agencies] : [];

  const existingKeys = new Set();
  for (const raw of [...localDevelopers, ...multiCityDevelopers, ...salesAgencies]) {
    if (typeof raw !== 'string') continue;
    const norm = normalizeForMatch(raw);
    if (norm) existingKeys.add(norm.toLowerCase());
  }

  if (existingKeys.has(developer.toLowerCase())) {
    return { added: false, reason: 'duplicate', developer };
  }

  const targetBucket = VALID_ROSTER_BUCKETS.has(bucket)
    ? bucket
    : SALES_AGENCY_SUFFIX_RE.test(developer)
      ? 'sales_agencies'
      : 'local_developers';

  const buckets = {
    local_developers: localDevelopers,
    multi_city_developers: multiCityDevelopers,
    sales_agencies: salesAgencies,
  };
  buckets[targetBucket].push(developer);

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
    developer,
    bucket: targetBucket,
    total,
  };
}

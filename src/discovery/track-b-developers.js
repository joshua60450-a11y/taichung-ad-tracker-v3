import path from 'node:path';
import { readJsonSafe } from '../utils/fs-atomic.js';

/**
 * Discovery Track B: Taichung Developer & Sales-Agency Master Roster Rotation.
 */

export function loadDeveloperRoster(seedsDir) {
  const rosterPath = path.join(seedsDir, 'taichung-developers.json');
  const data = readJsonSafe(rosterPath, {
    local_developers: [],
    multi_city_developers: [],
    sales_agencies: [],
  });

  const entries = [
    ...(data.local_developers || []).map((name) => ({ name, role: 'taichung_developer' })),
    ...(data.multi_city_developers || []).map((name) => ({ name, role: 'multi_city_developer' })),
    ...(data.sales_agencies || []).map((name) => ({ name, role: 'sales_agency' })),
  ];

  return entries;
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

  const count = Math.min(batchSize, rosterEntries.length);
  const queries = [];
  const seenQueries = new Set();

  for (let i = 0; i < count; i += 1) {
    const idx = (cursor + i) % rosterEntries.length;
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
    nextCursor: (cursor + count) % rosterEntries.length,
    totalEntries: rosterEntries.length,
  };
}

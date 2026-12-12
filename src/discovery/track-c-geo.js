import { TAICHUNG_DISTRICTS, TAICHUNG_ZONES } from '../config/constants.js';

/**
 * Discovery Track C: Taichung Exclusive Redevelopment Zones × 04-2/04-3 Landlines × All 29 Districts Batch Rotation.
 *
 * Systematically rotates across:
 * 1. Taichung exclusive redevelopment zones (七期, 十四期, 水湳經貿園區, 機捷特區, 十三期, 烏日高鐵特區, 單元二... etc.)
 * 2. Taichung landline prefixes (04-2 / 04-3) combined with new-housing terms (預約賞屋 / 接待會館 / 預售 / 新案)
 * 3. All 29 Taichung administrative districts (including outer-ring & coastal districts so none are neglected!)
 */

export function buildFullTrackCPool() {
  const pool = [];

  // Group 1: Taichung landline prefixes (04-2 / (04)2 / 04-3) & 0800 Taichung hotlines × reception/hotline variants
  // Covers 接待中心, 接待會館, 預約專線(38%), 禮賓專線(18%), 貴賓專線, 賞屋專線, 鑑賞專線, 預約鑑賞, 預約賞屋, and 0800 projects!
  const phoneCombos = [
    '04-2 接待中心',
    '04-2 接待會館',
    '04-2 預約專線',
    '04-2 禮賓專線',
    '04-2 貴賓專線',
    '04-2 預約賞屋',
    '04-2 賞屋專線',
    '04-2 鑑賞專線',
    '04-2 預約鑑賞',
    '04-2 搶先預約',
    '04-2 線上預約',
    '04-2 2-3房',
    '04-2 3-4房',
    '04-2 預售屋 建案',
    '04-2 台中 新案',
    '(04)2 接待中心',
    '(04)2 接待會館',
    '(04)2 預約專線',
    '(04)2 禮賓專線',
    '(04)2 貴賓專線',
    '(04)2 預約賞屋',
    '(04)2 預約鑑賞',
    '(04)2 賞屋專線',
    '(04)2 2-3房',
    '04-3 接待中心',
    '04-3 接待會館',
    '04-3 預約專線',
    '04-3 禮賓專線',
    '04-3 貴賓專線',
    '04-3 預約賞屋',
    '04-3 預約鑑賞',
    '04-3 台中 建案',
    '0800 台中 接待中心',
    '0800 台中 接待會館',
    '0800 台中 預約專線',
    '0800 台中 禮賓專線',
    '0800 台中 貴賓專線',
    '0800 台中 預約賞屋',
    '0800 台中 預約鑑賞',
    '0800 台中 2-3房',
    '0800 北屯 機捷',
    '0800 西屯 七期',
  ];
  for (const q of phoneCombos) {
    pool.push({
      track: 'track_c_geo',
      subtype: 'phone_prefix',
      query: q,
      hint: {},
    });
  }

  // Group 2: High-yield Taichung short-name zones (BOTH Chinese & Arabic numerals: 13期/14期/7期!)
  // & completed-project (成屋/新成屋) queries — catches projects omitting literal 預售/新建案/接待會館
  const zoneReceptionCombos = [
    { query: '七期 接待中心', hint: { zone: '七期重劃區' } },
    { query: '七期 貴賓專線', hint: { zone: '七期重劃區' } },
    { query: '7期 接待中心', hint: { zone: '七期重劃區' } },
    { query: '7期 預約', hint: { zone: '七期重劃區' } },
    { query: '十四期 接待中心', hint: { zone: '十四期重劃區' } },
    { query: '十四期 貴賓專線', hint: { zone: '十四期重劃區' } },
    { query: '14期 接待會館', hint: { zone: '十四期重劃區' } },
    { query: '14期 接待中心', hint: { zone: '十四期重劃區' } },
    { query: '14期 2-3房', hint: { zone: '十四期重劃區' } },
    { query: '台中14期', hint: { zone: '十四期重劃區' } },
    { query: '十三期 接待中心', hint: { zone: '十三期重劃區' } },
    { query: '十三期 貴賓專線', hint: { zone: '十三期重劃區' } },
    { query: '13期 接待會館', hint: { zone: '十三期重劃區' } },
    { query: '13期 接待中心', hint: { zone: '十三期重劃區' } },
    { query: '13期 2-3房', hint: { zone: '十三期重劃區' } },
    { query: '台中13期', hint: { zone: '十三期重劃區' } },
    { query: '12期 預約', hint: { zone: '十二期重劃區' } },
    { query: '11期 預約', hint: { zone: '十一期重劃區' } },
    { query: '8期 預約', hint: { zone: '八期重劃區' } },
    { query: '水湳 接待中心', hint: { zone: '水湳經貿園區' } },
    { query: '水湳 貴賓專線', hint: { zone: '水湳經貿園區' } },
    { query: '機捷特區 接待中心', hint: { zone: '機捷特區' } },
    { query: '機捷特區 貴賓專線', hint: { zone: '機捷特區' } },
    { query: '北屯機捷 預約', hint: { zone: '機捷特區', district: '北屯區' } },
    { query: '烏日高鐵 接待中心', hint: { zone: '烏日高鐵特區', district: '烏日區' } },
    { query: '台中高鐵 接待中心', hint: { zone: '烏日高鐵特區', district: '烏日區' } },
    { query: '單元二 接待會館', hint: { zone: '單元二' } },
    { query: '單元二 接待中心', hint: { zone: '單元二' } },
    { query: '單元三 接待會館', hint: { zone: '單元三' } },
    { query: '單元四 接待會館', hint: { zone: '單元四' } },
    { query: '單元四 接待中心', hint: { zone: '單元四' } },
    { query: '單元五 接待會館', hint: { zone: '單元五' } },
    { query: '單元八 接待會館', hint: { zone: '單元八' } },
    { query: '單元十二 接待中心', hint: { zone: '單元十二' } },
    { query: '台中港 接待中心', hint: { zone: '台中港市鎮中心' } },
    { query: '北屯 接待中心', hint: { district: '北屯區' } },
    { query: '西屯 接待中心', hint: { district: '西屯區' } },
    { query: '南屯 接待中心', hint: { district: '南屯區' } },
    { query: '沙鹿 接待中心', hint: { district: '沙鹿區' } },
    { query: '太平 接待中心', hint: { district: '太平區' } },
    { query: '大里 接待中心', hint: { district: '大里區' } },
    { query: '豐原 接待中心', hint: { district: '豐原區' } },
    { query: '潭子 接待中心', hint: { district: '潭子區' } },
    { query: '台中 成屋 接待中心', hint: {} },
    { query: '台中 新成屋 預約賞屋', hint: {} },
    { query: '台中 2-3房 接待中心', hint: {} },
    { query: '台中 3房 貴賓專線', hint: {} },
  ];
  for (const item of zoneReceptionCombos) {
    pool.push({
      track: 'track_c_geo',
      subtype: 'zone_reception',
      query: item.query,
      hint: item.hint,
    });
  }

  // Group 3: Taichung exclusive zones × 預售
  for (const zone of TAICHUNG_ZONES) {
    pool.push({
      track: 'track_c_geo',
      subtype: 'zone',
      query: `${zone} 預售`,
      hint: { zone },
    });
  }

  // Group 4: All 29 Taichung administrative districts (guarantees full 29-district rotation!)
  for (const district of TAICHUNG_DISTRICTS) {
    // Prefix with 台中 for 大安區 / 中區 / 東區 / 南區 / 西區 / 北區 to eliminate outer-county collisions
    const needsPrefix = ['中區', '東區', '南區', '西區', '北區', '大安區'].includes(district);
    const districtLabel = needsPrefix ? `台中${district}` : district;
    pool.push({
      track: 'track_c_geo',
      subtype: 'district',
      query: `${districtLabel} 新建案`,
      hint: { district },
    });
  }

  return pool;
}

/**
 * High-hit, low-noise Taichung new-housing radar queries executed on EVERY scheduled run
 * (shallow scroll depth = 8) so newly launched Taichung projects are discovered within 12 hours
 * instead of waiting 4–5 days for the full Track C pool to rotate back around.
 */
export const EVERY_RUN_RADAR_QUERIES = Object.freeze([
  '04-2 接待會館',
  '04-2 接待中心',
  '04-2 預約專線',
  '04-2 貴賓專線',
  '(04)2 預約',
  '0800 台中 預約',
]);

export function buildRadarQueries({ excludeQueries = [] } = {}) {
  const excluded = new Set(excludeQueries);
  return EVERY_RUN_RADAR_QUERIES.filter((q) => !excluded.has(q)).map((q) => ({
    track: 'track_c_radar',
    subtype: 'radar',
    query: q,
    maxScrolls: 8,
    hint: {},
  }));
}

export function buildTrackCQueries({ cursor = 0, batchSize = 8 } = {}) {
  const pool = buildFullTrackCPool();
  const count = Math.min(batchSize, pool.length);
  const queries = [];

  for (let i = 0; i < count; i += 1) {
    const idx = (cursor + i) % pool.length;
    queries.push(pool[idx]);
  }

  return {
    queries,
    nextCursor: (cursor + count) % pool.length,
    totalPoolSize: pool.length,
  };
}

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

  // Group 1: Taichung exclusive zones
  for (const zone of TAICHUNG_ZONES) {
    pool.push({
      track: 'track_c_geo',
      subtype: 'zone',
      query: `${zone} 預售`,
      hint: { zone },
    });
  }

  // Group 2: Taichung landline prefixes (04-2 / 04-3) × reception / presale signals
  const phoneCombos = [
    '04-2 接待會館 預約賞屋',
    '04-2 預售屋 建案',
    '04-2 台中 新案 公開',
    '04-3 接待會館 預約賞屋',
    '04-3 台中 建案',
    '(04)2 接待會館 台中',
  ];
  for (const q of phoneCombos) {
    pool.push({
      track: 'track_c_geo',
      subtype: 'phone_prefix',
      query: q,
      hint: {},
    });
  }

  // Group 3: All 29 Taichung administrative districts (guarantees full 29-district rotation!)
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

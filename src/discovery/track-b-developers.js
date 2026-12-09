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

export function buildTrackBQueries(rosterEntries, { cursor = 0, batchSize = 8 } = {}) {
  if (!Array.isArray(rosterEntries) || rosterEntries.length === 0) {
    return { queries: [], nextCursor: 0, totalEntries: 0 };
  }

  const count = Math.min(batchSize, rosterEntries.length);
  const queries = [];
  for (let i = 0; i < count; i += 1) {
    const idx = (cursor + i) % rosterEntries.length;
    const entry = rosterEntries[idx];
    // For multi-city developers and national sales agencies, include 台中 to keep discovery focused
    const query =
      entry.role === 'taichung_developer' ? entry.name : `${entry.name} 台中`;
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

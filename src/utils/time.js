import { TAIPEI_TIMEZONE } from '../config/constants.js';

/**
 * Formats a Date (or timestamp) as an ISO-8601 string explicitly in Taiwan time (+08:00),
 * e.g. "2026-12-09T11:00:05+08:00".
 */
export function formatTaipeiISO(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) {
    throw new RangeError(`Invalid date provided to formatTaipeiISO: ${date}`);
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TAIPEI_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}T${map.hour}:${map.minute}:${map.second}+08:00`;
}

/**
 * Formats a Date as YYYY-MM-DD in Asia/Taipei timezone.
 */
export function formatTaipeiDate(date = new Date()) {
  return formatTaipeiISO(date).slice(0, 10);
}

/**
 * Converts a Meta Unix timestamp (seconds or milliseconds) or ISO string into YYYY-MM-DD (Asia/Taipei).
 */
export function normalizeMetaDate(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return formatTaipeiDate(new Date(ms));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{10}$/.test(trimmed)) {
      return formatTaipeiDate(new Date(Number(trimmed) * 1000));
    }
    if (/^\d{13}$/.test(trimmed)) {
      return formatTaipeiDate(new Date(Number(trimmed)));
    }
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return formatTaipeiDate(new Date(parsed));
    }
  }
  return null;
}

/**
 * Computes inclusive running days between startDate (YYYY-MM-DD) and endDate (or today in Taipei).
 */
export function computeRunningDays(startDate, endDate = null, now = new Date()) {
  if (!startDate || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return 1;
  const effectiveEnd =
    endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate) ? endDate : formatTaipeiDate(now);
  const startMs = Date.parse(`${startDate}T00:00:00+08:00`);
  const endMs = Date.parse(`${effectiveEnd}T00:00:00+08:00`);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return 1;
  const diffDays = Math.floor((endMs - startMs) / 86_400_000) + 1;
  return Math.max(1, diffDays);
}

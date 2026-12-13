import fs from 'node:fs';

export const VALID_FB_AUTH_MODES = Object.freeze(['gated_only', 'all', 'off']);

function isFacebookCookie(cookie) {
  const domain = String(cookie?.domain || '').trim().replace(/^\./, '');
  return /(?:^|\.)facebook\.com$/i.test(domain);
}

function isCookieExpired(cookie, nowSec) {
  if (!cookie) return false;
  return typeof cookie.expires === 'number' && cookie.expires > 0 && cookie.expires < nowSec;
}

function findCookieByName(cookies, name) {
  return cookies.find(
    (c) =>
      String(c?.name || '') === name &&
      typeof c?.value === 'string' &&
      c.value.trim().length > 0 &&
      isFacebookCookie(c),
  );
}

/**
 * Inspects a local Playwright storageState JSON file without ever exposing raw cookie values.
 */
export function inspectStorageStateFile(filePath, { now = new Date() } = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    return {
      exists: false,
      valid: false,
      hasAuthCookies: false,
      expired: false,
      cookieCount: 0,
      updatedAt: null,
      reason: 'missing',
    };
  }

  let updatedAt = null;
  try {
    updatedAt = fs.statSync(filePath).mtime.toISOString();
  } catch {
    updatedAt = null;
  }

  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {
      exists: true,
      valid: false,
      hasAuthCookies: false,
      expired: false,
      cookieCount: 0,
      updatedAt,
      reason: 'invalid_format',
    };
  }

  if (!parsed || !Array.isArray(parsed.cookies)) {
    return {
      exists: true,
      valid: false,
      hasAuthCookies: false,
      expired: false,
      cookieCount: 0,
      updatedAt,
      reason: 'invalid_format',
    };
  }

  const fbCookies = parsed.cookies.filter(isFacebookCookie);
  const cUser = findCookieByName(fbCookies, 'c_user');
  const xs = findCookieByName(fbCookies, 'xs');
  const hasAuthCookies = Boolean(cUser && xs);

  const nowSec = now.getTime() / 1000;
  const expired =
    hasAuthCookies && (isCookieExpired(cUser, nowSec) || isCookieExpired(xs, nowSec));
  const valid = hasAuthCookies && !expired;

  let reason = 'ok';
  if (!hasAuthCookies) reason = 'missing_auth_cookies';
  else if (expired) reason = 'expired';

  return {
    exists: true,
    valid,
    hasAuthCookies,
    expired,
    cookieCount: fbCookies.length,
    updatedAt,
    reason,
  };
}

/**
 * Checks whether a live Playwright BrowserContext currently holds valid Facebook auth cookies.
 */
export async function isContextAuthenticated(context, { now = new Date() } = {}) {
  if (!context || typeof context.cookies !== 'function') return false;
  try {
    const cookies = await context.cookies('https://www.facebook.com');
    const cUser = cookies.find(
      (c) => String(c?.name || '') === 'c_user' && typeof c?.value === 'string' && c.value.trim().length > 0,
    );
    const xs = cookies.find(
      (c) => String(c?.name || '') === 'xs' && typeof c?.value === 'string' && c.value.trim().length > 0,
    );
    if (!cUser || !xs) return false;
    const nowSec = now.getTime() / 1000;
    if (isCookieExpired(cUser, nowSec) || isCookieExpired(xs, nowSec)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Detects whether an authenticated Meta Ad Library request hit a login/checkpoint wall or lost auth cookies.
 */
export function detectAuthExpiredOnPage({ url = '', bodyText = '', hasAuthCookies = true } = {}) {
  if (!hasAuthCookies) return true;
  if (/\/(?:login|checkpoint|two_step_verification|recover)\b/i.test(String(url))) {
    return true;
  }
  const text = String(bodyText || '');
  const hasLoginWallText = /(?:Log into Facebook|You must log in|登入 Facebook|請先登入)/i.test(text);
  const hasAdLibraryText = /(?:Ad Library|廣告檔案庫)/i.test(text);
  if (hasLoginWallText && !hasAdLibraryText) {
    return true;
  }
  return false;
}

/**
 * Returns true when a zero-ad page should be probed once with an authenticated context in `gated_only` mode.
 */
export function shouldProbeWithAuth(pageRec, { now = new Date(), probeIntervalHours = 24 } = {}) {
  if (!pageRec) return false;
  if (pageRec.requires_auth === true) return true;
  if (!pageRec.last_crawled_at) return true;
  if ((Number(pageRec.last_active_ad_count) || 0) > 0) return true;
  if (!pageRec.last_auth_probe_at) return true;
  const lastProbeMs = Date.parse(pageRec.last_auth_probe_at);
  if (Number.isNaN(lastProbeMs)) return true;
  return now.getTime() - lastProbeMs >= probeIntervalHours * 3600 * 1000;
}

/**
 * Sets owner-only read/write permissions (0600) on sensitive local files.
 */
export function ensureSecureFilePermissions(filePath) {
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on platforms where chmod is unsupported
  }
}

import { launchCrawlerBrowser } from './meta-ad-library.js';

/**
 * Meta Page ID Resolver & `profile.php?id=615...` Reverse-Lookup Converter.
 *
 * Facebook's New Pages Experience assigns profile IDs starting with `615...`
 * (e.g. `https://www.facebook.com/profile.php?id=61551234567890`), which often
 * differ from the canonical `view_all_page_id` used by Meta Ad Library.
 *
 * This module:
 * 1. Parses direct `view_all_page_id` from Meta Ad Library URLs or raw numeric IDs.
 * 2. Detects `profile.php?id=615...` or Facebook vanity URLs.
 * 3. Extracts the true delegate/canonical `page_id` from fetched HTML/JSON payloads,
 *    or falls back to Playwright live reverse-lookup via Facebook & Meta Ad Library.
 */

/**
 * Parses user-supplied input (raw numeric ID, Meta Ad Library URL, or Facebook Page URL).
 *
 * @param {string} input
 * @returns {{ kind: 'view_all_page_id' | 'profile_615' | 'fb_url' | 'unknown', id: string | null, url: string | null }}
 */
export function parsePageInput(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) {
    return { kind: 'unknown', id: null, url: null };
  }

  // Raw numeric ID
  if (/^\d{6,20}$/.test(trimmed)) {
    if (trimmed.startsWith('615') && trimmed.length >= 14) {
      return {
        kind: 'profile_615',
        id: trimmed,
        url: `https://www.facebook.com/profile.php?id=${trimmed}`,
      };
    }
    return { kind: 'view_all_page_id', id: trimmed, url: null };
  }

  let parsed;
  try {
    parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
  } catch {
    return { kind: 'unknown', id: null, url: null };
  }

  // Meta Ad Library URL with view_all_page_id
  const viewAllPageId = parsed.searchParams.get('view_all_page_id');
  if (viewAllPageId && /^\d{6,20}$/.test(viewAllPageId)) {
    return {
      kind: 'view_all_page_id',
      id: viewAllPageId,
      url: parsed.toString(),
    };
  }

  // Facebook profile.php?id=615...
  if (parsed.pathname.includes('profile.php')) {
    const profileId = parsed.searchParams.get('id');
    if (profileId && /^\d{6,20}$/.test(profileId)) {
      return {
        kind: profileId.startsWith('615') ? 'profile_615' : 'fb_url',
        id: profileId,
        url: `https://www.facebook.com/profile.php?id=${profileId}`,
      };
    }
  }

  // General Facebook page URL (vanity username or /p/Name-100083.../)
  if (/facebook\.com$/i.test(parsed.hostname) || /\.facebook\.com$/i.test(parsed.hostname)) {
    return {
      kind: 'fb_url',
      id: null,
      url: parsed.toString(),
    };
  }

  return { kind: 'unknown', id: null, url: trimmed };
}

/**
 * Extracts canonical `view_all_page_id` and `page_name` from a Facebook / Ad Library HTML document.
 * Handles standard JSON, escaped JSON (`\"delegate_page\":...`), unquoted numbers, and `<title>`.
 * Scans all matches across each pattern so a non-615 canonical ID is always preferred over `originalProfileId`.
 */
export function extractCanonicalPageIdFromHtml(html, originalProfileId = null) {
  if (typeof html !== 'string' || !html) {
    return { pageId: null, pageName: null, source: null };
  }

  const patterns = [
    {
      name: 'view_all_page_id',
      re: /view_all_page_id(?:=|%3D|\\?"\s*[:=]\s*\\?"?)(\d{6,20})/gi,
    },
    {
      name: 'delegate_page_id',
      re: /(?:\\?")?delegate_page(?:\\?")?\s*:\s*\{[^}]*?(?:\\?")?id(?:\\?")?\s*:\s*(?:\\?")?(\d{6,20})(?:\\?")?/gi,
    },
    {
      name: 'associated_page_id',
      re: /(?:\\?")?associated_page_id(?:\\?")?\s*:\s*(?:\\?")?(\d{6,20})(?:\\?")?/gi,
    },
    {
      name: 'owning_profile_id',
      re: /(?:\\?")?page_id(?:\\?")?\s*:\s*(?:\\?")?(\d{6,20})(?:\\?")?/gi,
    },
    {
      name: 'pageID',
      re: /(?:\\?")?pageID(?:\\?")?\s*:\s*(?:\\?")?(\d{6,20})(?:\\?")?/gi,
    },
    {
      name: 'entity_id',
      re: /(?:\\?")?entity_id(?:\\?")?\s*:\s*(?:\\?")?(\d{6,20})(?:\\?")?/gi,
    },
  ];

  let foundId = null;
  let foundSource = null;

  for (const { name, re } of patterns) {
    for (const match of html.matchAll(re)) {
      const candidate = match[1];
      if (!candidate) continue;
      if (originalProfileId && candidate === originalProfileId) {
        if (!foundId) {
          foundId = candidate;
          foundSource = name;
        }
        continue;
      }
      foundId = candidate;
      foundSource = name;
      break;
    }
    if (foundId && (!originalProfileId || foundId !== originalProfileId)) {
      break;
    }
  }

  // Extract page name from og:title or <title>
  let pageName = null;
  const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  if (ogTitle?.[1]) {
    pageName = ogTitle[1].replace(/\s*\|\s*Facebook\s*$/i, '').trim();
  } else {
    const titleTag = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (titleTag?.[1]) {
      pageName = titleTag[1].replace(/\s*[-|]\s*Facebook\s*$/i, '').trim();
    }
  }

  return {
    pageId: foundId,
    pageName: pageName || null,
    source: foundSource,
  };
}

async function resolveViaPlaywright(parsed, originalProfileId, initialPageName = null) {
  const { browser, context } = await launchCrawlerBrowser({
    headless: true,
    blockHeavyAssets: true,
  });

  try {
    const page = await context.newPage();
    await page.goto(parsed.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForTimeout(1500);

    const redirected = parsePageInput(page.url());
    const html = await page.content();
    const extracted = extractCanonicalPageIdFromHtml(html, originalProfileId);
    const resolvedName = extracted.pageName || initialPageName || null;

    if (redirected.kind === 'view_all_page_id' && redirected.id) {
      return {
        pageId: redirected.id,
        pageName: resolvedName,
        convertedFromProfileId: originalProfileId,
        source: 'playwright_redirect',
      };
    }

    if (extracted.pageId && (!originalProfileId || extracted.pageId !== originalProfileId)) {
      return {
        pageId: extracted.pageId,
        pageName: resolvedName,
        convertedFromProfileId: originalProfileId,
        source: `playwright_html:${extracted.source}`,
      };
    }

    if (resolvedName) {
      const adLibUrl = `https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=TW&q=${encodeURIComponent(resolvedName)}&search_type=page`;
      await page.goto(adLibUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForTimeout(2000);
      const adRedirected = parsePageInput(page.url());
      if (adRedirected.kind === 'view_all_page_id' && adRedirected.id) {
        return {
          pageId: adRedirected.id,
          pageName: resolvedName,
          convertedFromProfileId: originalProfileId,
          source: 'playwright_ad_library_redirect',
        };
      }
      const adHtml = await page.content();
      const adExtracted = extractCanonicalPageIdFromHtml(adHtml, originalProfileId);
      if (adExtracted.pageId && (!originalProfileId || adExtracted.pageId !== originalProfileId)) {
        return {
          pageId: adExtracted.pageId,
          pageName: resolvedName,
          convertedFromProfileId: originalProfileId,
          source: `playwright_ad_library:${adExtracted.source}`,
        };
      }
    }

    return null;
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Resolves any user-supplied page identifier (including `profile.php?id=615...`)
 * into a canonical `view_all_page_id`.
 *
 * Uses a lightweight fetch first (injectable `fetchImpl` for unit testing), and optionally
 * falls back to headless Playwright live reverse-lookup when `playwrightFallback: true`.
 */
export async function resolveCanonicalPageId(input, options = {}) {
  const { fetchImpl = globalThis.fetch, playwrightFallback = false } = options;
  const parsed = parsePageInput(input);

  if (parsed.kind === 'view_all_page_id' && parsed.id) {
    return {
      pageId: parsed.id,
      pageName: null,
      convertedFromProfileId: null,
      source: 'direct',
    };
  }

  if (parsed.kind === 'unknown' || !parsed.url) {
    throw new Error(`無法解析粉專識別碼或網址：${input}`);
  }

  const originalProfileId = parsed.kind === 'profile_615' ? parsed.id : null;
  let extracted = { pageId: null, pageName: null, source: null };
  let fetchError = null;

  // Step 1: Fetch the Facebook page HTML to inspect delegate_page / pageID / view_all_page_id
  try {
    const res = await fetchImpl(parsed.url, {
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
      },
    });
    const html = await res.text();
    extracted = extractCanonicalPageIdFromHtml(html, originalProfileId);

    if (extracted.pageId && (!originalProfileId || extracted.pageId !== originalProfileId)) {
      return {
        pageId: extracted.pageId,
        pageName: extracted.pageName,
        convertedFromProfileId: originalProfileId,
        source: `html:${extracted.source}`,
      };
    }

    // Step 2: If we obtained pageName, reverse-lookup on Meta Ad Library search API/HTML
    if (extracted.pageName) {
      const adLibUrl = `https://www.facebook.com/ads/library/?active_status=all&ad_type=all&country=TW&q=${encodeURIComponent(extracted.pageName)}&search_type=page`;
      const adRes = await fetchImpl(adLibUrl, {
        redirect: 'follow',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
        },
      });
      const adHtml = await adRes.text();
      const adExtracted = extractCanonicalPageIdFromHtml(adHtml, originalProfileId);
      if (adExtracted.pageId && (!originalProfileId || adExtracted.pageId !== originalProfileId)) {
        return {
          pageId: adExtracted.pageId,
          pageName: extracted.pageName,
          convertedFromProfileId: originalProfileId,
          source: `ad_library_lookup:${adExtracted.source}`,
        };
      }
    }
  } catch (err) {
    fetchError = err;
  }

  // Step 3: Optional Playwright fallback for JS-rendered pages or blocked plain fetch
  if (playwrightFallback) {
    try {
      const pwResolved = await resolveViaPlaywright(
        parsed,
        originalProfileId,
        extracted.pageName,
      );
      if (pwResolved?.pageId) {
        return pwResolved;
      }
    } catch {
      // Fall through to fallback_original_id / error handling
    }
  }

  if (fetchError) {
    if (originalProfileId) {
      return {
        pageId: originalProfileId,
        pageName: extracted.pageName,
        convertedFromProfileId: originalProfileId,
        source: `network_fallback:${fetchError.message}`,
      };
    }
    throw new Error(`反查粉專 ID 失敗 (${parsed.url}): ${fetchError.message}`);
  }

  // Step 4: Fallback if 615... itself is directly accepted by Ad Library
  if (extracted.pageId || originalProfileId) {
    return {
      pageId: extracted.pageId || originalProfileId,
      pageName: extracted.pageName,
      convertedFromProfileId: originalProfileId,
      source: 'fallback_original_id',
    };
  }

  throw new Error(`無法從頁面擷取 view_all_page_id：${input}`);
}

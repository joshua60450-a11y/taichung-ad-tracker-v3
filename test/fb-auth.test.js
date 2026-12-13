import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT_DIR, getConfig } from '../src/config/env.js';
import {
  detectAuthExpiredOnPage,
  inspectStorageStateFile,
  shouldProbeWithAuth,
} from '../src/crawler/fb-auth.js';
import { crawlAdLibraryTarget } from '../src/crawler/meta-ad-library.js';
import { processPendingQueue } from '../src/pipeline/audit-queue.js';
import { reconcilePageAdLifecycle } from '../src/pipeline/lifecycle.js';
import { reconcilePagePendingStatus } from '../src/pipeline/run-pipeline.js';
import { StateStore } from '../src/pipeline/state-store.js';
import { MediaStore } from '../src/storage/media-store.js';

function makeTempStore() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fb-auth-'));
  const paths = {
    pagesFile: path.join(tmpDir, 'pages.json'),
    pendingFile: path.join(tmpDir, 'pending.json'),
    rejectedAdsFile: path.join(tmpDir, 'rejected-ads.json'),
    discoveryStateFile: path.join(tmpDir, 'discovery-state.json'),
    cacheMediaDir: path.join(tmpDir, '.cache', 'media'),
    webAdsFile: path.join(tmpDir, 'web', 'data', 'ads.json'),
    webMetaFile: path.join(tmpDir, 'web', 'data', 'meta.json'),
    webMediaDir: path.join(tmpDir, 'web', 'media'),
  };
  const store = new StateStore(paths);
  const mediaStore = new MediaStore({ r2: { enabled: false }, paths });
  return { tmpDir, paths, store, mediaStore };
}

describe('Facebook Authenticated Session (Option A Hybrid Mode)', () => {
  it('inspectStorageStateFile validates missing, malformed, valid, session, expired, and partial cookie files without leaking secrets', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-storage-'));
    const fixedNow = new Date('2026-12-13T08:00:00Z');
    const nowSec = fixedNow.getTime() / 1000;

    // 1. Missing file
    const missingRes = inspectStorageStateFile(path.join(tmpDir, 'does-not-exist.json'), { now: fixedNow });
    assert.deepEqual(missingRes, {
      exists: false,
      valid: false,
      hasAuthCookies: false,
      expired: false,
      cookieCount: 0,
      updatedAt: null,
      reason: 'missing',
    });

    // 2. Malformed JSON
    const badPath = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(badPath, '{not valid json', 'utf8');
    const badRes = inspectStorageStateFile(badPath, { now: fixedNow });
    assert.equal(badRes.exists, true);
    assert.equal(badRes.valid, false);
    assert.equal(badRes.reason, 'invalid_format');

    // 3. Valid future-expiry cookies (must NOT leak secret cookie values)
    const validPath = path.join(tmpDir, 'valid.json');
    fs.writeFileSync(
      validPath,
      JSON.stringify({
        cookies: [
          { name: 'c_user', value: 'SECRET_USER_12345', domain: '.facebook.com', expires: nowSec + 86400 },
          { name: 'xs', value: 'SECRET_XS_TOKEN', domain: '.facebook.com', expires: nowSec + 86400 },
          { name: 'datr', value: 'SECRET_DATR', domain: 'www.facebook.com', expires: nowSec + 86400 },
          { name: 'other', value: 'ignored', domain: '.example.com', expires: nowSec + 86400 },
        ],
      }),
      'utf8',
    );
    const validRes = inspectStorageStateFile(validPath, { now: fixedNow });
    assert.equal(validRes.exists, true);
    assert.equal(validRes.valid, true);
    assert.equal(validRes.hasAuthCookies, true);
    assert.equal(validRes.expired, false);
    assert.equal(validRes.cookieCount, 3);
    assert.equal(validRes.reason, 'ok');
    assert.ok(!JSON.stringify(validRes).includes('SECRET_'));

    // 4. Session cookies (expires: -1 or 0) are treated as valid
    const sessionPath = path.join(tmpDir, 'session.json');
    fs.writeFileSync(
      sessionPath,
      JSON.stringify({
        cookies: [
          { name: 'c_user', value: '10001', domain: '.facebook.com', expires: -1 },
          { name: 'xs', value: 'abc', domain: '.facebook.com', expires: 0 },
        ],
      }),
      'utf8',
    );
    const sessionRes = inspectStorageStateFile(sessionPath, { now: fixedNow });
    assert.equal(sessionRes.valid, true);
    assert.equal(sessionRes.expired, false);

    // 5. Expired cookie
    const expiredPath = path.join(tmpDir, 'expired.json');
    fs.writeFileSync(
      expiredPath,
      JSON.stringify({
        cookies: [
          { name: 'c_user', value: '10001', domain: '.facebook.com', expires: nowSec + 3600 },
          { name: 'xs', value: 'expired_val', domain: '.facebook.com', expires: nowSec - 10 },
        ],
      }),
      'utf8',
    );
    const expiredRes = inspectStorageStateFile(expiredPath, { now: fixedNow });
    assert.equal(expiredRes.valid, false);
    assert.equal(expiredRes.hasAuthCookies, true);
    assert.equal(expiredRes.expired, true);
    assert.equal(expiredRes.reason, 'expired');

    // 6. Missing xs cookie
    const partialPath = path.join(tmpDir, 'partial.json');
    fs.writeFileSync(
      partialPath,
      JSON.stringify({
        cookies: [{ name: 'c_user', value: '10001', domain: '.facebook.com', expires: nowSec + 3600 }],
      }),
      'utf8',
    );
    const partialRes = inspectStorageStateFile(partialPath, { now: fixedNow });
    assert.equal(partialRes.valid, false);
    assert.equal(partialRes.hasAuthCookies, false);
    assert.equal(partialRes.reason, 'missing_auth_cookies');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detectAuthExpiredOnPage identifies login walls, checkpoints, and lost cookies without false positives on Ad Library pages', () => {
    assert.equal(
      detectAuthExpiredOnPage({ url: 'https://www.facebook.com/login/?next=abc', bodyText: 'Ad Library', hasAuthCookies: true }),
      true,
    );
    assert.equal(
      detectAuthExpiredOnPage({ url: 'https://www.facebook.com/checkpoint/?next=abc', bodyText: '', hasAuthCookies: true }),
      true,
    );
    assert.equal(
      detectAuthExpiredOnPage({ url: 'https://www.facebook.com/ads/library/', bodyText: 'Ad Library', hasAuthCookies: false }),
      true,
    );
    assert.equal(
      detectAuthExpiredOnPage({ url: 'https://www.facebook.com/ads/library/', bodyText: 'Log into Facebook to continue', hasAuthCookies: true }),
      true,
    );
    assert.equal(
      detectAuthExpiredOnPage({
        url: 'https://www.facebook.com/ads/library/?view_all_page_id=1243655765747690',
        bodyText: 'Meta Ad Library\n~34 results\n華固建設\nLog into Facebook to download report',
        hasAuthCookies: true,
      }),
      false,
    );
  });

  it('shouldProbeWithAuth only probes new pages, active->0 drops, explicitly gated pages, or stale probes (>= 24h)', () => {
    const now = new Date('2026-12-13T12:00:00Z');
    assert.equal(shouldProbeWithAuth(null, { now }), false);
    assert.equal(shouldProbeWithAuth({ page_id: '1' }, { now }), true);
    assert.equal(
      shouldProbeWithAuth({ page_id: '1', last_crawled_at: '2026-12-13T10:00:00Z', last_active_ad_count: 10 }, { now }),
      true,
    );
    assert.equal(
      shouldProbeWithAuth(
        {
          page_id: '1',
          last_crawled_at: '2026-12-13T10:00:00Z',
          last_active_ad_count: 0,
          last_auth_probe_at: '2026-12-13T00:00:00Z',
        },
        { now },
      ),
      false,
    );
    assert.equal(
      shouldProbeWithAuth(
        {
          page_id: '1',
          last_crawled_at: '2026-12-12T10:00:00Z',
          last_active_ad_count: 0,
          last_auth_probe_at: '2026-12-12T10:00:00Z',
        },
        { now },
      ),
      true,
    );
    assert.equal(
      shouldProbeWithAuth(
        {
          page_id: '1',
          requires_auth: true,
          last_crawled_at: '2026-12-13T10:00:00Z',
          last_active_ad_count: 0,
          last_auth_probe_at: '2026-12-13T11:55:00Z',
        },
        { now },
      ),
      true,
    );
  });

  it('getConfig resolves fbAuth defaults and environment overrides cleanly', () => {
    const defCfg = getConfig({});
    assert.equal(defCfg.crawler.fbAuth.mode, 'gated_only');
    assert.equal(
      defCfg.crawler.fbAuth.storageStatePath,
      path.join(ROOT_DIR, '.cache', 'fb-storage-state.json'),
    );
    assert.equal(defCfg.paths.fbStorageStateFile, defCfg.crawler.fbAuth.storageStatePath);
    assert.equal(defCfg.crawler.fbAuth.authDelayMs, 3000);
    assert.equal(defCfg.crawler.fbAuth.probeZeroAdPages, true);

    const allCfg = getConfig({
      FB_AUTH_MODE: 'ALL',
      FB_STORAGE_STATE_PATH: 'custom/fb.json',
      FB_AUTH_DELAY_MS: '4500',
      FB_AUTH_PROBE_ZERO_AD_PAGES: 'false',
    });
    assert.equal(allCfg.crawler.fbAuth.mode, 'all');
    assert.equal(allCfg.crawler.fbAuth.storageStatePath, path.resolve(ROOT_DIR, 'custom/fb.json'));
    assert.equal(allCfg.crawler.fbAuth.authDelayMs, 4500);
    assert.equal(allCfg.crawler.fbAuth.probeZeroAdPages, false);

    const absPath = path.join(os.tmpdir(), 'abs-fb-auth.json');
    const offCfg = getConfig({ FB_AUTH_MODE: 'off', FB_STORAGE_STATE_PATH: absPath });
    assert.equal(offCfg.crawler.fbAuth.mode, 'off');
    assert.equal(offCfg.crawler.fbAuth.storageStatePath, absPath);

    const badCfg = getConfig({ FB_AUTH_MODE: 'bogus_mode' });
    assert.equal(badCfg.crawler.fbAuth.mode, 'gated_only');
  });

  it('lifecycle reconciliation preserves existing active ads & pending items when auth session is missing or expired (reachedEnd=false)', () => {
    const { tmpDir, store } = makeTempStore();
    const published = [
      {
        ad_archive_id: 'huaku_ad_1',
        page_id: '1243655765747690',
        page_name: '華固建設',
        status: 'active',
        is_active: true,
        start_date: '2026-12-04',
        end_date: null,
        gemini_audited: true,
        is_taichung_new_project: true,
      },
    ];
    store.savePublishedAds(published);
    store.savePending({
      items: {
        huaku_pending_1: {
          ad_archive_id: 'huaku_pending_1',
          page_id: '1243655765747690',
          page_name: '華固建設',
          status: 'active',
          queued_at: '2026-12-10T10:00:00+08:00',
        },
      },
    });

    for (const errCode of ['requires_auth_no_session', 'Facebook authenticated session expired or requires checkpoint']) {
      const rec = reconcilePageAdLifecycle(published, {
        pageId: '1243655765747690',
        activeAds: [],
        reachedEnd: false,
        error: errCode,
      });
      assert.equal(rec.markedEndedIds.length, 0);
      assert.equal(rec.updatedAds[0].status, 'active');

      const pendingMarked = reconcilePagePendingStatus(store, {
        pageId: '1243655765747690',
        activeAds: [],
        reachedEnd: false,
        error: errCode,
      });
      assert.equal(pendingMarked, 0);
      assert.equal(store.loadPending().items.huaku_pending_1.status, 'active');
    }

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('processPendingQueue with onlyPageIds audits ONLY targeted page ads while leaving other pages untouched', async () => {
    const { tmpDir, store, mediaStore } = makeTempStore();
    store.savePages({
      pages: {
        '1243655765747690': {
          page_id: '1243655765747690',
          page_name: '華固建設',
          category: 'multi_city_developer',
          requires_auth: true,
        },
        '999888': {
          page_id: '999888',
          page_name: '他案建商',
          category: 'taichung_project',
        },
      },
    });

    store.savePending({
      items: {
        other_1: {
          ad_archive_id: 'other_1',
          page_id: '999888',
          page_name: '他案建商',
          body: '台中西屯區新建案',
          images: [],
          queued_at: '2026-12-10T09:00:00+08:00',
        },
        huaku_1: {
          ad_archive_id: 'huaku_1',
          page_id: '1243655765747690',
          page_name: '華固建設',
          body: '【華固四季漫】台中水湳漢神洲際生活圈 04-2425-7688',
          images: [],
          queued_at: '2026-12-10T10:00:00+08:00',
        },
      },
    });

    const auditedIds = [];
    const mockAuditor = {
      async auditAd(item) {
        auditedIds.push(item.ad_archive_id);
        return {
          is_taichung_new_project: true,
          project_name: '華固四季漫',
          developer: '華固建設',
          district: '北屯區',
          zone: '十四期重劃區',
          primary_appeal: '商圈機能',
          secondary_appeals: ['公園綠地'],
          room_types: '2-3房',
          price_highlight: '',
          cta_type: '預約賞屋',
          ai_summary: '華固四季漫位於台中漢神洲際生活圈。',
          gemini_audited: true,
          gemini_model: 'gemini-3.5-flash-lite',
        };
      },
    };

    const stats = await processPendingQueue({
      stateStore: store,
      mediaStore,
      auditor: mockAuditor,
      maxPerRun: 50,
      delayMs: 0,
      onlyPageIds: ['1243655765747690'],
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    assert.deepEqual(auditedIds, ['huaku_1']);
    assert.equal(stats.attempted, 1);
    assert.equal(stats.approved, 1);

    const remaining = store.loadPending().items;
    assert.ok(remaining.other_1, 'Untargeted pending item must remain queued');
    assert.equal(remaining.huaku_1, undefined);

    const published = store.loadPublishedAds();
    assert.equal(published.length, 1);
    assert.equal(published[0].ad_archive_id, 'huaku_1');
    assert.equal(published[0].project_name, '華固四季漫');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('StateStore.upsertPage preserves requires_auth=true when subsequent updates omit requires_auth', () => {
    const { tmpDir, store } = makeTempStore();

    store.upsertPage({
      page_id: '1243655765747690',
      page_name: '華固建設',
      category: 'multi_city_developer',
      developer: '華固建設',
      requires_auth: true,
    });
    assert.equal(store.loadPages().pages['1243655765747690'].requires_auth, true);

    store.upsertPage({
      page_id: '1243655765747690',
      page_name: '華固建設',
      category: 'multi_city_developer',
      notes: 'updated notes without requires_auth flag',
    });
    assert.equal(store.loadPages().pages['1243655765747690'].requires_auth, true);

    store.upsertPage({
      page_id: '1243655765747690',
      page_name: '華固建設',
      category: 'multi_city_developer',
      requires_auth: false,
    });
    assert.equal(store.loadPages().pages['1243655765747690'].requires_auth, false);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('crawlAdLibraryTarget with expectAuth=true catches expired session even when SSR returns 0 ads with has_next_page=false', async () => {
    const ssrHtml = `<!doctype html><html><body><script type="application/json">${JSON.stringify({
      data: {
        ad_library_main: {
          search_results_connection: {
            count: 0,
            page_info: { end_cursor: '', has_next_page: false },
            edges: [],
          },
        },
      },
    })}</script></body></html>`;

    function makeMockSession({ pageUrl, cookies }) {
      const page = {
        on() {},
        url: () => pageUrl,
        async goto() {},
        async waitForLoadState() {},
        async waitForTimeout() {},
        async content() {
          return ssrHtml;
        },
        async evaluate(fn) {
          if (fn.toString().includes('document.body?.innerText')) {
            return 'Meta Ad Library\nNo ads match your search criteria';
          }
          return undefined;
        },
        async close() {},
      };
      return {
        newPage: async () => page,
        cookies: async () => cookies,
      };
    }

    // 1. Expired / missing cookies with SSR 0-ad fast-path -> MUST fail closed as auth_expired!
    const expiredRes = await crawlAdLibraryTarget(
      makeMockSession({
        pageUrl: 'https://www.facebook.com/login/?next=https%3A%2F%2Fwww.facebook.com%2Fads%2Flibrary%2F',
        cookies: [],
      }),
      { pageId: '1243655765747690', initialWaitMs: 5, expectAuth: true },
    );
    assert.equal(expiredRes.authExpired, true);
    assert.equal(expiredRes.reachedEnd, false);
    assert.equal(expiredRes.endReason, 'auth_expired');
    assert.deepEqual(expiredRes.ads, []);

    // 2. Valid cookies + Ad Library URL -> SSR 0-ad fast-path works with authExpired=false
    const validRes = await crawlAdLibraryTarget(
      makeMockSession({
        pageUrl: 'https://www.facebook.com/ads/library/?view_all_page_id=1243655765747690',
        cookies: [
          { name: 'c_user', value: '10001', expires: -1 },
          { name: 'xs', value: 'valid_token', expires: -1 },
        ],
      }),
      { pageId: '1243655765747690', initialWaitMs: 5, expectAuth: true },
    );
    assert.equal(validRes.authExpired, false);
    assert.equal(validRes.reachedEnd, true);
    assert.equal(validRes.endReason, 'ssr_has_next_page_false');
  });
});

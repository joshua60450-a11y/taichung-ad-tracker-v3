#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { TAICHUNG_DISTRICTS, VALID_DISTRICT_VALUES } from '../config/constants.js';
import { getConfig, loadDotEnv } from '../config/env.js';
import {
  isMetaLeadFormBoilerplate,
  stripLeadFormBoilerplateFromBody,
} from '../crawler/graphql-parser.js';
import { findUnboundMoiProjects, loadMoiTaichungProjects } from '../discovery/track-a-moi.js';
import { inspectStorageStateFile } from '../crawler/fb-auth.js';
import {
  buildSystemMeta,
  purgeIrrelevantPendingItems,
  reclassifyKnownMultiCityPages,
  unblockFalseTollFreeRejections,
} from '../pipeline/run-pipeline.js';
import { StateStore } from '../pipeline/state-store.js';
import { auditAndFixDistrictIntegrity } from '../filters/district-integrity.js';
import { stripMetaPlaceholders } from '../utils/text.js';
import { formatTaipeiISO } from '../utils/time.js';

loadDotEnv();

/**
 * Coverage & Data Integrity Audit Report Generator (`npm run audit`).
 */
export function runCoverageAudit(config, { fix = false } = {}) {
  const stateStore = new StateStore(config.paths);
  if (fix) {
    reclassifyKnownMultiCityPages(stateStore, console);
    unblockFalseTollFreeRejections(stateStore, console);
    purgeIrrelevantPendingItems(stateStore, console);
  }
  const pagesState = stateStore.loadPages();
  const pendingState = stateStore.loadPending();
  if (fix) {
    let cleanedPending = 0;
    for (const item of Object.values(pendingState.items || {})) {
      if (!item || typeof item !== 'object') continue;
      const nextBody = stripLeadFormBoilerplateFromBody(item.body || '', item.extra_texts || []);
      const prevExtras = Array.isArray(item.extra_texts) ? item.extra_texts : [];
      const nextExtras = prevExtras.filter((t) => !isMetaLeadFormBoilerplate(t));
      if (nextBody !== (item.body || '') || nextExtras.length !== prevExtras.length) {
        item.body = nextBody;
        if (Array.isArray(item.extra_texts)) {
          item.extra_texts = nextExtras;
        }
        cleanedPending += 1;
      }
    }
    if (cleanedPending > 0) {
      stateStore.savePending(pendingState);
      console.log(
        `  [Auto-Clean] Stripped Lead Form boilerplate from ${cleanedPending} pending item(s) in data/pending.json`,
      );
    }
  }
  const rejectedState = stateStore.loadRejectedAds();
  let ads = stateStore.loadPublishedAds();

  let fixedPlaceholders = 0;
  let fixedLeadForm = 0;
  if (fix && ads.length > 0) {
    ads = ads.map((ad) => {
      const strippedBody = stripLeadFormBoilerplateFromBody(ad.body || '');
      const nextBody = stripMetaPlaceholders(strippedBody);
      const nextTitle = stripMetaPlaceholders(ad.link_title || '');
      const nextCaption = stripMetaPlaceholders(ad.link_caption || '');
      const nextDesc = stripMetaPlaceholders(ad.link_description || '');
      if (strippedBody !== (ad.body || '')) {
        fixedLeadForm += 1;
      }
      if (
        nextBody !== (ad.body || '') ||
        nextTitle !== (ad.link_title || '') ||
        nextCaption !== (ad.link_caption || '') ||
        nextDesc !== (ad.link_description || '')
      ) {
        fixedPlaceholders += 1;
        return {
          ...ad,
          body: nextBody,
          link_title: nextTitle,
          link_caption: nextCaption,
          link_description: nextDesc,
        };
      }
      return ad;
    });
    if (fixedPlaceholders > 0) {
      stateStore.savePublishedAds(ads);
      if (fixedLeadForm > 0) {
        console.log(
          `  [Auto-Clean] Stripped Lead Form boilerplate from ${fixedLeadForm} published ad(s) in web/data/ads.json`,
        );
      }
    }
  }

  // District integrity audit & auto-remediation
  const districtAudit = auditAndFixDistrictIntegrity({ ads, pagesState, rejectedState, fix });
  if (fix) {
    if (districtAudit.adsChanged) {
      ads = districtAudit.ads;
      stateStore.savePublishedAds(ads);
    }
    if (districtAudit.pagesChanged) {
      stateStore.savePages(pagesState);
    }
    if (districtAudit.rejectedChanged) {
      stateStore.saveRejectedAds(rejectedState);
    }
    if (
      districtAudit.purgedAds > 0 ||
      districtAudit.fixedAds > 0 ||
      districtAudit.fixedPages > 0 ||
      districtAudit.downgradedPages > 0
    ) {
      console.log(
        `  [District-Fix] purgedOutsideTaichung=${districtAudit.purgedOutsideTaichung ?? districtAudit.purgedAds} purgedGatekeeper=${districtAudit.purgedGatekeeperAds || 0} fixedAds=${districtAudit.fixedAds} syncedPages=${districtAudit.fixedPages} downgradedPages=${districtAudit.downgradedPages || 0}`,
      );
    }
  } else {
    ads = districtAudit.ads;
  }

  const pages = Object.values(pagesState.pages || {});
  const activeAds = ads.filter((a) => a.status === 'active');
  const endedAds = ads.filter((a) => a.status === 'ended');

  // 1. MOI Taichung pre-sale reconciliation
  const moiProjects = loadMoiTaichungProjects(config.paths.seedsDir);
  const { bound: moiBound, unbound: moiUnbound } = findUnboundMoiProjects(moiProjects, pagesState);

  // 2. 29-district coverage matrix
  const districtCounts = Object.fromEntries(TAICHUNG_DISTRICTS.map((d) => [d, 0]));
  for (const ad of activeAds) {
    if (districtCounts[ad.district] !== undefined) {
      districtCounts[ad.district] += 1;
    }
  }
  const coveredDistricts = TAICHUNG_DISTRICTS.filter((d) => districtCounts[d] > 0);
  const zeroDistricts = TAICHUNG_DISTRICTS.filter((d) => districtCounts[d] === 0);

  // 3. Strict Gatekeeper & Data Integrity Checks on web/data/ads.json
  const issues = [];
  for (const ad of ads) {
    if (ad.gemini_audited !== true || ad.is_taichung_new_project !== true) {
      issues.push(`Ad ${ad.ad_archive_id} lacks gemini_audited=true / is_taichung_new_project=true`);
    }
    if (!VALID_DISTRICT_VALUES.includes(ad.district)) {
      issues.push(`Ad ${ad.ad_archive_id} has invalid district: "${ad.district}"`);
    }
    if (/\{\{[^{}]*\}\}/.test(`${ad.body || ''} ${ad.link_title || ''}`)) {
      issues.push(`Ad ${ad.ad_archive_id} still contains Meta {{...}} placeholder`);
    }
    if ((ad.secondary_appeals || []).length > 3) {
      issues.push(`Ad ${ad.ad_archive_id} has > 3 secondary_appeals`);
    }
    if (ad.status === 'active') {
      const pageRec = pagesState.pages?.[String(ad.page_id || '')];
      if (
        pageRec &&
        pageRec.category !== 'rejected' &&
        pageRec.last_reached_end === true &&
        pageRec.last_crawled_at &&
        ad.last_seen_at
      ) {
        const diffDays = (Date.parse(pageRec.last_crawled_at) - Date.parse(ad.last_seen_at)) / 86400000;
        if (diffDays > 7) {
          issues.push(
            `Ad ${ad.ad_archive_id} (${ad.project_name || ad.page_name}) is still active ${diffDays.toFixed(1)}d behind reachedEnd crawl (${pageRec.last_crawled_at})`,
          );
        }
      }
    }
    for (const img of ad.images || []) {
      if (img.startsWith('media/')) {
        const localFile = path.join(config.paths.webDir, img);
        if (!fs.existsSync(localFile)) {
          issues.push(`Ad ${ad.ad_archive_id} missing local media file: ${img}`);
        }
      }
    }
  }
  for (const issue of districtAudit.hardIssues) {
    issues.push(issue);
  }

  // 4. Pending queue & cached media check
  const pendingItems = Object.values(pendingState.items || {});
  const pendingWithCachedMedia = pendingItems.filter(
    (p) =>
      (p.cached_media?.images?.length || 0) > 0 ||
      Boolean(p.cached_media?.video) ||
      Boolean(p.cached_media?.videoPoster),
  ).length;

  const fbAuthCfg = config.crawler?.fbAuth || {};
  const fbSessionStatus = inspectStorageStateFile(fbAuthCfg.storageStatePath);
  const requiresAuthPages = pages
    .filter((p) => p.category !== 'rejected' && p.requires_auth === true)
    .map((p) => ({
      page_id: p.page_id,
      page_name: p.page_name || p.project_name || p.page_id,
    }));

  const report = {
    audited_at: formatTaipeiISO(),
    storage_mode: config.r2.enabled ? 'r2' : 'local',
    fb_auth: {
      mode: fbAuthCfg.mode || 'gated_only',
      session_exists: fbSessionStatus.exists,
      session_valid: fbSessionStatus.valid,
      session_expired: fbSessionStatus.expired,
      requires_auth_count: requiresAuthPages.length,
      requires_auth_pages: requiresAuthPages,
    },
    pages: {
      total: pages.length,
      taichung_project: pages.filter((p) => p.category === 'taichung_project').length,
      multi_city_developer: pages.filter((p) => p.category === 'multi_city_developer').length,
      manual_watchlist: pages.filter((p) => p.category === 'manual_watchlist').length,
      rejected: pages.filter((p) => p.category === 'rejected').length,
    },
    ads: {
      total: ads.length,
      active: activeAds.length,
      ended: endedAds.length,
      active_variants: activeAds.reduce((s, a) => s + Math.max(1, Number(a.collation_count) || 1), 0),
    },
    queues: {
      pending: pendingItems.length,
      pending_with_cached_media: pendingWithCachedMedia,
      rejected_forever: Object.keys(rejectedState.rejected || {}).length,
    },
    moi_reconciliation: {
      total_moi_projects: moiProjects.length,
      bound: moiBound.length,
      unbound: moiUnbound.length,
      coverage_pct:
        moiProjects.length > 0 ? Math.round((moiBound.length / moiProjects.length) * 100) : 0,
      sample_unbound: moiUnbound.slice(0, 8).map((p) => `${p.project_name} (${p.district})`),
    },
    district_coverage: {
      covered_count: coveredDistricts.length,
      total_districts: TAICHUNG_DISTRICTS.length,
      covered_districts: coveredDistricts,
      zero_districts: zeroDistricts,
    },
    district_audit: {
      purged_outside_taichung: districtAudit.purgedOutsideTaichung ?? districtAudit.purgedAds,
      purged_gatekeeper_ads: districtAudit.purgedGatekeeperAds || 0,
      downgraded_pages: districtAudit.downgradedPages || 0,
      fixed_ads: districtAudit.fixedAds,
      fixed_pages: districtAudit.fixedPages,
      hard_issue_count: districtAudit.hardIssues.length,
      warning_count: districtAudit.warnings.length,
      warnings: districtAudit.warnings,
    },
    integrity: {
      passed: issues.length === 0,
      issue_count: issues.length,
      issues,
    },
  };

  // Update web/data/meta.json with latest audit summary
  const meta = buildSystemMeta({ stateStore, config });
  meta.audit_summary = {
    audited_at: report.audited_at,
    moi_bound: report.moi_reconciliation.bound,
    moi_total: report.moi_reconciliation.total_moi_projects,
    moi_coverage_pct: report.moi_reconciliation.coverage_pct,
    districts_covered: report.district_coverage.covered_count,
    districts_total: report.district_coverage.total_districts,
    district_warnings: report.district_audit.warning_count,
    integrity_passed: report.integrity.passed,
    integrity_issues: report.integrity.issue_count,
  };
  stateStore.saveMeta(meta);

  return report;
}

// Run when invoked directly via CLI
if (import.meta.url === `file://${process.argv[1]}`) {
  const fix = process.argv.includes('--fix');
  const config = getConfig();
  const report = runCoverageAudit(config, { fix });

  console.log('==============================================================');
  console.log(' 台中新建案 Meta 廣告追蹤系統 — 覆蓋率與資料完整性稽核報告');
  console.log('==============================================================');
  console.log(`稽核時間（台灣時間）：${report.audited_at}`);
  console.log(`媒體儲存模式：${report.storage_mode === 'r2' ? 'Cloudflare R2' : '本機 web/media/'}`);
  console.log('\n[Layer 1 粉專清單 data/pages.json]');
  console.log(
    `  taichung_project: ${report.pages.taichung_project} | multi_city_developer: ${report.pages.multi_city_developer} | manual_watchlist: ${report.pages.manual_watchlist} | rejected: ${report.pages.rejected}`,
  );
  console.log('\n[Facebook 受限粉專與登入狀態]');
  const authLabel = report.fb_auth.session_valid
    ? '✓ 已就緒'
    : report.fb_auth.session_expired
      ? '⚠ 已過期（請重新執行 npm run fb-login）'
      : '尚未設定（需執行 npm run fb-login 才會抓受限粉專）';
  console.log(
    `  模式：${report.fb_auth.mode} | 本機憑證：${authLabel} | 受限粉專：${report.fb_auth.requires_auth_count} 個`,
  );
  if (report.fb_auth.requires_auth_pages.length > 0) {
    console.log(
      `  受限粉專清單：${report.fb_auth.requires_auth_pages.map((p) => `${p.page_name} (${p.page_id})`).join('、')}`,
    );
  }
  console.log('\n[Layer 3 審核與發布狀態]');
  console.log(
    `  已發布廣告：${report.ads.total} 組（投放中 ${report.ads.active} 組 / 含多版本 ${report.ads.active_variants} 筆 / 已下架 ${report.ads.ended} 組）`,
  );
  console.log(
    `  待審佇列 (pending.json)：${report.queues.pending} 筆（含暫存媒體 ${report.queues.pending_with_cached_media} 筆）| 終身排除 (rejected-ads.json)：${report.queues.rejected_forever} 筆`,
  );
  console.log('\n[Track A 內政部預售屋備查清冊對帳]');
  console.log(
    `  已綁定：${report.moi_reconciliation.bound} / ${report.moi_reconciliation.total_moi_projects} (${report.moi_reconciliation.coverage_pct}%)`,
  );
  if (report.moi_reconciliation.sample_unbound.length > 0) {
    console.log(`  待追蹤範例：${report.moi_reconciliation.sample_unbound.join('、')}`);
  }
  console.log('\n[台中市 29 行政區覆蓋率]');
  console.log(
    `  已有投放中廣告：${report.district_coverage.covered_count} / ${report.district_coverage.total_districts} 區`,
  );
  console.log('\n[行政區一致性與地理把關檢查]');
  console.log(
    `  已修正廣告：${report.district_audit.fixed_ads} 筆 | 清除外縣市漏網：${report.district_audit.purged_outside_taichung} 筆 | 清除不符資格/仲介/招商漏網：${report.district_audit.purged_gatekeeper_ads} 筆 | 降級粉專：${report.district_audit.downgraded_pages} 個 | 同步粉專：${report.district_audit.fixed_pages} 個`,
  );
  console.log(
    `  硬性異常：${report.district_audit.hard_issue_count} 項 | 風險提醒：${report.district_audit.warning_count} 項`,
  );
  if (report.district_audit.warnings.length > 0) {
    for (const w of report.district_audit.warnings.slice(0, 15)) {
      console.log(`    ⚠ ${w}`);
    }
    if (report.district_audit.warnings.length > 15) {
      console.log(`    ... 另有 ${report.district_audit.warnings.length - 15} 項提醒`);
    }
  }
  console.log('\n[資料完整性把關檢查]');
  if (report.integrity.passed) {
    console.log('  ✓ 100% 通過（全數經 Gemini 審核、無未審廣告、無 {{...}} 佔位符、行政區皆合法且無衝突）');
  } else {
    console.log(`  ✗ 發現 ${report.integrity.issue_count} 項異常：`);
    for (const issue of report.integrity.issues.slice(0, 20)) {
      console.log(`    - ${issue}`);
    }
    process.exitCode = 1;
  }
}

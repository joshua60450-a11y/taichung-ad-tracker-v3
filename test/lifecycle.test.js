import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reconcilePageAdLifecycle } from '../src/pipeline/lifecycle.js';
import { StateStore } from '../src/pipeline/state-store.js';

describe('Lifecycle Reconciliation (Strict reachedEnd === true) & Gemini Gatekeeper', () => {
  const now = new Date('2026-12-09T11:00:00+08:00');
  const existingAds = [
    {
      ad_archive_id: 'ad_1',
      page_id: '1001',
      status: 'active',
      is_active: true,
      start_date: '2026-12-01',
      end_date: null,
      collation_count: 2,
      platforms: ['FACEBOOK'],
    },
    {
      ad_archive_id: 'ad_2',
      page_id: '1001',
      status: 'active',
      is_active: true,
      start_date: '2026-11-20',
      end_date: null,
      collation_count: 1,
      platforms: ['INSTAGRAM'],
    },
    {
      ad_archive_id: 'ad_other_page',
      page_id: '9999',
      status: 'active',
      is_active: true,
      start_date: '2026-11-10',
      end_date: null,
      collation_count: 1,
      platforms: ['FACEBOOK'],
    },
  ];

  it('REFUSES to mark unseen active ads as ended when reachedEnd === false', () => {
    const res = reconcilePageAdLifecycle(
      existingAds,
      {
        pageId: '1001',
        activeAds: [{ ad_archive_id: 'ad_1', collation_count: 3, platforms: ['FACEBOOK', 'THREADS'] }],
        reachedEnd: false,
        error: null,
      },
      now,
    );

    assert.equal(res.skippedEndMarking, true);
    assert.deepEqual(res.markedEndedIds, []);
    const ad2 = res.updatedAds.find((a) => a.ad_archive_id === 'ad_2');
    assert.equal(ad2.status, 'active', 'Unseen ad must stay active when reachedEnd !== true');
    const ad1 = res.updatedAds.find((a) => a.ad_archive_id === 'ad_1');
    assert.equal(ad1.collation_count, 3);
  });

  it('REFUSES to mark unseen active ads as ended when crawl had an error even if reachedEnd were true', () => {
    const res = reconcilePageAdLifecycle(
      existingAds,
      {
        pageId: '1001',
        activeAds: [],
        reachedEnd: true,
        error: 'TimeoutError',
      },
      now,
    );
    assert.equal(res.skippedEndMarking, true);
    assert.deepEqual(res.markedEndedIds, []);
  });

  it('MARKS unseen active ads of the crawled page as ended ONLY when reachedEnd === true and error === null', () => {
    const res = reconcilePageAdLifecycle(
      existingAds,
      {
        pageId: '1001',
        activeAds: [{ ad_archive_id: 'ad_1', collation_count: 2 }],
        reachedEnd: true,
        error: null,
      },
      now,
    );

    assert.equal(res.skippedEndMarking, false);
    assert.deepEqual(res.markedEndedIds, ['ad_2']);
    const ad2 = res.updatedAds.find((a) => a.ad_archive_id === 'ad_2');
    assert.equal(ad2.status, 'ended');
    assert.equal(ad2.end_date, '2026-12-09');
    assert.equal(ad2.running_days, 20);

    // Other pages remain completely untouched
    const other = res.updatedAds.find((a) => a.ad_archive_id === 'ad_other_page');
    assert.equal(other.status, 'active');
  });

  it('StateStore.savePublishedAds strictly blocks unaudited ads from entering web/data/ads.json', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gatekeeper-'));
    const store = new StateStore({
      pagesFile: path.join(tmpDir, 'pages.json'),
      pendingFile: path.join(tmpDir, 'pending.json'),
      rejectedAdsFile: path.join(tmpDir, 'rejected-ads.json'),
      discoveryStateFile: path.join(tmpDir, 'discovery-state.json'),
      webAdsFile: path.join(tmpDir, 'ads.json'),
      webMetaFile: path.join(tmpDir, 'meta.json'),
    });

    assert.throws(
      () =>
        store.savePublishedAds([
          { ad_archive_id: 'bad_1', page_name: '未審核廣告', gemini_audited: false },
        ]),
      /Gatekeeper violation/,
    );

    // Valid Gemini-audited Taichung ad succeeds
    store.savePublishedAds([
      {
        ad_archive_id: 'good_1',
        gemini_audited: true,
        is_taichung_new_project: true,
        project_name: '精銳WORLD',
        district: '西屯區',
      },
    ]);
    assert.equal(store.loadPublishedAds().length, 1);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

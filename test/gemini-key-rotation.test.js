import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseGeminiApiKeys } from '../src/config/env.js';
import { GeminiAuditor } from '../src/ai/gemini-auditor.js';
import { QuotaExhaustedError } from '../src/ai/errors.js';

describe('Gemini Multi-Key Parsing & 429 Rotation', () => {
  it('parses and deduplicates GEMINI_API_KEYS and comma-separated GEMINI_API_KEY', () => {
    assert.deepEqual(
      parseGeminiApiKeys({
        GEMINI_API_KEYS: ' key_a , key_b , key_a ',
        GEMINI_API_KEY: 'key_c, key_b',
      }),
      ['key_a', 'key_b', 'key_c'],
    );
    assert.deepEqual(parseGeminiApiKeys({ GEMINI_API_KEY: 'single_key' }), ['single_key']);
    assert.deepEqual(parseGeminiApiKeys({}), []);
  });

  it('rotates automatically to the next key when current key hits 429 quota exhaustion', async () => {
    const calls = [];
    const client1 = {
      interactions: {
        create: async ({ model }) => {
          calls.push(`k1:${model}`);
          const err = new Error('429 RESOURCE_EXHAUSTED');
          err.status = 429;
          throw err;
        },
      },
    };
    const client2 = {
      interactions: {
        create: async ({ model }) => {
          calls.push(`k2:${model}`);
          return {
            output_text: JSON.stringify({
              is_taichung_new_project: true,
              project_name: '測試建案',
              developer: '測試建設',
              district: '北屯區',
              zone: '十四期重劃區',
              primary_appeal: '格局建材',
              secondary_appeals: [],
              room_types: ['3房'],
              price_highlight: '',
              ai_summary: '測試摘要',
              confidence: 0.95,
              rejection_reason: '',
            }),
          };
        },
      },
    };

    const auditor = new GeminiAuditor({
      clients: [client1, client2],
      primaryModel: 'm-primary',
      fallbackModel: 'm-fallback',
      logger: { log: () => {} },
    });

    const res = await auditor.auditAd({
      ad_archive_id: 'ad_1',
      page_id: 'p_1',
      page_name: '測試粉專',
      body: '北屯十四期全新建案',
    });

    assert.equal(res.is_taichung_new_project, true);
    assert.equal(res.gemini_model, 'm-primary');
    assert.equal(auditor.keyIndex, 1);
    assert.deepEqual(calls, ['k1:m-primary', 'k1:m-fallback', 'k2:m-primary']);
  });

  it('throws QuotaExhaustedError only when all configured keys hit 429', async () => {
    const mk429Client = () => ({
      interactions: {
        create: async () => {
          const err = new Error('429 quota exceeded');
          err.status = 429;
          throw err;
        },
      },
    });

    const auditor = new GeminiAuditor({
      clients: [mk429Client(), mk429Client()],
      primaryModel: 'm-primary',
      fallbackModel: 'm-fallback',
      logger: { log: () => {} },
    });

    await assert.rejects(
      () =>
        auditor.auditAd({
          ad_archive_id: 'ad_2',
          page_id: 'p_2',
          page_name: '測試粉專',
          body: '測試文案',
        }),
      (err) => err instanceof QuotaExhaustedError,
    );
  });
});

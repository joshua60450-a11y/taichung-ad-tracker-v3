import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRunningDays,
  formatTaipeiDate,
  formatTaipeiISO,
  normalizeMetaDate,
} from '../src/utils/time.js';
import {
  extractTaiwanLandlines,
  generateUtf8BomCsv,
  stripMetaPlaceholders,
} from '../src/utils/text.js';

describe('Taiwan Time (Asia/Taipei), Text Sanitization & UTF-8 BOM CSV', () => {
  it('formats UTC timestamp accurately into Asia/Taipei +08:00 ISO string', () => {
    // 2026-12-09T03:00:00Z == 2026-12-09T11:00:00+08:00
    const iso = formatTaipeiISO(new Date('2026-12-09T03:00:00Z'));
    assert.equal(iso, '2026-12-09T11:00:00+08:00');
    assert.equal(formatTaipeiDate(new Date('2026-12-09T16:30:00Z')), '2026-12-10');
  });

  it('normalizes Meta Unix seconds/ms timestamps and computes inclusive running days', () => {
    assert.equal(normalizeMetaDate(1765249200), '2025-12-09');
    assert.equal(
      computeRunningDays('2026-12-01', null, new Date('2026-12-09T11:00:00+08:00')),
      9,
    );
    assert.equal(computeRunningDays('2026-12-01', '2026-12-05'), 5);
  });

  it('distinguishes Taichung 04-2/04-3 landlines from Changhua 04-7/04-8 and Nantou 049', () => {
    const phones = extractTaiwanLandlines(
      '台中接待會館 (04)2380-1234、04-3700-8888；彰化 04-722-1111、員林 04-832-2222、南投 049-231-3333',
    );
    const tc = phones.filter((p) => p.isTaichung);
    const outside = phones.filter((p) => p.isOutsideTaichung);
    assert.equal(tc.length, 2);
    assert.equal(outside.length, 3);
  });

  it('never misclassifies 0800/0809 toll-free, 09xx mobile, or 070/050/020 numbers as Pingtung/outer-county landlines', () => {
    const phones = extractTaiwanLandlines(
      '貴賓專線 0800623888、0800-623-888、0800-399968、0809-001-234、手機 0912-345-678、網路電話 070-1234-5678、050-1234-5678、020-1234-5678',
    );
    assert.equal(phones.length, 0, `Expected 0 geographic landlines, got: ${JSON.stringify(phones)}`);
  });

  it('strips Meta dynamic {{...}} placeholders cleanly including filters, spaces, and localized keys', () => {
    assert.equal(
      stripMetaPlaceholders(
        '台中北屯 {{product.name}} 限量公開 {{product.price | strip_zeros}} {{建案名稱}} {{ad.title}}',
      ),
      '台中北屯 限量公開',
    );
  });

  it('generates RFC 4180 CSV with UTF-8 BOM and proper quote/comma escaping', () => {
    const csv = generateUtf8BomCsv(
      ['建案名稱', '價格亮點', '備註'],
      [['精銳"WORLD"', '首付68萬起, 工程零付款', '第一行\n第二行']],
    );
    assert.equal(csv.charCodeAt(0), 0xfeff, 'CSV must begin with UTF-8 BOM');
    assert.ok(csv.includes('"精銳""WORLD""","首付68萬起, 工程零付款","第一行\n第二行"'));
  });
});

/**
 * Text sanitization and normalization helpers for Meta Ad Library payloads.
 */

/**
 * Strips Meta dynamic catalog/DCO template placeholders such as:
 *   {{product.name}}, {{product.brand}}, {{ad.title}}, {{product.price}}
 * and collapses residual empty lines/whitespace.
 */
export function stripMetaPlaceholders(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\{\{[^{}]*\}\}/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * Normalizes strings for comparison (NFKC, trimmed, single spaces, lowercased).
 */
export function normalizeForMatch(text) {
  if (typeof text !== 'string') return '';
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

/**
 * Deduplicates and joins non-empty sanitized text fragments.
 */
export function mergeUniqueTexts(fragments, separator = '\n') {
  const seen = new Set();
  const result = [];
  for (const raw of fragments) {
    const cleaned = stripMetaPlaceholders(typeof raw === 'string' ? raw : '');
    if (!cleaned) continue;
    const key = normalizeForMatch(cleaned);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result.join(separator);
}

/**
 * Extracts normalized Taiwan landline area codes / phone numbers from text.
 * Returns array of objects like { raw, areaCode, isTaichung, isOutsideTaichung }.
 * Note: In Taiwan, 04-2xxx and 04-3xxx are Taichung; 04-7xxx and 04-8xxx are Changhua!
 */
export function extractTaiwanLandlines(text) {
  if (typeof text !== 'string' || !text) return [];
  const normalized = text.normalize('NFKC');
  const matches = [];
  // Matches formats like (04)2380-1234, 04-23801234, 04 2380 1234, 04-722-1234, 049-231-1234, 03-555-1234, 037-123456
  const regex = /(?<!\d)\(?(0(?:2|37|3|49|4|5|6|7|89|82|836|8))\)?[-\s.]?(\d{3,4})[-\s.]?(\d{3,4})(?!\d)/g;
  let m;
  while ((m = regex.exec(normalized)) !== null) {
    const raw = m[0];
    const digitsOnly = raw.replace(/\D/g, '');
    // Skip non-geographic numbers: toll-free (0800/0809), mobile (09xx), VoIP (070), value-added (020/050), international (00x)
    if (/^(?:080[09]|09\d|070|050|020|00\d)/.test(digitsOnly)) continue;

    const areaCode = m[1];
    const prefix = m[2];
    // Taiwan NCC geographic landline subscriber numbers never start with 0 or 1
    if (/^[01]/.test(prefix)) continue;

    const fullDigits = `${prefix}${m[3]}`;
    // Skip obvious non-phone dates/numbers if total subscriber digits < 6 or > 8
    if (fullDigits.length < 6 || fullDigits.length > 8) continue;

    let isTaichung = false;
    let isOutsideTaichung = false;

    if (areaCode === '04') {
      if (prefix.startsWith('2') || prefix.startsWith('3')) {
        isTaichung = true;
      } else if (prefix.startsWith('7') || prefix.startsWith('8')) {
        // 04-7xxx / 04-8xxx = Changhua County (彰化縣)
        isOutsideTaichung = true;
      }
    } else if (['02', '03', '037', '049', '05', '06', '07', '08', '089', '082', '0836'].includes(areaCode)) {
      isOutsideTaichung = true;
    }

    matches.push({
      raw,
      areaCode,
      prefix,
      isTaichung,
      isOutsideTaichung,
    });
  }
  return matches;
}

/**
 * Generates RFC 4180 CSV content with UTF-8 BOM (\uFEFF) so Excel opens Traditional Chinese cleanly.
 */
export function generateUtf8BomCsv(headers, rows) {
  const escapeCell = (val) => {
    const str = val === null || val === undefined ? '' : String(val);
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };
  const lines = [
    headers.map(escapeCell).join(','),
    ...rows.map((row) => row.map(escapeCell).join(',')),
  ];
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

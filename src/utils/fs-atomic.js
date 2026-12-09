import fs from 'node:fs';
import path from 'node:path';

/**
 * Ensures parent directories exist.
 */
export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * Reads JSON safely, returning fallbackValue if file does not exist.
 */
export function readJsonSafe(filePath, fallbackValue) {
  if (!fs.existsSync(filePath)) {
    return structuredClone(fallbackValue);
  }
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return structuredClone(fallbackValue);
  return JSON.parse(raw);
}

/**
 * Writes JSON atomically (write temp file in same directory + rename) to prevent corruption on crash.
 */
export function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

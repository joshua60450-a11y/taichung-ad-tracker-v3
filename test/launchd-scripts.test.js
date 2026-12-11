import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../src/config/env.js';

describe('macOS launchd Schedule Scripts & Background Environment Hardening', () => {
  const scripts = [
    'scripts/install-launchd.sh',
    'scripts/run-scheduled.sh',
    'scripts/status-launchd.sh',
    'scripts/uninstall-launchd.sh',
  ];

  for (const relPath of scripts) {
    it(`passes bash -n syntax validation: ${relPath}`, () => {
      const absPath = path.join(ROOT_DIR, relPath);
      assert.ok(fs.existsSync(absPath), `Missing script: ${relPath}`);
      execFileSync('bash', ['-n', absPath]);
    });
  }

  it('sets AUTO_GIT_PUSH=true and GIT_BRANCH=main in .env.example', () => {
    const envExample = fs.readFileSync(path.join(ROOT_DIR, '.env.example'), 'utf8');
    assert.match(envExample, /^AUTO_GIT_PUSH=true$/m);
    assert.match(envExample, /^GIT_BRANCH=main$/m);
  });

  it('includes HOME, GIT_TERMINAL_PROMPT=0, Asia/Taipei, and 11:00/17:30 intervals in plist template', () => {
    const plist = fs.readFileSync(
      path.join(ROOT_DIR, 'launchd/com.taichung.adtracker.plist.template'),
      'utf8',
    );
    assert.ok(plist.includes('<key>HOME</key>'));
    assert.ok(plist.includes('<key>GIT_TERMINAL_PROMPT</key>'));
    assert.ok(plist.includes('<string>Asia/Taipei</string>'));
    assert.ok(plist.includes('<integer>11</integer>'));
    assert.ok(plist.includes('<integer>17</integer>'));
    assert.ok(plist.includes('<integer>30</integer>'));
  });

  it('executes scripts/status-launchd.sh cleanly', () => {
    const output = execFileSync('bash', [path.join(ROOT_DIR, 'scripts/status-launchd.sh')], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
    });
    assert.ok(output.includes('[1] .env 自動推送設定'));
    assert.ok(output.includes('[3] 目前是否有爬蟲正在背景執行'));
    assert.ok(output.includes('[4] 本機 web/data/meta.json 最新更新紀錄'));
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const configUrl = new URL('../src/config.ts', import.meta.url).href;
const tsx = import.meta.resolve('tsx');
function check(overrides: Record<string, string>) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-settlement-config-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOMEDRIVE|HOMEPATH)$/i.test(k))) as Record<string, string>;
  const result = spawnSync(process.execPath, ['--import', tsx, '--input-type=module', '-e', `await import(${JSON.stringify(configUrl)});`], {
    cwd: temp, env: { ...env, REAL_ACCOUNT_MODE: 'off', HOLD_TO_SETTLEMENT: 'true', SETTLEMENT_RESEARCH_MODEL: 'test.json', ...overrides }, encoding: 'utf8', timeout: 15000,
  });
  // Temporary folder is empty: no recursive deletion or touching repository data/.env.
  fs.rmdirSync(temp);
  return result;
}
test('settlement experiment configuration is accepted in isolated ETH5 paper mode', () => assert.equal(check({}).status, 0));
test('settlement entry model cannot be enabled on a real account', () => {
  for (const mode of ['live', 'readonly', 'shadow']) {
    const result = check({ REAL_ACCOUNT_MODE: mode });
    assert.notEqual(result.status, 0); assert.match(result.stderr, /Settlement research requires paper-only/);
  }
});
test('settlement experiment rejects incompatible settlement rule, exit mode, or extra entry filter', () => {
  for (const overrides of [{ ASSET: 'BTC' }, { WINDOW_SECONDS: '900' }, { HOLD_TO_SETTLEMENT: 'false' }, { RESEARCH_MIN_EFFECTIVE_ENTRY_PRICE: '.93' }]) {
    const result = check(overrides);
    assert.notEqual(result.status, 0); assert.match(result.stderr, /Settlement research requires paper-only/);
  }
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-test-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(POLYMARKET_|TELEGRAM_|OPENAI_|ALERT_|PRIVATE_KEY|MM_|REAL_ACCOUNT_MODE)/i.test(k)));
const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--test', path.join(root, 'tests/mm.test.ts')], {
  cwd: dir, env: { ...env, REAL_ACCOUNT_MODE: 'off', MM_HEDGE_ENABLED: 'true' }, stdio: 'inherit',
});
// Keep failed-run fixtures available for diagnosis. Passing fixtures are only in this generated temp folder.
if (!path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error('Unexpected test fixture path');
if (result.status === 0) fs.rmSync(dir, { recursive: true, force: true });
process.exit(result.status ?? 1);

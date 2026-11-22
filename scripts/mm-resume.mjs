// Resume only the guarded v3 paper evaluation, preserving its history and limits.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const names = ['mm3'];
for (const name of names) {
  const env = fs.readFileSync(path.join(root, 'deploy/lab', `lab-env-${name}`), 'utf8');
  const port = Number(env.match(/^MM_PORT=(\d+)/m)?.[1]);
  if (!port) throw new Error(`Missing MM_PORT for ${name}`);
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(new Error(`Port ${port} is occupied; check the existing lab before restarting.`)));
    server.listen(port, '127.0.0.1', () => server.close(resolve));
  });
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backup = path.join(root, 'lab/archive', `before-restart-${stamp}`);
fs.mkdirSync(backup, { recursive: true });
for (const name of names) {
  const dest = path.join(backup, name);
  fs.mkdirSync(dest);
  const data = path.join(root, 'lab/run', name, 'data');
  if (fs.existsSync(data)) fs.cpSync(data, path.join(dest, 'data'), { recursive: true });
  fs.copyFileSync(path.join(root, 'deploy/lab', `lab-env-${name}`), path.join(dest, 'settings.env'));
}
fs.writeFileSync(path.join(backup, 'audit.ndjson'), execFileSync(process.execPath, ['scripts/mm-audit.mjs'], { cwd: root }));
const out = fs.openSync(path.join(root, 'lab/mm-supervisor.out.log'), 'a');
const err = fs.openSync(path.join(root, 'lab/mm-supervisor.err.log'), 'a');
const child = spawn(process.execPath, ['scripts/lab.mjs', ...names], {
  cwd: root, detached: true, windowsHide: true, stdio: ['ignore', out, err],
});
child.on('error', error => { console.error(error); process.exitCode = 1; });
fs.writeFileSync(path.join(root, 'lab/mm-supervisor.pid'), String(child.pid));
fs.closeSync(out); fs.closeSync(err);
child.unref();
console.log(`Paper MM supervisor started: PID ${child.pid}`);
console.log(`History backed up to ${backup}`);
console.log('Guarded paper evaluation: http://127.0.0.1:8497');

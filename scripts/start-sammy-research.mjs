// Starts two isolated paper engines; the lab launcher strips wallet/API/Telegram secrets.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const settlement = process.argv.includes('--settlement');
const runName = settlement ? 'sammy-settlement' : 'sammy-research';
const profiles = settlement ? [
  { name: 'sammySettlementControl', port: 8503, floor: 'off', model: 'off' },
  { name: 'sammySettlement', port: 8504, floor: 'off', model: 'sammy-settlement-v1, edge >=1c (paper only)' },
] : [
  { name: 'sammyControl', port: 8501, floor: 'off', model: 'off' },
  { name: 'sammySelective', port: 8502, floor: '93.0c (paper only)', model: 'off' },
];
fs.mkdirSync(path.join(root, 'lab'), { recursive: true });
const pidFile = path.join(root, `lab/${runName}.pid`);
if (fs.existsSync(pidFile)) {
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  if (Number.isInteger(pid) && pid > 0) {
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    if (alive) throw new Error(`Supervisor PID ${pid} is still running. Check lab/${runName}.err.log; no duplicate started.`);
  }
}
for(const { port } of profiles)await new Promise((resolve,reject)=>{
  const s=net.createServer().once('error',()=>reject(new Error(`Port ${port} already occupied; no duplicate research process started`)));
  s.listen(port,'127.0.0.1',()=>s.close(resolve));
});
const backup = path.join(root, 'lab/archive', `before-${runName}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
fs.mkdirSync(backup, { recursive: true });
for (const { name } of profiles) {
  const source = path.join(root, 'lab/run', name, 'data');
  if (fs.existsSync(source)) fs.cpSync(source, path.join(backup, name, 'data'), { recursive: true });
}
const out=fs.openSync(path.join(root,`lab/${runName}.out.log`),'a');
const err=fs.openSync(path.join(root,`lab/${runName}.err.log`),'a');
const child=spawn(process.execPath,['scripts/lab.mjs',...profiles.map(p => p.name)],{
  cwd:root,detached:true,windowsHide:true,stdio:['ignore',out,err],
});
await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
fs.writeFileSync(pidFile,String(child.pid));
fs.closeSync(out);fs.closeSync(err);child.unref();
console.log(`Paper comparison supervisor PID ${child.pid}`);
console.log(`History backed up to ${backup}`);
// Verify HTTP and paper configuration instead of equating a successful spawn with readiness.
const pending = new Map(profiles.map(profile => [profile.port, profile]));
const deadline = Date.now() + 45_000;
while (pending.size && Date.now() < deadline) {
  await Promise.all([...pending.values()].map(async profile => {
    try {
      const base = `http://127.0.0.1:${profile.port}`;
      const [health, snapshot, page] = await Promise.all([
        fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) }).then(r => r.json()),
        fetch(`${base}/api/snapshot`, { signal: AbortSignal.timeout(1500) }).then(r => r.json()),
        fetch(base, { signal: AbortSignal.timeout(1500) }),
      ]);
      if (!page.ok || !health.ok || health.realAccountMode !== 'off' || health.liveOrdersEnabled || health.liveArmed
          || !health.timeSync?.healthy || !snapshot.running || snapshot.paused || snapshot.paperPaused
          || snapshot.strategy?.paperStakeUsd !== 5 || snapshot.strategy?.researchEffectiveFloor !== profile.floor
          || snapshot.strategy?.settlementModel !== profile.model) return;
      pending.delete(profile.port);
      console.log(`${profile.name}: dashboard verified, clock synced, paper $5, entry floor ${profile.floor}, settlement ${profile.model}: ${base}/`);
    } catch { /* Retry through startup and clock synchronization. */ }
  }));
  if (pending.size) await delay(1000);
}
if (pending.size) {
  console.error(`Startup not verified for ports ${[...pending.keys()].join(', ')}. Supervisor remains active and retries failures. Inspect lab/${runName}.err.log and lab/run/<name>/lab.log.`);
  process.exitCode = 1;
}

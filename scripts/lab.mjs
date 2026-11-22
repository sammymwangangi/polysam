// SAMMY lab on this PC: PAPER-ONLY engines. Each runs in its own folder, lab/run/<name>, with its own settings
// (copied from deploy/lab/lab-env-<name> on every start) and its own data/. The project's .env (wallet keys) is
// never loaded, and wallet/Telegram/OpenAI variables are stripped from the lab processes' environment.
//   Guarded MM v3: npm run lab               (historical MM variants cannot append to v3)
//   Stop:        Ctrl+C in that window
//   Reports:     npm run lab:report -- mm3 --all-hours; npm run mm:evaluate
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsx = import.meta.resolve("tsx");
const LABS = {
  sammySettlementControl: { entry: "src/server.ts", report: "src/report.ts", what: "SAMMY settlement control, paper $5" },
  sammySettlement: { entry: "src/server.ts", report: "src/report.ts", what: "SAMMY settlement entry v1, paper $5" },
  sammyControl: { entry: "src/server.ts", report: "src/report.ts", what: "SAMMY ETH5 control, paper $5" },
  sammySelective: { entry: "src/server.ts", report: "src/report.ts", what: "SAMMY ETH5 93c floor, paper $5" },
  mm3: { entry: "src/mm/mmServer.ts", report: "src/mm/mmReport.ts", what: "MM v3, guarded paper evaluation" },
  btc5: { entry: "src/server.ts", report: "src/report.ts", what: "SAMMY on BTC 5m" },
  eth15: { entry: "src/server.ts", report: "src/report.ts", what: "SAMMY on ETH 15m" },
  mm: { entry: "src/mm/mmServer.ts", report: "src/mm/mmReport.ts", what: "market making, baseline" },
  mm2: { entry: "src/mm/mmServer.ts", report: "src/mm/mmReport.ts", what: "market making, v2 (4 changes)" },
  fv3: { entry: "src/mm/mmServer.ts", report: "src/mm/mmReport.ts", what: "market making, fair value 3c" },
  fv6: { entry: "src/mm/mmServer.ts", report: "src/mm/mmReport.ts", what: "market making, fair value 6c" },
};
const SECRET = /^(POLYMARKET_|TELEGRAM_|OPENAI_|ALERT_|PRIVATE_KEY)/i;
const labEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET.test(k)));
const stamp = () => new Date().toLocaleTimeString();

function prepare(name) {
  const dir = path.join(root, "lab", "run", name);
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  const env = fs.readFileSync(path.join(root, "deploy", "lab", `lab-env-${name}`), "utf8").replace(/\r/g, "");
  if (!/^REAL_ACCOUNT_MODE=off$/m.test(env)) throw new Error(`deploy/lab/lab-env-${name} must contain REAL_ACCOUNT_MODE=off`);
  if (/^(POLYMARKET_PRIVATE_KEY|POLYMARKET_BUILDER_\w+|TELEGRAM_BOT_TOKEN|OPENAI_API_KEY)=\S/m.test(env)) throw new Error(`deploy/lab/lab-env-${name} must not contain keys or tokens`);
  fs.writeFileSync(path.join(dir, ".env"), env);
  if (name === "sammySettlement") {
    const artifact = fs.readFileSync(path.join(root, "data/settlement-entry-audit/calibration.json"));
    const target = path.join(dir, "data/settlement-calibration.json");
    if (fs.existsSync(target) && !artifact.equals(fs.readFileSync(target))) throw new Error("Settlement calibration changed: use a new experiment folder rather than rewriting an existing run");
    if (!fs.existsSync(target)) fs.writeFileSync(target, artifact);
  }
  return { dir, port: Number((env.match(/^(?:DASHBOARD_PORT|MM_PORT)=(\d+)/m) ?? [])[1]) };
}

const portFree = (port) => new Promise((ok) => {
  const s = net.createServer().once("error", () => ok(false)).once("listening", () => s.close(() => ok(true)));
  s.listen(port, "127.0.0.1");
});

const run = (args, opts) => spawn(process.execPath, ["--import", tsx, path.join(root, opts.entry), ...args], {
  cwd: opts.dir, env: labEnv(), stdio: opts.stdio,
  // Background engines must not share Windows console interrupts with the launcher.
  detached: process.platform === "win32" && opts.background === true, windowsHide: true,
});

// ---- reports ----
if (process.argv[2] === "report") {
  const name = process.argv[3];
  if (!LABS[name]) { console.log(`usage: npm run lab:report -- ${Object.keys(LABS).join(" | ")} [--all-hours]`); process.exit(1); }
  const { dir } = prepare(name);
  const child = run(process.argv.slice(4), { dir, entry: LABS[name].report, stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 0));
} else {
  // ---- start ----
  // Old MM variants failed their evaluation; do not silently relaunch them.
  const names = process.argv.slice(2).length ? process.argv.slice(2) : ["mm3"];
  for (const n of names) if (!LABS[n]) { console.error(`Unknown lab "${n}". Labs: ${Object.keys(LABS).join(", ")}`); process.exit(1); }
  const procs = new Map();
  let stopping = false;

  const important = /error|fail|paper_|entry|settled|won|lost|operator console|status page|\[mm\] (?!status)/i;
  const noise = /watchdog|websocket (error|closed|connected)|reconnecting|order-book stream .* behind/i;

  function start(name, cfg, attempt = 0) {
    const log = fs.createWriteStream(path.join(cfg.dir, "lab.log"), { flags: "a" });
    log.write(`\n===== ${new Date().toISOString()} start ${name} =====\n`);
    const child = run([], { dir: cfg.dir, entry: LABS[name].entry, stdio: ["ignore", "pipe", "pipe"], background: true });
    const startedAt = Date.now();
    procs.set(name, child);
    for (const stream of [child.stdout, child.stderr]) {
      let buf = "";
      stream.on("data", (d) => {
        log.write(d);
        buf += d.toString();
        const lines = buf.split("\n"); buf = lines.pop() ?? "";
        for (const l of lines) if (important.test(l) && !noise.test(l)) console.log(`${stamp()} [${name}] ${l.trim()}`);
      });
    }
    child.on("error", (error) => log.write(`Spawn error: ${error.message}\n`));
    child.on("close", (code, signal) => {
      log.end(`===== exit ${code} signal ${signal ?? "none"} =====\n`);
      procs.delete(name);
      if (stopping) return;
      const quick = Date.now() - startedAt < 60_000;
      const research = name.startsWith("sammy");
      if (!research && quick && attempt >= 4) { console.error(`${stamp()} [${name}] keeps stopping; giving up. See lab/run/${name}/lab.log`); return; }
      const delay = research ? Math.min(60_000, 10_000 * (quick ? attempt + 1 : 1)) : 10_000;
      console.error(`${stamp()} [${name}] stopped (code ${code}, signal ${signal ?? "none"}); restarting in ${delay / 1000}s. See lab/run/${name}/lab.log`);
      setTimeout(() => { if (!stopping) start(name, cfg, quick ? attempt + 1 : 0); }, delay);
    });
  }

  const cfgs = {};
  for (const n of names) {
    cfgs[n] = prepare(n);
    if (!(await portFree(cfgs[n].port))) {
      console.error(`Port ${cfgs[n].port} (${n}) is already in use on this PC. If the old lab tunnel to the server (PuTTY window) is open, close it and run again.`);
      process.exit(1);
    }
  }
  console.log("SAMMY lab on this PC - PAPER ONLY, no wallet keys. Ctrl+C stops everything.\n");
  for (const n of names) { console.log(`  ${LABS[n].what.padEnd(30)} http://127.0.0.1:${cfgs[n].port}   (log: lab/run/${n}/lab.log)`); start(n, cfgs[n]); }
  console.log("");

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    console.log(`\n${stamp()} stopping the lab...`);
    setTimeout(() => { for (const c of procs.values()) c.kill(); process.exit(0); }, 5_000).unref();
    const check = setInterval(() => { if (!procs.size) { clearInterval(check); process.exit(0); } }, 200);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

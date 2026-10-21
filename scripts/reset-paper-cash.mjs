// Sets paper cash to a new starting balance while keeping the full trade history (reports read it).
// Usage, with the bot STOPPED:  npm run paper:reset-cash -- 10000
import fs from "node:fs";

const amount = Number(process.argv[2]);
if (!Number.isFinite(amount) || amount <= 0) {
  console.error("Usage: npm run paper:reset-cash -- <amount>   e.g. npm run paper:reset-cash -- 10000");
  process.exit(1);
}

// A running bot keeps its own copy in memory and would overwrite the file on its next save.
const env = fs.existsSync(".env") ? fs.readFileSync(".env", "utf8") : "";
const port = env.match(/^DASHBOARD_PORT=(\d+)/m)?.[1] ?? "8484";
const running = await fetch(`http://127.0.0.1:${port}/api/snapshot`, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
if (running) {
  console.error(`The bot is still running on port ${port}. Stop it (Ctrl+C), then run this again.`);
  process.exit(1);
}

const file = "data/runtime-state.json";
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const backup = `data/runtime-state.before-reset-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
fs.copyFileSync(file, backup);
const openStake = (state.positions ?? []).filter((p) => p.status === "OPEN" || p.status === "PENDING_RESOLUTION").reduce((t, p) => t + (p.stakeUsd ?? 0), 0);
const before = state.cashUsd;
state.cashUsd = amount - openStake;
state.peakEquityUsd = amount;
state.maxDrawdownUsd = 0;
const tmp = file + ".tmp";
fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
fs.renameSync(tmp, file);
console.log(`Paper cash $${Number(before).toFixed(2)} -> $${state.cashUsd.toFixed(2)}${openStake ? ` (+$${openStake.toFixed(2)} in open positions)` : ""}; ${state.positions.length} trades kept.`);
console.log(`Backup: ${backup}`);

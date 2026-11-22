import { config } from "./config.js";
import { readJournalRows } from "./journal.js";
import { liveWindowStatus } from "./liveWindows.js";
import type { AskDepth } from "./types.js";

/**
 * Capacity research for a copy-trading product: at each paper entry, how much money was for sale close to the
 * price SAMMY paid, and so how many copy-traders at a given stake could have filled alongside it.
 * Reads `paper_entry` journal rows that carry `execution.depth` (logged since the depth logging went in).
 *
 *   npm run report:capacity                 # $30 copy stake, all logged entries
 *   npm run report:capacity -- --stake=100 --since=2026-11-06
 */
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const stake = Number(arg("stake") ?? 30);
const since = arg("since") ?? "";
if (!(stake > 0)) throw new Error("--stake must be a positive number of dollars");

type Entry = { ts: string; depth: AskDepth; botUsd: number; inWindow: boolean };

const rows = await readJournalRows(new Set(["paper_entry"]));
const entries: Entry[] = [];
for (const r of rows) {
  const depth = r.payload?.execution?.depth as AskDepth | undefined;
  if (!depth || (since && r.ts < since)) continue;
  const ms = Date.parse(r.ts);
  entries.push({ ts: r.ts, depth, botUsd: Number(r.payload?.execution?.principalUsd) || 0, inWindow: liveWindowStatus(ms, config.liveWindowsEat, config.liveSkipDaysEat).open });
}

function pct(sorted: number[], p: number): number {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))] : 0;
}

/** Followers who could each fill `stake` within the price limit, after SAMMY's own live order (LIVE stake) is taken. */
function followers(usd: number): number {
  return Math.max(0, Math.floor((usd - config.liveStakeUsd) / stake));
}

function block(title: string, list: Entry[]): void {
  console.log(`\n${title}: ${list.length} entries`);
  if (!list.length) { console.log("  none yet: leave the bot running so paper entries log their order-book depth."); return; }
  const cols: [string, (d: AskDepth) => number][] = [
    ["at top ask", (d) => d.usdAtTop],
    ["<= top +1c", (d) => d.usdPlus1c],
    ["<= top +2c", (d) => d.usdPlus2c],
    ["<= top +3c", (d) => d.usdPlus3c],
    [`<= cap`, (d) => d.usdToCap],
  ];
  console.log("  " + "".padEnd(22) + cols.map(([c]) => c.padStart(12)).join(""));
  for (const [label, p] of [["worst 10%", 0.1], ["worst 25%", 0.25], ["median", 0.5]] as const) {
    const usd = cols.map(([, f]) => pct(list.map((e) => f(e.depth)).sort((a, b) => a - b), p));
    console.log("  " + `$ for sale, ${label}`.padEnd(22) + usd.map((u) => `$${u.toFixed(0)}`.padStart(12)).join(""));
    console.log("  " + `  followers @ $${stake}`.padEnd(22) + usd.map((u) => String(followers(u)).padStart(12)).join(""));
  }
}

const first = entries[0]?.ts.slice(0, 16), last = entries.at(-1)?.ts.slice(0, 16);
console.log(`CAPACITY: copy stake $${stake}, SAMMY live stake $${config.liveStakeUsd} taken first${since ? `, since ${since}` : ""}`);
console.log(entries.length ? `Logged entries ${first} -> ${last} UTC` : "No depth-tagged paper entries found in data/shadow-*.ndjson yet.");
block("All paper entries", entries);
block("Inside the live windows", entries.filter((e) => e.inWindow));
console.log("\nRead it as: on a typical / bad entry, how many people at this stake could buy within 1-3c of SAMMY's price.");
console.log("Followers fill after SAMMY and pay up the book, so their results will trail the bot's by roughly that slippage.");

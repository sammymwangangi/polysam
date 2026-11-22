import fs from "node:fs";
import { MmEngine, eatDate } from "./mmEngine.js";
import { mm } from "./mmConfig.js";
import type { MarketResult } from "./marketMaker.js";

// npm run mm:report [-- --all-hours]   (default: markets starting 09:00-23:00 EAT, like the other reports)
const allHours = process.argv.includes("--all-hours");
const file = "data/mm-markets.ndjson";
if (!fs.existsSync(file)) { console.log("No market-making results yet (data/mm-markets.ndjson)."); process.exit(0); }
const eatHour = (s: number) => new Date(s * 1000 + 3 * 3600e3).getUTCHours();
const rows: MarketResult[] = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  .filter((r: MarketResult) => allHours || (eatHour(r.startSec) >= 9 && eatHour(r.startSec) < 23));

const line = (label: string, rs: MarketResult[]) => {
  const t = MmEngine.totals(rs);
  const f = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(2);
  return `${label.padEnd(14)} ${String(t.markets).padStart(4)} mkts ${String(t.marketsFilled).padStart(4)} filled ${String(t.fills).padStart(5)} fills (${t.throughFills} through${t.hedges ? `, ${t.hedges} hedges, fees -${t.hedgeFeeUsd.toFixed(2)}` : ""}) | pairs ${f(t.pairedProfitUsd).padStart(8)} leftover ${f(t.unpairedPnlUsd).padStart(8)} rebate ${f(t.rebateUsd).padStart(7)} = TOTAL ${f(t.totalUsd).padStart(8)} (at market value ${f(t.totalAtMarkUsd)}) | markout 5s ${t.avgMarkout5c?.toFixed(2) ?? "--"}c 30s ${t.avgMarkout30c?.toFixed(2) ?? "--"}c | worst ${f(t.worstMarketUsd)}`;
};

console.log(`MARKET-MAKING LAB "${mm.label}" (paper), ${allHours ? "all hours" : "09:00-23:00 EAT"}, ${rows.length} markets\n`);
console.log(line("ALL", rows));
for (const coin of [...new Set(rows.map((r) => r.coin))]) console.log(line(coin.toUpperCase(), rows.filter((r) => r.coin === coin)));
console.log("\nBy day:");
for (const d of [...new Set(rows.map((r) => eatDate(r.startSec * 1000)))].sort()) console.log(line(d, rows.filter((r) => eatDate(r.startSec * 1000) === d)));
console.log("\nBy hour (EAT):");
for (let h = 0; h < 24; h++) { const rs = rows.filter((r) => eatHour(r.startSec) === h); if (rs.length) console.log(line(`${String(h).padStart(2, "0")}:00`, rs)); }
const filled = rows.filter((r) => r.fills.length);
const legs = filled.filter((r) => r.unpairedShares > 0);
console.log(`\nMarkets ending with an unpaired leftover: ${legs.length} of ${filled.length} filled; leftover won ${legs.filter((r) => r.unpairedPnlUsd > 0).length}, lost ${legs.filter((r) => r.unpairedPnlUsd < 0).length}`);

import fs from "node:fs";
import path from "node:path";
import { Journal } from "./journal.js";
import { officialOutcome } from "./resolution.js";
import { PaperPortfolio } from "./paperPortfolio.js";
import { LivePilotLedger } from "./livePilot.js";
import type { SideName } from "./types.js";

type Row = { ts: string; kind: string; payload: any };
function rows(): Row[] {
  if (!fs.existsSync("data")) return [];
  return fs.readdirSync("data").filter((x: string) => /^shadow-.*\.ndjson$/.test(x)).sort().flatMap((f: string) =>
    fs.readFileSync(path.join("data", f), "utf8").split(/\r?\n/).filter(Boolean).flatMap((line: string) => {
      try { return [JSON.parse(line) as Row]; } catch { return []; }
    }));
}

async function main() {
  const all = rows();
  const known = new Map<string, SideName>();
  for (const r of all.filter((r) => r.kind === "official_resolution")) {
    const out = r.payload?.officialOutcome;
    if (out === "Up" || out === "Down") known.set(String(r.payload.market), out);
  }

  const journal = new Journal();
  const portfolio = new PaperPortfolio();
  const live = new LivePilotLedger();
  let resolved = 0, pending = 0, errors = 0, evaluatedExits = 0;

  const markets = new Map<string, { market: string; conditionId?: string }>();
  for (const p of portfolio.positions) markets.set(p.market, { market: p.market, conditionId: p.conditionId });
  for (const p of live.unresolvedPositions()) markets.set(p.market, { market: p.market, conditionId: p.conditionId });

  for (const item of markets.values()) {
    try {
      let outcome = known.get(item.market);
      let evidence: any = undefined;
      if (!outcome) {
        const r = await officialOutcome(item.market, item.conditionId);
        if (!r.outcome) { pending++; console.log(`[pending] ${item.market} | closed=${r.closed}`); continue; }
        outcome = r.outcome; evidence = r.evidence;
        journal.write("official_resolution", { version: 9, market: item.market, conditionId: item.conditionId, officialOutcome: outcome, source: "Gamma closed market outcomePrices", evidence });
      }
      const affected = portfolio.applyOfficialOutcome(item.market, outcome);
      const liveAffected = live.applyOfficialOutcome(item.market, outcome);
      evaluatedExits += affected.filter((p) => p.exitEvaluation === "SAVED_LOSS" || p.exitEvaluation === "PREMATURE_EXIT").length;
      if (affected.length || liveAffected.length || !known.has(item.market)) {
        resolved++;
        console.log(`[resolved] ${item.market} -> ${outcome}${liveAffected.length ? ` | live=${liveAffected.length}` : ""}`);
      }
    } catch (err) {
      errors++; console.warn(`[error] ${item.market}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`\nReconciliation complete: ${resolved} resolved/updated, ${pending} pending, ${errors} errors.`);
  console.log(`Early-exit verdicts available: ${evaluatedExits}`);
  console.log("Note: npm run reconcile updates the live pilot ledger, but does not auto-redeem live winnings. The running v0.9 engine handles optional LIVE_AUTO_REDEEM.");
}

main().catch((e) => { console.error(e); process.exit(1); });

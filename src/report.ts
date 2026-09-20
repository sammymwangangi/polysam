import fs from "node:fs";
import path from "node:path";
import { PaperPortfolio } from "./paperPortfolio.js";
import { LivePilotLedger } from "./livePilot.js";

type Row={ts:string;kind:string;payload:any};
function rows():Row[]{if(!fs.existsSync("data"))return[];return fs.readdirSync("data").filter((x:string)=>/^shadow-.*\.ndjson$/.test(x)).sort().flatMap((f:string)=>fs.readFileSync(path.join("data",f),"utf8").split(/\r?\n/).filter(Boolean).flatMap((line:string)=>{try{return[JSON.parse(line)as Row]}catch{return[]}}))}
function money(v:number){return `${v>=0?"$":"-$"}${Math.abs(v).toFixed(2)}`}
function bucket(p:number){return p<.90?"85-89c":p<.93?"90-92c":"93-95c"}

function main(){
  const all=rows();
  const portfolio=new PaperPortfolio();
  const live=new LivePilotLedger();
  const positions=portfolio.positions;
  const done=positions.filter(p=>p.status==="CLOSED"&&Number.isFinite(p.realizedPnlUsd));
  const wins=done.filter(p=>(p.realizedPnlUsd??0)>0); const losses=done.filter(p=>(p.realizedPnlUsd??0)<0); const pnl=done.reduce((s,p)=>s+(p.realizedPnlUsd??0),0);
  const pending=positions.filter(p=>p.status==="PENDING_RESOLUTION"); const open=positions.filter(p=>p.status==="OPEN");
  const saved=done.filter(p=>p.exitEvaluation==="SAVED_LOSS"); const premature=done.filter(p=>p.exitEvaluation==="PREMATURE_EXIT");
  const savedUsd=saved.reduce((s,p)=>s+Math.max(0,p.exitVsHoldUsd??0),0); const givenUpUsd=premature.reduce((s,p)=>s+Math.max(0,-(p.exitVsHoldUsd??0)),0);
  const shadowIntents=all.filter(r=>r.kind==="live_shadow_intent"&&Number(r.payload?.version)>=8);
  const decisions=all.filter(r=>r.kind==="sammy_tick"&&Number(r.payload?.version)>=7); const gates=new Map<string,number>();for(const r of decisions){const g=String(r.payload?.decision?.gate??"");if(g)gates.set(g,(gates.get(g)||0)+1)}
  const ls=live.state;

  console.log("\nPolymarket SAMMY Trader Report — v0.9.0");console.log("======================================");
  console.log(`Paper positions recorded:       ${positions.length}`); console.log(`Open paper positions:           ${open.length}`); console.log(`Pending paper settlement:       ${pending.length}`);
  console.log(`Completed paper trades:         ${done.length}`); console.log(`Paper wins / losses:            ${wins.length} / ${losses.length}`); console.log(`Paper win rate:                 ${done.length?(wins.length/done.length*100).toFixed(1)+"%":"n/a"}`);
  console.log(`Realized paper P/L:             ${money(pnl)}`); console.log(`Current paper equity:           ${money(portfolio.equityUsd)}`); console.log(`Paper max drawdown:             ${money(portfolio.maxDrawdownUsd)}`);
  console.log(`Early exits that saved losses:  ${saved.length} | saved vs hold ${money(savedUsd)}`); console.log(`Premature early exits:          ${premature.length} | given up vs hold ${money(givenUpUsd)}`); console.log(`Live-shadow intents:            ${shadowIntents.length}`);

  console.log("\nREAL LIVE PILOT"); console.log("---------------");
  console.log(`Enabled:                        ${ls.enabled}`); console.log(`Armed now:                      ${ls.armed} (always false after restart/report)`); console.log(`Kill switch:                    ${ls.killSwitch}`);
  console.log(`Pilot trades started:           ${ls.startedPilotTrades} / ${ls.maxPilotTrades}`); console.log(`Pilot trades completed:         ${ls.completedPilotTrades}`); console.log(`Open live position:             ${ls.openPosition ? `${ls.openPosition.side} ${ls.openPosition.market}` : "none"}`);
  console.log(`Realized live pilot P/L:        ${money(ls.realizedPnlUsd)}`); console.log(`Today live P/L:                 ${money(ls.dailyRealizedPnlUsd)}`); console.log(`Daily live loss room:           ${money(ls.dailyLossRemainingUsd)}`);

  console.log("\nPaper entry price buckets");console.log("-------------------------");for(const b of ["85-89c","90-92c","93-95c"]){const xs=done.filter(t=>bucket(Number(t.entryAveragePrice))===b);const w=xs.filter(t=>(t.realizedPnlUsd??0)>0).length;console.log(`${b.padEnd(8)} trades=${String(xs.length).padEnd(3)} W/L=${w}/${xs.length-w} pnl=${money(xs.reduce((s,t)=>s+(t.realizedPnlUsd??0),0))}`)}
  console.log("\nLive trade audit");console.log("----------------");
  for(const t of ls.recentPositions.slice().reverse()) console.log(`${t.market} | ${t.side} | ${t.status} | stake ${money(t.actualSpendUsd??t.requestedStakeUsd)} | entry ${(t.entryPriceEstimate*100).toFixed(1)}c | ${t.exitReason??"--"} | official ${t.officialOutcome??"n/a"} | P/L ${t.realizedPnlUsd==null?"n/a":money(t.realizedPnlUsd)}`);
  if(!ls.recentPositions.length) console.log("No real pilot trades recorded yet.");

  console.log("\nTop paper gate counts (tick counts)");console.log("-----------------------------------");for(const[k,v]of[...gates.entries()].sort((a,b)=>b[1]-a[1]).slice(0,15))console.log(`${k.padEnd(24)} ${v}`);
}
main();

import http from "node:http";
import { mm } from "./mmConfig.js";
import { MmEngine } from "./mmEngine.js";

// PAPER ONLY. Status page on 127.0.0.1 (reach it through the same SSH tunnel as the main dashboard).
const engine = new MmEngine();
engine.start();

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SAMMY market-making lab</title>
<style>
:root{--bg:#0d1117;--panel:#161b22;--line:#30363d;--text:#e6edf3;--muted:#8b949e;--good:#3fb950;--bad:#f85149;--accent:#58a6ff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 system-ui,Segoe UI,Arial,sans-serif;padding:16px}
h1{font-size:18px;margin:0 0 4px}h2{font-size:14px;margin:0 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.muted{color:var(--muted)}.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));margin-top:12px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px;overflow-x:auto}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}td,th{padding:3px 6px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
td:first-child,th:first-child{text-align:left}.good{color:var(--good)}.bad{color:var(--bad)}.tag{display:inline-block;padding:1px 6px;border-radius:4px;background:#21262d;font-size:12px}
.kpis{display:flex;flex-wrap:wrap;gap:16px}.kpi b{display:block;font-size:20px}
</style></head><body>
<h1>Market-making lab <span class="tag" id="label"></span> <span class="tag">PAPER ONLY</span></h1>
<div class="muted" id="cfg"></div>
<div id="wallet" style="margin-top:4px"></div>
<div id="risk" style="margin-top:8px;color:#f0b866"></div>
<div class="grid">
 <div class="card"><h2>Today (EAT)</h2><div class="kpis" id="today"></div></div>
 <div class="card"><h2>All time</h2><div class="kpis" id="all"></div></div>
</div>
<div class="grid" id="live"></div>
<div class="grid">
 <div class="card"><h2>Recent markets</h2><table id="markets"></table></div>
 <div class="card"><h2>Recent fills</h2><table id="fills"></table></div>
</div>
<script>
const $=(id)=>document.getElementById(id);
const usd=(v)=>v==null?'--':(v>=0?'+':'-')+'$'+Math.abs(v).toFixed(2);
const cls=(v)=>v>0?'good':v<0?'bad':'';
const c=(p)=>p==null?'--':(p*100).toFixed(0)+'c';
const shares=(n)=>Number(n.toFixed(4)).toString();
const kpis=(t)=>[['Total',usd(t.totalUsd),cls(t.totalUsd)],['Total at market value',usd(t.totalAtMarkUsd),cls(t.totalAtMarkUsd)],['Pair profit',usd(t.pairedProfitUsd),cls(t.pairedProfitUsd)],['Leftover P/L',usd(t.unpairedPnlUsd),cls(t.unpairedPnlUsd)],['Rebates (est.)',usd(t.rebateUsd),'good'],['Markets',t.markets+' ('+t.marketsFilled+' filled)',''],['Fills',t.fills+' ('+t.throughFills+' through'+(t.hedges?', '+t.hedges+' hedges':'')+')',''],...(t.hedges?[['Hedge fees',usd(-t.hedgeFeeUsd),'bad']]:[]),['Markout 5s',t.avgMarkout5c==null?'--':t.avgMarkout5c.toFixed(2)+'c',cls(t.avgMarkout5c)],['Worst market',usd(t.worstMarketUsd),cls(t.worstMarketUsd)]].map(([k,v,cl])=>'<div class="kpi"><span class="muted">'+k+'</span><b class="'+cl+'">'+v+'</b></div>').join('');
async function tick(){
  try{
    const s=await (await fetch('/api/mm')).json();
    const trigger=s.haltReason?(s.haltSnapshot?' | trigger worst case '+usd(s.haltSnapshot.worstCasePnlUsd)+' at '+new Date(s.haltSnapshot.atMs).toLocaleTimeString():' | original trigger values were not recorded'):'';
    $('risk').textContent=(s.haltReason?'HALTED: '+s.haltReason+trigger+' | ':'')+(s.risk.unlimitedPaper?'UNLIMITED PAPER: no loss, bankroll, inventory, time or sample cutoffs. ':'')+'Trading P&L excludes estimated rebates. Current worst case: '+usd(s.risk.worstCasePnlUsd)+(s.risk.unlimitedPaper?'':' | daily budget $'+s.risk.dailyLossBudget+' | evaluation budget $'+s.risk.runLossBudget)+' | '+s.version;
    $('label').textContent=s.config.label; document.title='MM lab: '+s.config.label;
    $('cfg').textContent=s.config.assets.join(', ').toUpperCase()+' 5m | '+s.config.quoteShares+' shares per bid | '+(s.config.quoteOffsetTicks?s.config.quoteOffsetTicks+' tick(s) below best bid':'at best bid')+' | required pair edge '+(s.config.minPairEdge*100)+'c | '+(s.risk.unlimitedPaper?'no inventory cap':'max leftover '+s.config.maxUnpairedShares+' shares')+' | no new positions in last '+s.config.stopBeforeEndSec+'s | '+(s.config.hedge?'hedge attempted after '+(s.config.hedge.afterMs/1000)+'s only when depth, minimum size and edge after fees allow; otherwise held to settlement':'leftover held to settlement')+' | simulated latency '+s.config.latencyMs+'ms | updated '+new Date(s.now).toLocaleTimeString();
    const w=s.wallet, money=(v)=>'$'+v.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});
    $('wallet').innerHTML='Paper wallet <b class="'+cls(w.balanceUsd-w.startUsd)+'">'+money(w.balanceUsd)+'</b> <span class="muted">(started '+money(w.startUsd)+') | in use now '+money(w.inUseUsd)+' | free '+money(w.balanceUsd-w.inUseUsd)+'</span>';
    $('today').innerHTML=kpis(s.today); $('all').innerHTML=kpis(s.allTime);
    $('live').innerHTML=s.live.map(m=>'<div class="card"><h2>'+m.coin.toUpperCase()+' &middot; '+m.slug.split('-').pop()+' &middot; '+m.remainingSec+'s left</h2>'+
      '<div>'+m.note+'</div><div class="muted">book Up '+c(m.book.upBid)+' / '+c(m.book.upAsk)+(m.book.healthy?'':' (not ready)')+' | Binance '+(m.binance.last??'--')+' ('+m.binance.move2sBps+' bps in 2s) | pulls '+m.pulls+'</div>'+
      '<table><tr><th>Quote</th><th>Price</th><th>Size</th><th>Filled</th><th>Queue ahead</th><th>State</th></tr>'+(m.orders.map(o=>'<tr><td>'+o.side+'</td><td>'+c(o.price)+'</td><td>'+o.size+'</td><td>'+o.filled+'</td><td>'+o.queueAhead+'</td><td>'+o.state+'</td></tr>').join('')||'<tr><td colspan="6" class="muted">no quotes</td></tr>')+'</table>'+
      '<div style="margin-top:6px">Holding: Up '+m.inventory.Up.shares+(m.inventory.Up.avg?' @ '+c(m.inventory.Up.avg):'')+' | Down '+m.inventory.Down.shares+(m.inventory.Down.avg?' @ '+c(m.inventory.Down.avg):'')+' | fills '+m.fills+(m.hedgeShares?' | hedged '+m.hedgeShares+' shares':'')+' | rebate '+usd(m.rebateUsd)+'</div></div>').join('');
    $('markets').innerHTML='<tr><th>Market</th><th>Result</th><th>Fills</th><th>Pairs</th><th>Pair</th><th>Leftover</th><th>Rebate</th><th>Total</th></tr>'+s.recentMarkets.map(r=>'<tr><td>'+r.coin.toUpperCase()+' '+new Date(r.startSec*1000).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})+'</td><td>'+(r.outcome??'-')+'</td><td>'+r.fills+'</td><td>'+shares(r.pairs)+'</td><td class="'+cls(r.pairedProfitUsd)+'">'+usd(r.pairedProfitUsd)+'</td><td class="'+cls(r.unpairedPnlUsd)+'">'+(r.unpairedShares?shares(r.unpairedShares)+' '+r.unpairedSide+' '+usd(r.unpairedPnlUsd):'-')+'</td><td>'+usd(r.rebateUsd)+'</td><td class="'+cls(r.totalUsd)+'">'+usd(r.totalUsd)+'</td></tr>').join('');
    $('fills').innerHTML='<tr><th>Time</th><th>Market</th><th>Bought</th><th>Shares</th><th>Kind</th><th>Left</th><th>5s</th><th>30s</th></tr>'+s.recentFills.map(f=>'<tr><td>'+new Date(f.tsMs).toLocaleTimeString()+'</td><td>'+f.slug.split('-')[0].toUpperCase()+'</td><td>'+f.side+' '+c(f.price)+'</td><td>'+shares(f.shares)+'</td><td>'+f.kind+'</td><td>'+f.remainingSec+'s</td><td class="'+cls(f.markout5)+'">'+(f.markout5==null?'--':(f.markout5*100).toFixed(1)+'c')+'</td><td class="'+cls(f.markout30)+'">'+(f.markout30==null?'--':(f.markout30*100).toFixed(1)+'c')+'</td></tr>').join('');
  }catch(e){ $('cfg').textContent='status unavailable: '+e; }
}
tick(); setInterval(tick,1500);
</script></body></html>`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/api/mm/stop" && req.method === "POST") {
    if (req.headers.origin && req.headers.origin !== `http://127.0.0.1:${mm.port}`) { res.writeHead(403); res.end("forbidden origin"); return; }
    engine.haltReason ??= "operator stopped evaluation";
    engine.stop();
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ stopped: true, inventorySaved: true })); return;
  }
  if (url.pathname === "/api/mm") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(engine.snapshot()));
    return;
  }
  if (url.pathname === "/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(PAGE); return; }
  res.writeHead(404); res.end("not found");
});
server.listen(mm.port, "127.0.0.1", () => console.log(`[mm] status page http://127.0.0.1:${mm.port}`));

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { engine.stop(); server.close(); process.exit(0); });

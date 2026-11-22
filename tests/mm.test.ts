import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MarketMaker, settle, type Fill, type SimOrder } from '../src/mm/marketMaker.js';
import { MmEngine } from '../src/mm/mmEngine.js';
import { allocateInventory, buyCost, inventoryRisk, MM_VERSION } from '../src/mm/mmAccounting.js';
import { mm } from '../src/mm/mmConfig.js';

const market = () => ({ slug: 'test-5m', conditionId: 'c', coin: 'eth', upTokenId: 'u', downTokenId: 'd', tickSize: .01, negRisk: false, startSec: Date.now()/1000-100, endSec: Date.now()/1000+200 });
function maker(t: any) {
  const m = new MarketMaker(market(), 'eth', { ageMs: () => 0, moveBps: () => 0, last: () => ({ p: 100, t: Date.now() }) } as any, () => true, false);
  m.setParameters(5, .07);
  m.feed.healthy = () => true;
  m.feed.best = () => ({ bid: .49, ask: .51 });
  m.feed.bidSizeAt = () => 0;
  m.feed.askLevels = () => [{ price: .51, size: 1000 }];
  t.after(() => m.end());
  return m as any;
}
const order = (id = 1, extra = {}): SimOrder => ({ id, side: 'Up', price: .49, size: 20, filled: 0, active: true, queueAhead: 0, liveAt: Date.now()-1, ...extra });
const trade = (extra = {}) => ({ assetId: 'u', side: 'SELL', price: .49, size: 3, tsMs: Date.now(), ...extra });
const fill = (side: 'Up'|'Down', shares: number, price: number): Fill => ({ side, shares, price, kind: 'queue', tsMs: Date.now(), remainingSec: 200, rebateUsd: 0 });
function add(m: any, f: Fill) { m.fills.push(f); m.inv[f.side].shares += f.shares; m.inv[f.side].cost += f.shares * f.price + (f.feeUsd ?? 0); }

test('one print has one volume budget across overlapping orders', t => {
  const m = maker(t); m.orders = [order(1), order(2)]; m.onTrade(trade());
  assert.equal(m.inv.Up.shares, 3); assert.equal(m.orders[1].filled, 0);
});
test('trade through cannot invent more shares than the print', t => {
  const m = maker(t); m.orders = [order()]; m.onTrade(trade({ price: .48, size: 1 }));
  assert.equal(m.inv.Up.shares, 1); assert.equal(m.fills[0].kind, 'through');
});
test('queue is consumed before our shares and prices have priority', t => {
  const m = maker(t); m.orders = [order(2, { price: .48 }), order(1, { price: .49, queueAhead: 2 })];
  m.onTrade(trade({ price: .48, size: 4 }));
  assert.equal(m.inv.Up.shares, 2); assert.equal(m.orders[0].filled, 0);
});
test('BUY, stale, unknown-token, malformed and unhealthy prints create no fills', t => {
  const m = maker(t); m.orders = [order()];
  for (const extra of [{ side: 'BUY' }, { tsMs: Date.now()-10000 }, { assetId: 'other' }, { size: NaN }, { price: 1 }]) m.onTrade(trade(extra));
  m.feed.healthy = () => false; m.onTrade(trade()); assert.equal(m.fills.length, 0);
});
test('cancelled order fills before acknowledgement, never after', t => {
  const m = maker(t); m.orders = [order(1, { cancelAt: Date.now()+1000 })]; m.onTrade(trade());
  assert.equal(m.inv.Up.shares, 3); m.orders[0].cancelAt = Date.now()-1; m.onTrade(trade()); assert.equal(m.inv.Up.shares, 3);
});
test('same-price size reduction cancels and waits before replacing', t => {
  const m = maker(t); m.orders = [order()]; m.desired = () => ({ Up: { price: .49, size: 5 } }); m.maybeHedge = () => {};
  m.step(); assert.ok(m.orders[0].cancelAt); assert.equal(m.orders.length, 1);
  m.orders[0].cancelAt = Date.now()-1; m.step(); assert.equal(m.orders.length, 1); assert.equal(m.orders[0].size, 5);
});
test('same remaining size retains queue priority', t => {
  const m = maker(t); m.orders = [order(1, { filled: 5 })]; m.desired = () => ({ Up: { price: .49, size: 15 } }); m.maybeHedge = () => {};
  m.step(); assert.equal(m.orders[0].cancelAt, undefined);
});
test('dust is never rounded up into reverse inventory; no further exposure', t => {
  const m = maker(t); add(m, fill('Up', 2, .49));
  const want = m.desired(Date.now()); assert.equal(want.Down, undefined); assert.equal(want.Up, undefined);
});
test('pair bids use unmatched lot cost instead of subsidising with old pairs', t => {
  const m = maker(t); add(m, fill('Up', 20, .1)); add(m, fill('Down', 20, .1)); add(m, fill('Up', 20, .8));
  const want = m.desired(Date.now()); assert.equal(want.Down, undefined); // 20 x .19 fails the conservative $5 minimum
});
test('new quote pays for a full opposite-side hedge including fees', t => {
  const m = maker(t); m.feed.askLevels = () => [{ price: .6, size: 100 }];
  const want = m.desired(Date.now()); assert.ok(want.Up.price <= .37); assert.ok(want.Down.price <= .37);
});
test('insufficient hedge depth prevents entry', t => {
  const m = maker(t); m.feed.askLevels = () => [{ price: .5, size: 1 }];
  assert.deepEqual(m.desired(Date.now()), { Up: undefined, Down: undefined });
});
test('loss-making taker hedge is rejected', t => {
  const m = maker(t); add(m, fill('Up', 20, .49)); m.feed.askLevels = () => [{ price: .54, size: 100 }];
  m.hedgeAt = Date.now()-1; m.maybeHedge(Date.now()); assert.equal(m.inv.Down.shares, 0);
});
test('profitable hedge includes fee and cannot exceed actual leftover', t => {
  const m = maker(t); add(m, fill('Up', 20, .49)); m.feed.askLevels = () => [{ price: .45, size: 100 }];
  m.hedgeAt = Date.now()-1; m.maybeHedge(Date.now()); assert.equal(m.inv.Down.shares, 20); assert.ok(m.hedgeFeeUsd > 0);
  assert.ok(m.result('Up').totalUsd > 0);
});
test('hedge waits for every in-flight order to cancel', t => {
  const m = maker(t); add(m, fill('Up', 20, .49)); m.orders = [order(1, { side: 'Down' })]; m.hedgeAt = Date.now()-1;
  m.maybeHedge(Date.now()); assert.ok(m.orders[0].cancelAt); assert.equal(m.inv.Down.shares, 0);
});
test('FIFO allocation and both settlement outcomes agree with cash accounting', t => {
  const m = maker(t); add(m, fill('Up', 20, .1)); add(m, fill('Down', 20, .2)); add(m, fill('Up', 10, .8));
  m.rebateUsd = 4;
  for (const outcome of ['Up', 'Down'] as const) {
    const r = m.result(outcome); assert.equal(r.totalUsd, m.inv[outcome].shares-m.inv.Up.cost-m.inv.Down.cost);
    assert.equal(r.pairedProfitUsd, 14); assert.equal(r.estimatedRebateUsd, 4);
  }
});
test('legacy settlement retains old totals and v3 excludes estimated rebates', () => {
  const r: any = { up:{ shares:10,cost:4 },down:{ shares:10,cost:5 },fills:[fill('Up',10,.4),fill('Down',10,.5)],rebateUsd:2 };
  assert.equal(settle(r,'Up').totalUsd,3); assert.equal(settle({...r,version:MM_VERSION},'Up').totalUsd,1);
});
test('depth walker requires full size and calculates per-level fees', () => {
  assert.equal(buyCost([{ price:.4,size:2 }],3,.07),undefined);
  const c=buyCost([{price:.4,size:2},{price:.5,size:1}],3,.07)!; assert.ok(Math.abs(c.allIn-(1.3+.07*(2*.4*.6+.5*.5)))<1e-10);
});
test('shutdown persists live inventory; restart moves it to pending once', t => {
  fs.mkdirSync('data',{recursive:true}); fs.rmSync('data/mm-state.json',{force:true}); fs.rmSync('data/mm-markets.ndjson',{force:true});
  const e=new MmEngine(), m=maker(t); add(m,fill('Up',20,.49)); e.makers.set('eth',m); e.stop();
  const restarted=new MmEngine(); assert.equal(restarted.pending.length,1); assert.equal(restarted.pending[0].up.shares,20);
  restarted.stop(); assert.equal(new MmEngine().pending.length,1);
});
test('crash between ledger append and state save cannot settle twice', () => {
  const pending=JSON.parse(fs.readFileSync('data/mm-state.json','utf8')).pending[0];
  fs.writeFileSync('data/mm-markets.ndjson',JSON.stringify({...pending,totalUsd:0})+'\n');
  assert.equal(new MmEngine().pending.length,0);
  fs.rmSync('data/mm-markets.ndjson'); fs.rmSync('data/mm-state.json');
});
test('risk counts active inventory and unacknowledged orders, rebates cannot fund entries', t => {
  const e=new MmEngine(),m=maker(t); add(m,fill('Up',20,.49));m.orders=[order(1,{side:'Down',price:.5,size:10})];e.makers.set('eth',m);
  assert.ok(Math.abs(e.worstCasePnl()+9.8)<1e-9);assert.ok(Math.abs(e.inUseUsd()-14.8)<1e-9);e.stop();
});
test('loss budgets and expiry persist across restarts', () => {
  fs.writeFileSync('data/mm-state.json',JSON.stringify({pending:[],active:[],evaluationStartedAtMs:Date.now()-49*3600e3,haltReason:'prior stop'}));
  const e=new MmEngine();assert.equal(e.haltReason,'prior stop');(e as any).checkLimits();assert.equal(e.haltReason,'prior stop');e.stop();
  assert.equal(new MmEngine().haltReason,'prior stop');
  fs.rmSync('data/mm-state.json');
});
test('risk admission reserves incremental cash for multiple concurrent markets', t => {
  const e=new MmEngine(),m=maker(t);add(m,fill('Up',20,.49));e.makers.set('eth',m);
  assert.equal(e.canOpen(5),true);assert.equal(e.canOpen(200),false);e.stop();
});
test('30 filled losing markets reject the candidate rather than collect indefinitely', () => {
  fs.rmSync('data/mm-state.json',{force:true});
  const e=new MmEngine();e.pending=[];e.results=Array.from({length:30},(_,i)=>({slug:String(i),startSec:Date.now()/1000,totalUsd:-.1,fills:[fill('Up',1,.5)]} as any));
  (e as any).checkLimits();assert.match(e.haltReason!,/nonpositive trading P&L/);assert.equal(e.canOpen(),false);
});
test('screening never uses estimated rebates to turn negative trading P&L positive', () => {
  const dir=path.resolve('report-fixture');fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'mm-markets.ndjson'),Array.from({length:30},(_,i)=>JSON.stringify({version:MM_VERSION,startSec:Date.now()/1000+i*300,coin:'eth',totalUsd:-1,rebateUsd:10,fills:[fill('Up',20,.49)]})).join('\n')+'\n');
  const script=fileURLToPath(new URL('../scripts/mm-evaluate.mjs',import.meta.url));
  const result=spawnSync(process.execPath,[script,'--data-dir='+dir],{encoding:'utf8'});
  assert.equal(result.status,0);const report=JSON.parse(result.stdout);
  assert.equal(report.verdict,'REJECT_NEGATIVE_NET');assert.equal(report.netTradingPnlUsd,-30);assert.equal(report.estimatedRebatesNotCreditedUsd,300);assert.equal(report.liveTradingAuthorized,false);
});
test('opposite bids are cash commitments but cannot both be losing bets', () => {
  const risk=inventoryRisk({shares:0,cost:0},{shares:0,cost:0},[order(1,{price:.6}),order(2,{side:'Down',price:.3})]);
  assert.equal(risk.committedCashUsd,18);assert.equal(risk.worstCasePnlUsd,-12);
});
test('a profitable pairing bid does not increase the existing leftover worst-case loss', () => {
  const up={shares:0,cost:0},down={shares:20,cost:7.2};
  const risk=inventoryRisk(up,down,[order(1,{price:.62})]);
  assert.equal(risk.worstCasePnlUsd,-7.2);assert.equal(risk.committedCashUsd,19.6);
});
test('binary risk bound matches exhaustive no/partial/full fills for both outcomes', () => {
  const up={shares:3,cost:1.2},down={shares:5,cost:2};
  const orders=[order(1,{price:.6,size:8,filled:2}),order(2,{side:'Down',price:.3,size:9}),order(3,{price:.4,size:4})];
  let worst=Infinity;
  for(const a of [0,.5,1])for(const b of [0,.5,1])for(const c of [0,.5,1])for(const outcome of ['Up','Down']){
    let cash=up.cost+down.cost,winning=outcome==='Up'?up.shares:down.shares;
    orders.forEach((o,i)=>{const q=(o.size-o.filled)*[a,b,c][i];cash+=q*o.price;if(o.side===outcome)winning+=q;});
    worst=Math.min(worst,winning-cash);
  }
  assert.ok(Math.abs(inventoryRisk(up,down,orders).worstCasePnlUsd-worst)<1e-10);
});
test('settled maker cards and fills cannot appear a second time', t => {
  fs.rmSync('data/mm-state.json',{force:true});
  const e=new MmEngine(),m=maker(t);e.results=[];e.pending=[];
  add(m,fill('Down',20,.36));m.end();e.results=[m.result('Up')];e.makers.set('eth',m);
  const s=e.snapshot();assert.equal(s.live.length,0);assert.equal(s.recentFills.length,1);assert.equal(s.allTime.totalUsd,-7.2);
});
test('new risk halt records trigger numbers, old halt stays sticky without fabricated evidence', t => {
  fs.rmSync('data/mm-state.json',{force:true});
  const e=new MmEngine(),m=maker(t);e.results=[];e.pending=[];add(m,fill('Up',1000,.9));e.makers.set('eth',m);
  (e as any).checkLimits();assert.ok(e.haltSnapshot);assert.equal(e.haltSnapshot!.worstCasePnlUsd,-900);
  e.stop();const again=new MmEngine();assert.deepEqual(again.haltSnapshot,e.haltSnapshot);
  const reason=again.haltReason;(again as any).checkLimits();assert.equal(again.haltReason,reason);
});
test('markout aggregation weights actual shares instead of tiny dust prints', () => {
  const r:any={fills:[{...fill('Up',.01,.7),markout5:-.145},{...fill('Down',10,.41),markout5:-.355}],up:{cost:0},down:{cost:0},totalUsd:0,pairs:0,pairedProfitUsd:0,unpairedPnlUsd:0,rebateUsd:0};
  assert.ok(Math.abs(MmEngine.totals([r]).avgMarkout5c!-(-35.47902097902098))<1e-10);
});
test('unlimited paper ignores losses, expiry, sample count and negative cash', () => {
  const before=mm.unlimitedPaper;mm.unlimitedPaper=true;
  try {
    const e=new MmEngine();e.haltReason=undefined;e.haltSnapshot=undefined;e.pending=[];
    (e as any).runStartedAt=Date.now()-100*3600e3;
    e.results=Array.from({length:500},(_,i)=>({slug:String(i),startSec:Date.now()/1000,totalUsd:-100,fills:[fill('Up',1,.5)]} as any));
    (e as any).checkLimits();assert.equal(e.haltReason,undefined);assert.equal(e.canOpen(1e9,1e9),true);
    assert.equal(e.balanceUsd(),mm.paperBankrollUsd-50000);
  } finally {mm.unlimitedPaper=before;}
});
test('unlimited paper still respects manual stop and an existing halt', () => {
  const before=mm.unlimitedPaper;mm.unlimitedPaper=true;
  try {
    const e=new MmEngine();e.haltReason=undefined;e.haltSnapshot=undefined;e.results=[];e.pending=[];
    fs.writeFileSync('STOP_MM','operator');(e as any).checkLimits();
    assert.equal(e.haltReason,'operator stop file');assert.equal(e.canOpen(),false);
    fs.rmSync('STOP_MM');(e as any).checkLimits();assert.equal(e.haltReason,'operator stop file');
  } finally {mm.unlimitedPaper=before;fs.rmSync('STOP_MM',{force:true});}
});
test('unlimited paper bypasses inventory caps while retaining entry checks', t => {
  const before=mm.unlimitedPaper;mm.unlimitedPaper=true;
  try {
    const m=maker(t);add(m,fill('Up',1000,.4));add(m,fill('Down',1000,.4));
    assert.ok(m.desired(Date.now()).Up);
    m.feed.askLevels=()=>[];assert.equal(m.desired(Date.now()).Up,undefined);
  } finally {mm.unlimitedPaper=before;}
});

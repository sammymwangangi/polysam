// Offline entry-veto research. Reads snapshots only; never imports a trading client or changes settings.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const inputs = { paper: 'data/gcp-paper-state-2026-11-11.json', live: 'data/gcp-live-pilot-state-2026-11-11.json' };
const read = file => JSON.parse(fs.readFileSync(path.join(root,file),'utf8').replace(/^\uFEFF/,''));
const day = time => new Date(Date.parse(time)+10800000).toISOString().slice(0,10);
const rows = kind => read(inputs[kind]).positions.filter(p=>p.status==='CLOSED'&&['Up','Down'].includes(p.officialOutcome)).map(p=>{
  const cost=kind==='live'?(p.actualSpendUsd??p.requestedStakeUsd):p.stakeUsd;
  const shares=kind==='live'?(p.actualShares??p.estimatedShares):p.shares;
  const won=p.side===p.officialOutcome;
  return { id:p.id,market:p.market,openedAt:p.openedAt,entryMs:Date.parse(p.openedAt),day:day(p.openedAt),
    closedMs:Date.parse(p.closedAt),officialExit:p.exitReason==='official_resolution',side:p.side,cost,shares,
    // Same all-in break-even reference in both ledgers; live snapshots do not retain raw ask prices.
    won,paid:cost/shares,quote:cost/shares,
    actualPnl:p.realizedPnlUsd,holdPnl:(won?shares:0)-cost,unit:(won?shares:0)/cost-1,
    safety:p.safetyRatio,score:p.entryScore,left:p.remainingAtEntry,vol:p.volGuard?.move60mPct,
    hour:p.entryHourEat??new Date(Date.parse(p.openedAt)+10800000).getUTCHours(),
    early:p.entryMode==='early_lock',brain:p.chartBrain,watch:p.watchLevel??null };
}).filter(r=>Number.isFinite(r.unit)&&r.cost>0&&r.shares>0).sort((a,b)=>a.entryMs-b.entryMs);
const paper=rows('paper'),live=rows('live');
function stats(rs) {
  let equity=0,peak=0,dd=0,lossStreak=0,maxLossStreak=0;
  for(const r of rs){equity+=r.unit;peak=Math.max(peak,equity);dd=Math.max(dd,peak-equity);lossStreak=r.won?0:lossStreak+1;maxLossStreak=Math.max(maxLossStreak,lossStreak);}
  const wins=rs.filter(r=>r.won),losses=rs.filter(r=>!r.won);
  const days=new Map();for(const r of rs)days.set(r.day,(days.get(r.day)??0)+r.unit);
  return {n:rs.length,wins:wins.length,losses:losses.length,winRate:rs.length?wins.length/rs.length:null,
    actualLedgerPnlUsd:rs.reduce((s,r)=>s+r.actualPnl,0),holdCounterfactualPnlUsd:rs.reduce((s,r)=>s+r.holdPnl,0),
    flatStakeUnitProfit:equity,meanReturn:rs.length?equity/rs.length:null,flatStakeUnitDrawdown:dd,maxLossStreak,
    meanPaid:rs.length?rs.reduce((s,r)=>s+r.paid,0)/rs.length:null,
    meanWinnerUnitProfit:wins.length?wins.reduce((s,r)=>s+r.unit,0)/wins.length:null,
    days:days.size,positiveDays:[...days.values()].filter(x=>x>0).length,dayUnits:Object.fromEntries(days) };
}
const cutoff='2026-11-03',validationStart='2026-10-24';
const periods=rs=>({development:rs.filter(r=>r.day<validationStart),validation:rs.filter(r=>r.day>=validationStart&&r.day<cutoff),later:rs.filter(r=>r.day>=cutoff)});
const pp=periods(paper),lp=periods(live);
const filters=[['baseline',()=>true],['Down only',r=>r.side==='Down'],['Up only',r=>r.side==='Up'],
  ['safety >= 1',r=>r.safety>=1],['safety >= 1.5',r=>r.safety>=1.5],['safety >= 2',r=>r.safety>=2],
  ['score >= 7',r=>r.score>=7],['score >= 8',r=>r.score>=8],
  ['paid <= 0.90',r=>r.paid<=.90],['paid <= 0.92',r=>r.paid<=.92],['paid >= 0.93',r=>r.paid>=.93],
  ['remaining <= 90s',r=>r.left<=90],['remaining <= 60s',r=>r.left<=60],
  ['known volatility <= 0.36%',r=>Number.isFinite(r.vol)&&r.vol<=.36],
  ['volatility <= 0.36% and safety >= 1',r=>Number.isFinite(r.vol)&&r.vol<=.36&&r.safety>=1],
  ['volatility <= 0.36% and Down only',r=>Number.isFinite(r.vol)&&r.vol<=.36&&r.side==='Down']];
const fixed=filters.map(([name,predicate])=>({name,paper:Object.fromEntries(Object.entries(pp).map(([k,rs])=>[k,stats(rs.filter(predicate))])),live:Object.fromEntries(Object.entries(lp).map(([k,rs])=>[k,stats(rs.filter(predicate))]))}));

// Probability model: an order-book log-odds offset plus a small regularised correction.
// All predictors are recorded at entry. No MAE/MFE, future candles, outcome or future session P&L.
const featureNames=['log1pSafety','score','remainingSeconds','log1pHourlyMove','Down','sinEatHour','cosEatHour','earlyLock','missingHourlyMove'];
const raw=r=>[Math.log1p(Math.min(20,Math.max(0,r.safety??0))),r.score??0,r.left,
  Math.log1p(Math.max(0,r.vol??0)),r.side==='Down'?1:0,Math.sin(r.hour/24*2*Math.PI),Math.cos(r.hour/24*2*Math.PI),r.early?1:0,Number.isFinite(r.vol)?0:1];
const logit=p=>Math.log(Math.min(.999,Math.max(.001,p))/(1-Math.min(.999,Math.max(.001,p))));
const sigmoid=z=>1/(1+Math.exp(-Math.max(-30,Math.min(30,z))));
function fit(train,lambda) {
  const xs=train.map(raw),means=featureNames.map((_,i)=>xs.reduce((s,x)=>s+x[i],0)/xs.length);
  const scales=means.map((mean,i)=>Math.sqrt(xs.reduce((s,x)=>s+(x[i]-mean)**2,0)/xs.length)||1);
  const xnorm=xs.map(x=>[1,...x.map((v,i)=>(v-means[i])/scales[i])]);
  const weights=Array(featureNames.length+1).fill(0);
  for(let epoch=0;epoch<1600;epoch++) {
    const gradient=weights.map(()=>0);
    for(let j=0;j<train.length;j++){
      const probability=sigmoid(logit(train[j].quote)+weights.reduce((s,w,i)=>s+w*xnorm[j][i],0));
      for(let i=0;i<weights.length;i++)gradient[i]+=(probability-Number(train[j].won))*xnorm[j][i]/train.length;
    }
    for(let i=0;i<weights.length;i++)weights[i]-=.08*(gradient[i]+(i?lambda*weights[i]:0));
  }
  return {featureNames,means,scales,weights,lambda};
}
function predict(model,r){const x=[1,...raw(r).map((v,i)=>(v-model.means[i])/model.scales[i])];return sigmoid(logit(r.quote)+model.weights.reduce((s,w,i)=>s+w*x[i],0));}
const score=(rs,predictor)=>({n:rs.length,brier:rs.reduce((s,r)=>s+(predictor(r)-Number(r.won))**2,0)/rs.length,
  logLoss:rs.reduce((s,r)=>{const p=Math.max(.000001,Math.min(.999999,predictor(r)));return s-(r.won?Math.log(p):Math.log(1-p));},0)/rs.length});
const fits=[.001,.01,.1,1].map(lambda=>{const model=fit(pp.development,lambda);return {model,validation:score(pp.validation,r=>predict(model,r))};});
fits.sort((a,b)=>a.validation.logLoss-b.validation.logLoss);
const selectedLambda=fits[0].model.lambda;
// Hyperparameter selected on validation probability loss, not on the later-period trading profit.
const model=fit([...pp.development,...pp.validation],selectedLambda);
const gates=[0,.01,.02,.03].map(margin=>({margin,
  paperLater:stats(pp.later.filter(r=>predict(model,r)>r.paid+margin)),
  liveLater:stats(lp.later.filter(r=>predict(model,r)>r.paid+margin))}));

function cooldown(rs,minutes) {
  const pending=[],accepted=[];let until=-Infinity;
  for(const r of rs) {
    for(let i=pending.length-1;i>=0;i--)if(pending[i].closedMs<=r.entryMs){const x=pending.splice(i,1)[0];if(!x.won)until=Math.max(until,x.closedMs+minutes*60000);}
    if(r.entryMs<until)continue;
    accepted.push(r);pending.push(r);
  }
  return accepted;
}
// Only official-resolution exits: their closedAt is the actual time the outcome became available.
const cooldowns=[15,30,60,120].map(minutes=>({minutes,
  paperBaseline:stats(pp.later.filter(r=>r.officialExit)),liveBaseline:stats(lp.later.filter(r=>r.officialExit)),
  paperLater:stats(cooldown(pp.later.filter(r=>r.officialExit),minutes)),liveLater:stats(cooldown(lp.later.filter(r=>r.officialExit),minutes))}));
const bins=(rs,key,cuts)=>cuts.slice(0,-1).map((low,i)=>({range:[low,cuts[i+1]],...stats(rs.filter(r=>Number.isFinite(r[key])&&r[key]>=low&&r[key]<cuts[i+1]))}));
const report={createdAt:new Date().toISOString(),inputFiles:Object.fromEntries(Object.entries(inputs).map(([k,f])=>[k,{file:f,sha256:crypto.createHash('sha256').update(fs.readFileSync(path.join(root,f))).digest('hex')}])),
  inputCoverage:Object.fromEntries(Object.entries(inputs).map(([kind,f])=>{const positions=read(f).positions;return [kind,{totalPositions:positions.length,allClosedLedgerPnlUsd:positions.filter(p=>p.status==='CLOSED').reduce((s,p)=>s+(p.realizedPnlUsd??0),0),includedInOutcomeResearch:(kind==='paper'?paper:live).length,excluded:positions.filter(p=>!['Up','Down'].includes(p.officialOutcome)).map(p=>({id:p.id,reason:'official outcome missing; retained in total ledger accounting'}))}]})),
  method:{timeZone:'Africa/Nairobi',developmentBefore:validationStart,validationBefore:cutoff,laterPeriodStarts:cutoff,
    outcome:'hold to official settlement; actual ledger P&L reported separately',
    caveats:['This is an entry-veto replay on previously selected trades, not a full strategy replay: skipping may allow later entries that these snapshots cannot reconstruct.',
      'November 3 onward is a retrospective later-period check; the user already identified it as a troubled period. It is not an untouched prospective test.',
      'Multiple fixed filters and model margins are displayed: choosing a later-period winner now is additional fitting, not validation.',
      'Stake sizes/configurations changed historically. Unit-return sums model equal cash stakes at recorded executions, not independently simulated new fills.',
      'Historical news/regime filters and alternative entry times/prices require the corresponding timestamped inputs, not reconstructed future data.']},
  baseline:{paper:stats(paper),live:stats(live),paperPeriods:Object.fromEntries(Object.entries(pp).map(([k,v])=>[k,stats(v)])),livePeriods:Object.fromEntries(Object.entries(lp).map(([k,v])=>[k,stats(v)]))},
  fixedFilters:fixed,probabilityModel:{model,validationChoices:fits.map(f=>({lambda:f.model.lambda,validation:f.validation})),
    probabilityReference:'recorded all-in break-even probability, not raw order-book probability',
    laterProbabilityScore:score(pp.later,r=>predict(model,r)),laterMarketProbabilityScore:score(pp.later,r=>r.quote),gates},
  cooldowns,diagnostics:{paperLaterSafety:bins(pp.later,'safety',[0,.75,1,1.5,2,5,100]),paperLaterPrice:bins(pp.later,'paid',[0,.85,.90,.93,.95,1.1]),
    lastLiveLosses:lp.later.filter(r=>!r.won).map(({brain,...r})=>r)}};
const dest=path.join(root,'data/sammy-entry-audit');fs.mkdirSync(dest,{recursive:true});
fs.writeFileSync(path.join(dest,'report.json'),JSON.stringify(report,null,2));
fs.writeFileSync(path.join(dest,'calibration-model.json'),JSON.stringify({researchOnly:true,...model},null,2));
const compact=s=>({n:s.n,winRate:s.winRate,actualPnl:s.actualLedgerPnlUsd,holdPnl:s.holdCounterfactualPnlUsd,units:s.flatStakeUnitProfit,drawdownUnits:s.flatStakeUnitDrawdown});
console.log(JSON.stringify({baseline:{live:compact(report.baseline.live),liveLater:compact(report.baseline.livePeriods.later),paperLater:compact(report.baseline.paperPeriods.later)},
  fixed:fixed.map(f=>({name:f.name,train:compact(f.paper.development),validation:compact(f.paper.validation),paperLater:compact(f.paper.later),liveLater:compact(f.live.later)})),
  model:{lambda:selectedLambda,modelScore:report.probabilityModel.laterProbabilityScore,marketScore:report.probabilityModel.laterMarketProbabilityScore,gates:gates.map(g=>({margin:g.margin,paper:compact(g.paperLater),live:compact(g.liveLater)}))},
  cooldowns:cooldowns.map(c=>({minutes:c.minutes,paper:compact(c.paperLater),live:compact(c.liveLater)})),report:path.join(dest,'report.json')},null,2));

const $ = (id) => document.getElementById(id);
let snap = null;

function money(v){ return Number.isFinite(v) ? `$${v.toFixed(2)}` : '$--'; }
function cents(v){ return Number.isFinite(v) ? `${(v*100).toFixed(1)}c` : '--'; }
function num(v,d=2){ return Number.isFinite(v) ? v.toFixed(d) : '--'; }
function pct(v){ return Number.isFinite(v) ? `${(v*100).toFixed(1)}%` : '--'; }
function pnlClass(v){ return v>0?'positive':v<0?'negative':''; }
function timeLeft(s){ if(!Number.isFinite(s)) return '--:--'; const n=Math.max(0,Math.floor(s)); return `${String(Math.floor(n/60)).padStart(2,'0')}:${String(n%60).padStart(2,'0')}`; }
function fmtTime(ts){ try{return new Date(ts).toLocaleTimeString([], {hour12:false,hour:'2-digit',minute:'2-digit',second:'2-digit'});}catch{return '--';} }

function setKV(el, rows){
  el.innerHTML = rows.map(([k,v,cls='']) => `<div class="row"><span>${k}</span><b class="${cls}">${v}</b></div>`).join('');
}

/** "btc-updown-15m-…" -> "BTC 15M": the console title follows the market this bot trades (ETH 5M by default). */
let baseTitle=document.title;
function marketLabel(slug){
  const m=/^([a-z]+)-updown-(\d+m)-/.exec(slug||''); if(!m) return;
  const label=`${m[1]} ${m[2]}`.toUpperCase();
  const brand=document.querySelector('.brand .muted'); if(brand&&!brand.textContent.startsWith(label)) brand.textContent=`${label} OPERATOR CONSOLE`;
  baseTitle=`SAMMY // Polymarket ${label}`;
}
function update(snapshot){
  snap = snapshot;
  const p=snapshot.paper;
  $('clock').textContent = new Date(snapshot.now).toLocaleTimeString([], {hour12:false});
  $('botStatus').textContent = snapshot.paused ? 'BOT PAUSED' : snapshot.running ? 'BOT RUNNING' : 'BOT STOPPED';
  $('botStatus').className = `badge ${snapshot.running&&!snapshot.paused?'ok':'bad'}`;
  $('pauseBtn').textContent = snapshot.paused ? 'RESUME ALL' : 'PAUSE ALL';
  $('paperPauseBtn').textContent = snapshot.paperPaused ? 'RESUME PAPER' : 'PAUSE PAPER';
  $('paperPauseBtn').classList.toggle('danger', Boolean(snapshot.paperPaused));
  const timeSync=snapshot.timeSync||{synced:false,healthy:false};
  const feedsOk = timeSync.healthy && snapshot.feedHealth.clobConnected && snapshot.feedHealth.twapFresh && snapshot.feedHealth.rawFresh;
  $('apiStatus').textContent = feedsOk ? 'FEEDS OK' : 'FEED WARNING';
  $('apiStatus').className = `badge ${feedsOk?'ok':'bad'}`;
  const ra=snapshot.realAccount||{mode:'off',connected:false,positions:[],recentActivity:[]};
  $('accountModeBadge').textContent = ra.mode==='live'?'REAL LIVE':ra.mode==='shadow'?'LIVE SHADOW':ra.mode==='readonly'?'LIVE READONLY':'ACCOUNT OFF';
  $('accountModeBadge').className = `badge ${ra.mode==='off'?'':ra.connected?'ok':'bad'}`;
  const lp=snapshot.livePilot||{};
  $('liveArmBadge').textContent = lp.killSwitch?'LIVE KILLED':lp.armed?'LIVE ARMED':'LIVE DISARMED';
  $('liveArmBadge').className = `badge ${lp.armed&&!lp.killSwitch?'live-armed':'bad'}`;

  $('cash').textContent=money(ra.cashBalanceUsd);
  $('openValue').textContent=money(ra.portfolioValueUsd);
  $('equity').textContent=money(ra.totalEquityUsd);
  $('todayRealized').textContent=money(lp.dailyRealizedPnlUsd||0); $('todayRealized').className=pnlClass(lp.dailyRealizedPnlUsd||0);

  $('paperCash').textContent=money(p.cashUsd);
  $('paperEquity').textContent=money(p.equityUsd);
  $('paperToday').textContent=money(p.dailyRealizedPnlUsd||0); $('paperToday').className=pnlClass(p.dailyRealizedPnlUsd||0);
  $('paperWL').textContent=`${p.wins} / ${p.losses}`;
  $('paperWinrate').textContent=p.trades?`${(p.wins/p.trades*100).toFixed(1)}%`:'n/a';
  $('paperDrawdown').textContent=money(p.maxDrawdownUsd);

  $('topRealCash').textContent=money(ra.cashBalanceUsd);
  $('topRealEquity').textContent=money(ra.totalEquityUsd);
  $('topRealTrades').textContent=String(lp.completedPilotTrades||0);
  $('topPaperCash').textContent=money(p.cashUsd);
  $('topPaperEquity').textContent=money(p.equityUsd);
  $('topPaperWL').textContent=`${p.wins}/${p.losses}`;

  setKV($('strategy'), Object.entries(snapshot.strategy).map(([k,v])=>[k.replaceAll('_',' '),String(v)]));
  const settlementPanel = $('settlementPanel');
  if (settlementPanel) {
    const active = Boolean(snapshot.strategy.settlementModel && snapshot.strategy.settlementModel !== 'off');
    settlementPanel.hidden = !active;
    if (active) {
      const s = snapshot.settlementEntry;
      const cents = value => Number.isFinite(value) ? `${(value * 100).toFixed(2)}c` : '--';
      const probability = value => Number.isFinite(value) ? `${(value * 100).toFixed(2)}%` : '--';
      setKV($('settlementAssessment'), [
        ['Estimated win chance', probability(s?.calibratedProbability)],
        ['Raw model estimate', probability(s?.rawProbability)],
        ['All-in buy price', cents(s?.effectivePrice)],
        ['Estimated edge', cents(s?.edge)],
        ['Required edge', '1.00c'],
        ['Last assessment', s ? (s.allowed ? 'ACCEPTED' : 'SKIPPED') : 'WAITING'],
      ]);
      $('settlementReason').textContent = s?.reason || 'Waiting for an executable SAMMY setup. Probabilities are research estimates.';
    }
  }
  setKV($('health'), [
    ['TIME', timeSync.healthy?'synced':'unsafe',timeSync.healthy?'positive':'negative'],
    ['Clock offset', Number.isFinite(timeSync.offsetMs)?`${timeSync.offsetMs>=0?'+':''}${Math.round(timeSync.offsetMs)}ms`:'--',timeSync.healthy?'positive':'negative'],
    ['Sync RTT', Number.isFinite(timeSync.rttMs)?`${Math.round(timeSync.rttMs)}ms`:'--',timeSync.healthy?'positive':'negative'],
    ['Sync age', Number.isFinite(timeSync.syncAgeMs)?`${Math.round(timeSync.syncAgeMs/1000)}s`:'--',timeSync.healthy?'positive':'negative'],
    ['CLOB', snapshot.feedHealth.clobConnected?'connected':'down',snapshot.feedHealth.clobConnected?'positive':'negative'],
    ['Book delay', Number.isFinite(snapshot.feedHealth.clobLagMs)?`${(Math.max(0,snapshot.feedHealth.clobLagMs)/1000).toFixed(1)}s`:'--', Number.isFinite(snapshot.feedHealth.clobLagMs)&&snapshot.feedHealth.clobLagMs>4000?'negative':'positive'],
    ['TWAP', snapshot.feedHealth.twapFresh?`${Math.round(snapshot.feedHealth.twapAgeMs||0)}ms`:'stale',snapshot.feedHealth.twapFresh?'positive':'negative'],
    ['RAW', snapshot.feedHealth.rawFresh?`${Math.round(snapshot.feedHealth.rawAgeMs||0)}ms`:'stale',snapshot.feedHealth.rawFresh?'positive':'negative'],
    ['Watchdog trips', String(snapshot.feedHealth.watchdogTrips||0)],
  ]);

  setKV($('realAccount'), [
    ['Mode', String(ra.mode||'off').toUpperCase(), ra.mode!=='off'&&ra.connected?'positive':''],
    ['Wallet', ra.maskedWallet||'not configured'],
    ['Sync', ra.connected?`${Math.round((ra.syncAgeMs||0)/1000)}s ago`:(ra.error||'offline'), ra.connected?'positive':'negative'],
    ['Cash', Number.isFinite(ra.cashBalanceUsd)?money(ra.cashBalanceUsd):'n/a', Number.isFinite(ra.cashBalanceUsd)?'positive':''],
    ['Position value', Number.isFinite(ra.portfolioValueUsd)?money(ra.portfolioValueUsd):'n/a'],
    ['Total equity', Number.isFinite(ra.totalEquityUsd)?money(ra.totalEquityUsd):'n/a'],
    ['Open positions', String((ra.positions||[]).length)],
    ['Geoblock', ra.geoblock?(ra.geoblock.blocked?'BLOCKED':`${ra.geoblock.country||'?'} CLEAR`):'unknown', ra.geoblock?.blocked?'negative':ra.geoblock?'positive':''],
  ]);
  renderRealPositions(ra.positions||[]);
  renderRealActivity(ra.recentActivity||[]);
  renderShadowIntents(snapshot.liveShadowIntents||[]);
  const lr=snapshot.liveReadiness||{};
  setKV($('liveReadiness'), [
    ['Paper trades', `${lr.completedTrades||0} / ${lr.requiredTrades||0}`, lr.tradesReady?'positive':''],
    ['Paper P/L', money(lr.realizedPnlUsd||0), lr.pnlReady?'positive':'negative'],
    ['Account', lr.accountConnected?'connected':'not ready', lr.accountConnected?'positive':'negative'],
    ['Geo', lr.geoblockClear?'clear':'not ready', lr.geoblockClear?'positive':'negative'],
    ['Tiny live pilot', lr.readyForTinyLivePilot?'READY':'NOT YET', lr.readyForTinyLivePilot?'positive':''],
  ]);
  renderLivePilot(lp,snapshot);
  renderLivePosition(lp.openPosition);
  renderWatch(snapshot.marketWatch, lp);

  $('marketSlug').textContent=snapshot.market?.slug||'waiting for market...'; marketLabel(snapshot.market?.slug); $('countdown').textContent=timeLeft(snapshot.remainingSeconds);
  $('openTwap').textContent=num(snapshot.openTwap); $('twap').textContent=num(snapshot.currentTwap); $('raw').textContent=num(snapshot.currentRaw);
  const delta=(Number.isFinite(snapshot.currentTwap)&&Number.isFinite(snapshot.openTwap))?snapshot.currentTwap-snapshot.openTwap:NaN;
  $('strikeDelta').textContent=Number.isFinite(delta)?`${delta>=0?'+':''}${delta.toFixed(2)}`:'--'; $('strikeDelta').className=pnlClass(delta);
  $('safety').textContent=Number.isFinite(snapshot.chartBrain?.safetyRatio)?`${snapshot.chartBrain.safetyRatio.toFixed(2)}x`:'--';
  $('upAsk').textContent=cents(snapshot.quotes?.Up?.ask); $('upBid').textContent=`bid ${cents(snapshot.quotes?.Up?.bid)}`;
  $('downAsk').textContent=cents(snapshot.quotes?.Down?.ask); $('downBid').textContent=`bid ${cents(snapshot.quotes?.Down?.bid)}`;

  const d=snapshot.decision||{}; $('decision').textContent=(d.action||'WAIT').replace('PAPER_BUY_','BUY '); $('decisionReason').textContent=d.reason||'Waiting for enough context.';
  $('decision').className = d.action?.includes('UP')?'side-up':d.action?.includes('DOWN')?'side-down':'';

  const b=snapshot.chartBrain;
  if(b){
    setKV($('brain'), [
      ['TWAP side',b.side],['Preferred',b.preferredSide||'none'],['Score Up',num(b.scoreUp)],['Score Down',num(b.scoreDown)],
      ['15s structure',b.structure15s],['30s trend',b.trend30s],['60s trend',b.trend60s],['Expected move',Number.isFinite(b.expectedMoveUsd)?`$${b.expectedMoveUsd.toFixed(2)}`:'--'],
      ['Current candle',b.current15s?.label||'--'],['Previous candle',b.previous15s?.label||'--'],
    ]);
  } else $('brain').innerHTML='<div class="empty">collecting chart context_</div>';

  const l=snapshot.llmOpinion;
  $('llm').innerHTML=l?`<b>${l.bias} / ${l.quality}</b><br><span class="muted">${l.regime}</span><br><br>${l.reason||''}<br><small>${l.latencyMs}ms${l.stale?' · stale':''}${l.error?' · '+l.error:''}</small>`:'Disabled or waiting. Deterministic trading never waits for the LLM.';

  renderPosition(snapshot.openPosition);
  renderTrades(snapshot.recentTrades||[]);
  renderCounters(snapshot.counters||{});
  renderLog(snapshot.decisionLog||[]);
  drawChart();
}


function renderLivePilot(lp,snapshot){
  const news=snapshot?.news; const eat=(ms)=>new Date(ms+3*3600e3).toISOString().slice(11,16); const day=(ms)=>['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][new Date(ms+3*3600e3).getUTCDay()];
  const state=lp.killSwitch?'KILLED':lp.armed?'ARMED':'DISARMED';
  const lastRisk=lp.lastRiskCheck;
  setKV($('livePilot'), [
    ['State',state,lp.armed&&!lp.killSwitch?'positive':lp.killSwitch?'negative':''],
    ['SDK',lp.sdkConnected?'connected':'offline',lp.sdkConnected?'positive':'negative'],
    ['Real stake',money(lp.stakeUsd)],
    ['Pilot trades',`${lp.startedPilotTrades||0} / ${lp.maxPilotTrades||0}`],
    ['Completed',String(lp.completedPilotTrades||0)],
    ['Real P/L',money(lp.realizedPnlUsd||0),pnlClass(lp.realizedPnlUsd||0)],
    ['Today P/L',money(lp.dailyRealizedPnlUsd||0),pnlClass(lp.dailyRealizedPnlUsd||0)],
    ['Loss room',money(lp.dailyLossRemainingUsd||0)],
    ['Open live',lp.openPosition?`${lp.openPosition.side} ${lp.openPosition.status}`:'none'],
    ['Live side',!lp.sides||lp.sides==='Both'?'both':`${lp.sides} only · other side paper`,lp.sides==='Up'?'side-up':lp.sides==='Down'?'side-down':''],
    ['Live window',!lp.window?.configured?'any time':lp.window.open?`OPEN ${lp.window.current}`:lp.window.skippedDay?`off (${lp.window.skippedDay}), next ${lp.window.next}`:`closed, next ${lp.window.next} (${lp.window.minutesToNext}m)`,!lp.window?.configured?'':lp.window.open?'positive':'negative'],
    ['News',!news?.enabled?'off':news.active?`BLACKOUT until ${eat(news.active.toMs)} · ${news.active.title}`:news.next?`clear · next ${news.next.title} ${day(news.next.atMs)} ${eat(news.next.atMs)}`:news.stale?'calendar unavailable':'clear this week',!news?.enabled?'':news.active||news.stale?'negative':'positive'],
    ['Phone alerts',snapshot?.alertsEnabled?'on (Telegram)':'off',snapshot?.alertsEnabled?'positive':''],
    ['Risk firewall',lastRisk?(lastRisk.ok?'PASS':'BLOCK'):'not checked',lastRisk?.ok?'positive':lastRisk?'negative':''],
    ['Last error',lp.lastOrderError||'none',lp.lastOrderError?'negative':''],
  ]);
  renderLiveButtons(lp);
}

// Each button shows the action it will take next; clicks pick the endpoint from the same state.
let liveBusy=false, flattening=false;
function renderLiveButtons(lp){
  const arm=$('armToggleBtn'), kill=$('killToggleBtn'), flat=$('flattenLiveBtn');
  const armed=lp.armed&&!lp.killSwitch;
  arm.textContent=armed?'DISARM':'ARM LIVE';
  arm.className=`control ${armed?'':'arm'}`;
  arm.disabled=liveBusy||!lp.enabled||lp.killSwitch;
  arm.title=lp.killSwitch?'Reset the kill switch before arming':'';
  kill.textContent=lp.killSwitch?'RESET KILL':'KILL LIVE';
  kill.className=`control ${lp.killSwitch?'':'danger'}`;
  kill.disabled=liveBusy||!lp.enabled;
  flat.disabled=liveBusy||!lp.enabled||!lp.openPosition;
  flat.textContent=flattening?'SELLING…':'FLATTEN';
  flat.classList.toggle('hot',Boolean(lp.openPosition)&&!flat.disabled);
  flat.title=lp.openPosition?'One click sells the whole real position at the best bids now. No confirm box.':'No real position open';
  const sides=lp.sides||'Both';
  document.querySelectorAll('#liveSides button').forEach(b=>{
    const on=b.dataset.sides===sides;
    b.classList.toggle('active',on); b.setAttribute('aria-pressed',String(on)); b.disabled=liveBusy;
  });
}
const sidesText=(s)=>s==='Both'?'BOTH SIDES':`${s.toUpperCase()} ONLY`;

function renderRealPositions(xs){
  const el=$('realPositions');
  if(!el)return;
  el.innerHTML=xs.length?xs.slice(0,6).map(p=>`<div class="mini-item"><div><b>${p.outcome||'Position'}</b><span>${p.title||p.slug||''}</span></div><b>${Number.isFinite(p.currentValue)?money(p.currentValue):Number.isFinite(p.size)?p.size.toFixed(2)+' sh':'--'}</b></div>`).join(''):'<div class="empty small">no real positions_</div>';
}
function renderRealActivity(xs){
  const el=$('realActivity'); if(!el)return;
  el.innerHTML=xs.length?xs.slice(0,10).map(a=>`<div class="trade"><div class="trow"><b>${a.type||'ACTIVITY'}</b><b>${a.side||''}</b></div><small>${a.outcome||''} ${Number.isFinite(a.price)?'@ '+cents(a.price):''}</small><small>${a.title||a.slug||''}</small></div>`).join(''):'<div class="empty">no real account activity_</div>';
}
function renderShadowIntents(xs){
  const el=$('shadowIntents'); if(!el)return;
  el.innerHTML=xs.length?xs.slice(0,12).map(x=>`<div class="trade"><div class="trow"><b class="side-${x.side.toLowerCase()}">${x.action.replace('WOULD_','')}</b><b>${x.expectedPrice==null?'--':cents(x.expectedPrice)}</b></div><small>${x.side} · ${x.requestedUsd?money(x.requestedUsd):x.requestedShares?.toFixed(3)+' sh'}</small><small>SHADOW ONLY · no real order sent</small></div>`).join(''):'<div class="empty">no live-shadow intents yet_</div>';
}

function renderLivePosition(p){
  const el=$('livePosition'); if(!el)return;
  if(!p){el.className='empty';el.textContent='no real live position_';return;}
  const spend=Number.isFinite(p.actualSpendUsd)?p.actualSpendUsd:p.requestedStakeUsd;
  const pnl=Number.isFinite(p.currentValueUsd)?p.currentValueUsd-spend:NaN;
  el.className='position-card';
  el.innerHTML=`<div class="pos-head"><b class="side-${p.side.toLowerCase()}">${p.side} REAL</b><small>${p.status}</small></div>
    <div class="big ${pnlClass(pnl)}">${Number.isFinite(pnl)?money(pnl):'--'}</div>
    <div class="position-grid"><span>Entry<b>${cents(p.entryPriceEstimate)}</b></span><span>Bid<b>${cents(p.currentBid)}</b></span><span>Spent<b>${money(spend)}</b></span><span>Value<b>${money(p.currentValueUsd)}</b></span><span>Shares<b>${num(p.actualShares||p.estimatedShares,3)}</b></span><span>Order<b>${p.orderStatus||'--'}</b></span></div>`;
}

function renderPosition(p){
  if(!p){$('position').className='empty';$('position').textContent='no open position_';return;}
  $('position').className='position-card';
  $('position').innerHTML=`<div class="pos-head"><b class="side-${p.side.toLowerCase()}">${p.side}</b><small>${p.status}</small></div>
    <div class="big ${pnlClass(p.unrealizedPnlUsd||0)}">${money(p.unrealizedPnlUsd||0)}</div>
    <div class="position-grid"><span>Entry<b>${cents(p.entryAveragePrice)}</b></span><span>Bid<b>${cents(p.currentBid)}</b></span><span>Stake<b>${money(p.stakeUsd)}</b></span><span>Value<b>${money(p.currentValueUsd)}</b></span><span>Score<b>${num(p.entryScore)}</b></span><span>Safety<b>${Number.isFinite(p.safetyRatio)?p.safetyRatio.toFixed(2)+'x':'--'}</b></span></div>`;
}
function liveTag(t){
  const lp=(snap?.livePilot?.recentPositions||[]).find(p=>p.market===t.market&&p.side===t.side);
  if(lp) return `<small class="${pnlClass(lp.realizedPnlUsd||0)}">LIVE ${lp.realizedPnlUsd==null?lp.status:money(lp.realizedPnlUsd)}</small>`;
  if(t.liveSkipReason) return `<small class="muted">LIVE SKIPPED · ${t.liveSkipReason}</small>`;
  return '';
}
function renderTrades(xs){
  $('trades').innerHTML = xs.length?xs.slice(0,18).map(t=>{
    const verdict=t.exitEvaluation&&t.exitEvaluation!=='HELD_TO_RESOLUTION'&&t.exitEvaluation!=='AWAITING_OFFICIAL_OUTCOME'?`<small class="${t.exitEvaluation==='SAVED_LOSS'?'positive':t.exitEvaluation==='PREMATURE_EXIT'?'negative':''}">${t.exitEvaluation.replaceAll('_',' ')}${Number.isFinite(t.exitVsHoldUsd)?` · vs hold ${money(t.exitVsHoldUsd)}`:''}</small>`:'';
    const pending=t.status==='PENDING_RESOLUTION'?'<small class="muted">waiting for official settlement…</small>':'';
    return `<div class="trade"><div class="trow"><b class="side-${t.side.toLowerCase()}">${t.side}</b><b class="${pnlClass(t.realizedPnlUsd||0)}">${t.realizedPnlUsd==null?t.status:money(t.realizedPnlUsd)}</b></div><div class="trow"><small>${t.market.replace(/^[a-z]+-updown-\d+m-/,'')}</small><small>${cents(t.entryAveragePrice)} → ${t.exitPrice==null?'--':cents(t.exitPrice)}</small></div><small>${t.exitReason||'open/pending'}</small>${pending}${verdict}${liveTag(t)}</div>`;
  }).join(''):'<div class="empty">no trades yet_</div>';
}
function renderCounters(obj){
  const rows=Object.entries(obj).sort((a,b)=>b[1]-a[1]).slice(0,22);
  $('counters').innerHTML=rows.length?rows.map(([k,v])=>`<div class="counter"><span>${k}</span><b>${v}</b></div>`).join(''):'<div class="empty">no counters yet_</div>';
}
function renderLog(xs){
  const head='<div class="log-row head"><span>TIME</span><span>T-REM</span><span>SIDE</span><span>PX</span><span>ACTION</span><span>REASON</span></div>';
  $('decisionLog').innerHTML=head+xs.slice(0,80).map(r=>{const cls=r.action?.includes('BUY')?'buy':r.action?.includes('EXIT')?'exit':'skip';return `<div class="log-row"><span>${fmtTime(r.ts)}</span><span>${Number.isFinite(r.remaining)?Math.round(r.remaining)+'s':'-'}</span><span>${r.side||'-'}</span><span>${cents(r.ask)}</span><span class="${cls}">${r.action}</span><span>${r.reason}</span></div>`}).join('');
}

function drawChart(){
  if(!snap)return; const canvas=$('chart'); const rect=canvas.getBoundingClientRect(); const dpr=window.devicePixelRatio||1; canvas.width=Math.max(300,Math.floor(rect.width*dpr)); canvas.height=Math.max(220,Math.floor(rect.height*dpr)); const ctx=canvas.getContext('2d'); ctx.scale(dpr,dpr); const w=rect.width,h=rect.height;
  ctx.clearRect(0,0,w,h); ctx.fillStyle='#080c10'; ctx.fillRect(0,0,w,h);
  ctx.font='11px ui-monospace,Consolas,monospace'; ctx.textBaseline='middle';
  // One market, start to end, like Polymarket: the thick line is the 60 s average that decides the result,
  // the thin line is the live ETH price, the dashed line is the price to beat.
  const GREEN='#46d98b', RED='#ff6573', m=snap.market||{}, strike=snap.openTwap, now=Date.parse(snap.now)||Date.now();
  let t0=(m.startSec||0)*1000, t1=(m.endSec||0)*1000;
  const all=[...(snap.rawSeries||[]),...(snap.twapSeries||[])];
  if(!(t1>t0)){ if(!all.length)return; t0=Math.min(...all.map(p=>p.tsMs)); t1=Math.max(...all.map(p=>p.tsMs)); }
  const inMarket=p=>p.tsMs>=t0&&p.tsMs<=t1+1000;
  const live=(snap.rawSeries||[]).filter(inMarket), avg=(snap.twapSeries||[]).filter(inMarket);
  const vals=[...live,...avg].map(p=>p.value); if(Number.isFinite(strike)) vals.push(strike);
  if(!vals.length){ctx.fillStyle='#6b7480';ctx.fillText('waiting for prices…',16,24);return;}
  let lo=Math.min(...vals), hi=Math.max(...vals);
  if(hi-lo<2){const c=(hi+lo)/2;lo=c-1;hi=c+1;} // at least $2 tall, so tiny wiggles don't look like crashes
  const pad=(hi-lo)*.12; lo-=pad; hi+=pad;
  const L=8, RM=86, T=24, B=22, pr=w-RM, pb=h-B;
  const x=t=>L+(Math.min(Math.max(t,t0),t1)-t0)/(t1-t0)*(pr-L), y=v=>T+(hi-v)/(hi-lo)*(pb-T);
  const above=v=>!Number.isFinite(strike)||v>=strike;
  // Up zone above the price to beat, Down zone below.
  if(Number.isFinite(strike)){
    const ys=Math.max(T,Math.min(pb,y(strike)));
    ctx.fillStyle='rgba(70,217,139,.07)';ctx.fillRect(L,T,pr-L,ys-T);
    ctx.fillStyle='rgba(255,101,115,.07)';ctx.fillRect(L,ys,pr-L,pb-ys);
    ctx.fillStyle='rgba(70,217,139,.6)';ctx.fillText('▲ UP wins if it ends above',L+6,T+10);
    ctx.fillStyle='rgba(255,101,115,.6)';ctx.fillText('▼ DOWN wins if it ends below',L+6,pb-10);
  }
  // When the bot is allowed to buy (from the strategy's entry window, e.g. "T-110 to T-12").
  const ew=/T-(\d+)\D+T-(\d+)/.exec(snap.strategy?.entryWindow||'');
  if(ew){const a=x(t1-Number(ew[1])*1000), b=x(t1-Number(ew[2])*1000);ctx.fillStyle='rgba(230,184,92,.06)';ctx.fillRect(a,T,b-a,pb-T);ctx.fillStyle='rgba(230,184,92,.55)';ctx.textAlign='center';ctx.fillText('bot buys here',(a+b)/2,T+10);ctx.textAlign='left';}
  // Price grid with labels on the right.
  const raw=(hi-lo)/5, mag=10**Math.floor(Math.log10(raw)), step=[1,2,2.5,5,10].map(k=>k*mag).find(s=>s>=raw);
  ctx.lineWidth=1; const tagYs=[strike,avg[avg.length-1]?.value].filter(Number.isFinite).map(y);
  for(let v=Math.ceil(lo/step)*step;v<=hi;v+=step){const yy=Math.round(y(v))+.5;ctx.strokeStyle='#18212a';ctx.beginPath();ctx.moveTo(L,yy);ctx.lineTo(pr,yy);ctx.stroke();if(tagYs.some(t=>Math.abs(t-yy)<14))continue;ctx.fillStyle='#6b7480';ctx.fillText(`$${v.toFixed(step<1?2:0)}`,pr+8,yy);}
  // Minute marks along the bottom (your clock).
  ctx.textAlign='center';
  for(let t=t0;t<=t1;t+=60000){const xx=Math.round(x(t))+.5;ctx.strokeStyle='#141b22';ctx.beginPath();ctx.moveTo(xx,T);ctx.lineTo(xx,pb);ctx.stroke();ctx.fillStyle='#6b7480';ctx.textAlign=t===t0?'left':t+60000>t1?'right':'center';ctx.fillText(new Date(t).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',hour12:false}),xx,pb+12);}
  ctx.textAlign='left';
  if(now>t0&&now<t1){const xx=Math.round(x(now))+.5;ctx.strokeStyle='#3a4552';ctx.setLineDash([2,4]);ctx.beginPath();ctx.moveTo(xx,T);ctx.lineTo(xx,pb);ctx.stroke();ctx.setLineDash([]);}
  // Price to beat.
  if(Number.isFinite(strike)){const yy=Math.round(y(strike))+.5;ctx.strokeStyle='#aab4c0';ctx.setLineDash([6,5]);ctx.beginPath();ctx.moveTo(L,yy);ctx.lineTo(pr,yy);ctx.stroke();ctx.setLineDash([]);}
  // Lines break at feed gaps instead of drawing a straight jump across them.
  const segs=arr=>{const out=[];let cur=[];for(const p of arr){if(cur.length&&p.tsMs-cur[cur.length-1].tsMs>5000){out.push(cur);cur=[];}cur.push(p);}if(cur.length)out.push(cur);return out;};
  ctx.lineJoin='round';
  ctx.strokeStyle='rgba(143,180,255,.55)';ctx.lineWidth=1.2;
  for(const s of segs(live)){if(s.length<2)continue;ctx.beginPath();s.forEach((p,i)=>i?ctx.lineTo(x(p.tsMs),y(p.value)):ctx.moveTo(x(p.tsMs),y(p.value)));ctx.stroke();}
  ctx.lineWidth=2.6;
  for(const s of segs(avg)) for(let i=1;i<s.length;i++){ctx.strokeStyle=above(s[i].value)?GREEN:RED;ctx.beginPath();ctx.moveTo(x(s[i-1].tsMs),y(s[i-1].value));ctx.lineTo(x(s[i].tsMs),y(s[i].value));ctx.stroke();}
  // Where the bot bought in this market (paper and real).
  const marks=[[snap.openPosition,'PAPER'],[snap.livePilot?.openPosition,'REAL']].filter(([p])=>p&&Date.parse(p.openedAt)>=t0&&Date.parse(p.openedAt)<=t1);
  for(const [p,who] of marks){const t=Date.parse(p.openedAt), near=avg.reduce((b,q)=>Math.abs(q.tsMs-t)<Math.abs((b?.tsMs??Infinity)-t)?q:b,undefined);if(!near)continue;
    const xx=x(t),yy=y(near.value),c=p.side==='Up'?GREEN:RED;ctx.fillStyle=c;ctx.beginPath();if(p.side==='Up'){ctx.moveTo(xx,yy-12);ctx.lineTo(xx-6,yy-3);ctx.lineTo(xx+6,yy-3);}else{ctx.moveTo(xx,yy+12);ctx.lineTo(xx-6,yy+3);ctx.lineTo(xx+6,yy+3);}ctx.fill();
    const px=p.entryAveragePrice??p.entryPriceEstimate; ctx.fillText(`${who} BUY ${p.side}${Number.isFinite(px)?` ${Math.round(px*100)}c`:''}`,xx+8,p.side==='Up'?yy-14:yy+14);}
  // Value tags on the right axis: price to beat, and the 60 s average now.
  const tag=(v,bg,fg,label)=>{const yy=Math.max(T+8,Math.min(pb-8,y(v)));ctx.fillStyle=bg;ctx.fillRect(pr+2,yy-9,RM-4,18);ctx.fillStyle=fg;ctx.fillText(`${label}${v.toFixed(2)}`,pr+6,yy);};
  if(Number.isFinite(strike)) tag(strike,'#2a313a','#d5dce4','');
  const last=avg[avg.length-1]; if(last){const c=above(last.value)?GREEN:RED;ctx.fillStyle=c;ctx.beginPath();ctx.arc(x(last.tsMs),y(last.value),4,0,7);ctx.fill();tag(last.value,c,'#06110b','');}
  // Legend.
  ctx.lineWidth=2.6;ctx.strokeStyle=GREEN;ctx.beginPath();ctx.moveTo(L+4,11);ctx.lineTo(L+22,11);ctx.stroke();ctx.fillStyle='#c9d1da';ctx.fillText('60s average — decides the result',L+28,11);
  ctx.lineWidth=1.2;ctx.strokeStyle='rgba(143,180,255,.8)';ctx.beginPath();ctx.moveTo(L+262,11);ctx.lineTo(L+280,11);ctx.stroke();ctx.fillText('live ETH price',L+286,11);
  ctx.strokeStyle='#aab4c0';ctx.setLineDash([6,5]);ctx.beginPath();ctx.moveTo(L+400,11);ctx.lineTo(L+418,11);ctx.stroke();ctx.setLineDash([]);ctx.fillText('price to beat',L+424,11);
}

// ---- MARKET WATCH: top bar, warning box and panel. News and AI text come from outside, so all of it is escaped. ----
function esc(s){ return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
const eatHM=(t)=>new Date((typeof t==='number'?t:Date.parse(t))+3*3600e3).toISOString().slice(11,16);
const LV_ICON={GREEN:'🟢',AMBER:'🟠',RED:'🔴'};
const kv={get(k){try{return localStorage.getItem(k)||'';}catch{return '';}},set(k,v){try{localStorage.setItem(k,v);}catch{}}};
let watchSeen=kv.get('sammyWatchSeen'), watchTickerHtml='', watchSig='', watchNotified='', watchFlash=false, watchBusy=false, watchManual=false, audioCtx=null;
// Browsers only allow sound after the page has been clicked once.
document.addEventListener('pointerdown',()=>{ try{ audioCtx=audioCtx||new (window.AudioContext||window.webkitAudioContext)(); if(audioCtx.state==='suspended') audioCtx.resume(); }catch{} });
function watchBeep(level){
  try{
    if(!audioCtx) return;
    for(let i=0;i<(level==='RED'?3:1);i++){
      const o=audioCtx.createOscillator(), g=audioCtx.createGain(); o.type='square'; o.frequency.value=level==='RED'?880:620; g.gain.value=0.05;
      o.connect(g); g.connect(audioCtx.destination); const t=audioCtx.currentTime+i*0.3; o.start(t); o.stop(t+0.18);
    }
  }catch{}
}
function watchNotify(mw){
  try{
    if(!('Notification' in window)||Notification.permission!=='granted'||watchNotified===mw.key) return;
    watchNotified=mw.key;
    new Notification(`SAMMY: market ${mw.level}`,{body:(mw.reasons||[]).slice(0,3).map(r=>r.text).join('\n')||'Market warning',tag:'sammy-watch',requireInteraction:mw.level==='RED'});
  }catch{}
}
// The tab title flashes while a warning is unread, so it is noticed even with the tab in the background.
setInterval(()=>{
  const mw=snap?.marketWatch, lvl=mw?.enabled?mw.level:'GREEN';
  watchFlash=!watchFlash;
  document.title=lvl!=='GREEN'&&mw.key!==watchSeen&&watchFlash?`⚠ ${lvl} MARKET ⚠`:`${lvl!=='GREEN'?LV_ICON[lvl]+' ':''}${baseTitle}`;
},1000);
function hideWatchPop(){ $('watchPop').hidden=true; $('watchDim').hidden=true; watchManual=false; }
function watchMarkSeen(){ const mw=snap?.marketWatch; if(mw){ watchSeen=mw.key; kv.set('sammyWatchSeen',mw.key); } hideWatchPop(); watchSig=''; }

function renderWatch(mw,lp){
  const bar=$('watchBar'), panel=$('watchPanel');
  if(!mw||!mw.enabled){ bar.hidden=true; panel.hidden=true; hideWatchPop(); return; }
  bar.hidden=false; panel.hidden=false;
  const lvl=mw.level||'GREEN', now=Date.now();
  bar.className=`watch-bar lvl-${lvl}`;
  $('watchLevelText').textContent=lvl;
  const items=[];
  if(lvl==='GREEN') items.push('Calm: no warning signs right now');
  else for(const r of mw.reasons||[]) items.push(`${r.level==='RED'?'🔴':'🟠'} ${r.text}`);
  if(mw.calmingUntil&&lvl!=='GREEN') items.push(`calming down: GREEN about ${eatHM(mw.calmingUntil)} if it stays calm`);
  if(mw.brief) items.push(`📰 ${mw.brief.title} (AI ${eatHM(mw.brief.at)})`);
  const nextEv=(mw.events||[]).find(e=>e.atMs>now); if(nextEv) items.push(`🗓 ${nextEv.when} ${nextEv.title}${nextEv.inWindow?` · in your ${nextEv.inWindow} window`:''}`);
  if(mw.suggestion&&lvl!=='GREEN') items.push(`👉 ${mw.suggestion}`);
  const one=items.map(esc).join('<i class="sep">◆</i>');
  const html=lvl==='GREEN'?`<span>${one}</span>`:`<span>${one}</span><span aria-hidden="true">${one}</span>`;
  if(html!==watchTickerHtml){
    watchTickerHtml=html; const t=$('watchTicker'); t.innerHTML=html;
    t.classList.toggle('moving',lvl!=='GREEN');
    t.style.setProperty('--dur',`${Math.max(25,Math.round(items.join(' ').length*0.22))}s`);
  }
  // Panel and box only when something changed: snapshots arrive several times a second.
  const sig=[mw.updatedAt,mw.key,mw.llm?.inFlight,mw.llm?.lastError,lp?.armed,lp?.killSwitch,lp?.sides,Boolean(lp?.openPosition),watchSeen,watchManual].join('|');
  if(sig===watchSig) return;
  watchSig=sig;
  renderWatchPanel(mw);
  if(watchManual){ fillWatchPop(mw,lp); return; }
  if(lvl==='GREEN'||mw.key===watchSeen){ hideWatchPop(); return; }
  const wasHidden=$('watchPop').hidden;
  fillWatchPop(mw,lp);
  if(wasHidden){ $('watchPop').hidden=false; $('watchDim').hidden=false; watchBeep(lvl); watchNotify(mw); }
}

function fillWatchPop(mw,lp){
  const lvl=mw.level;
  $('watchPop').className=`watch-pop ${lvl}`; $('watchDim').className=`watch-dim ${lvl}`;
  $('watchPopTitle').textContent=lvl==='RED'?'⚠ MARKET WARNING: RED':lvl==='AMBER'?'⚠ MARKET CAUTION: AMBER':'MARKET: GREEN (calm)';
  $('watchPopReasons').innerHTML=(mw.reasons||[]).map(r=>`<li class="${r.level==='RED'?'negative':'warn-text'}">${esc(r.text)}</li>`).join('')||'<li class="positive">No warning signs right now.</li>';
  const b=mw.brief;
  $('watchPopBrief').innerHTML=b?`<b>📰 ${esc(b.title)}</b><br>${esc(b.summary)}<br><small class="muted">AI brief ${eatHM(b.at)} EAT · risk ${esc(b.risk)}</small>`:'';
  $('watchPopBrief').hidden=!b;
  const evs=(mw.events||[]).filter(e=>e.atMs>Date.now()||e.active).slice(0,3);
  setKV($('watchPopEvents'),evs.map(e=>[esc(e.when),`${esc(e.title)}${e.active?' · NOW':e.inWindow?` · in your ${esc(e.inWindow)} window`:''}`,e.active?'negative':e.inWindow?'warn-text':'']));
  $('watchPopEvents').hidden=!evs.length;
  const live=lp?.enabled?`Live is ${lp.killSwitch?'KILLED':lp.armed?'ARMED':'DISARMED'} · ${!lp.sides||lp.sides==='Both'?'both sides':lp.sides+' only'}`:'';
  $('watchPopSuggest').innerHTML=[mw.suggestion&&lvl!=='GREEN'?`👉 ${esc(mw.suggestion)}`:'',live?`<span class="muted">${esc(live)}</span>`:''].filter(Boolean).join('<br>');
  const acts=[];
  if(lp?.enabled){
    const cur=lp.sides||'Both', bad=mw.badSides||[];
    for(const s of ['Down','Up','Both']) if(s!==cur&&!(s==='Both'?bad.length:bad.includes(s))) acts.push(`<button type="button" class="control" data-watch-side="${s}">LIVE: ${s==='Both'?'BOTH SIDES':s.toUpperCase()+' ONLY'}</button>`);
    if(lp.openPosition) acts.push('<button type="button" class="control hot" data-watch-act="flatten">FLATTEN NOW</button>');
    if(lp.armed&&!lp.killSwitch) acts.push('<button type="button" class="control danger" data-watch-act="disarm">DISARM LIVE</button>');
  }
  acts.push(`<button type="button" class="control arm" data-watch-act="seen">${watchManual?'CLOSE':'I\'VE SEEN IT'}</button>`);
  $('watchPopActions').innerHTML=acts.join('');
}

function renderWatchPanel(mw){
  const lvl=mw.level, m=mw.mood||{}, f=mw.form, lim=mw.limits||{jumpy:[1.6,2.5],move1h:[1.2,2.5],btc1h:[1.5,2.5]}, llm=mw.llm||{};
  $('watchPill').textContent=lvl; $('watchPill').className=`watch-pill lvl-${lvl}`;
  $('watchSince').textContent=`since ${eatHM(mw.since)} EAT${mw.calmingUntil&&lvl!=='GREEN'?` · calming, GREEN about ${eatHM(mw.calmingUntil)}`:''}`;
  $('watchReasons').innerHTML=(mw.reasons||[]).length
    ?mw.reasons.map(r=>`<div class="watch-reason ${r.level}">${r.level==='RED'?'🔴':'🟠'} ${esc(r.text)}</div>`).join('')+(mw.suggestion&&lvl!=='GREEN'?`<div class="watch-reason tip">👉 ${esc(mw.suggestion)}</div>`:'')
    :'<div class="watch-reason ok">🟢 No warning signs: prices, calendar, news and recent results all look normal.</div>';
  const lvlCls=(v,[a,r])=>!Number.isFinite(v)?'':Math.abs(v)>=r?'negative':Math.abs(v)>=a?'warn-text':'positive';
  const pctTxt=(v,d=2)=>Number.isFinite(v)?`${v>=0?'+':''}${v.toFixed(d)}%`:'--';
  const snapTxt=(c)=>c&&c.n?`${c.lost}/${c.n}`:'--';
  const formRow=(s)=>{ const c=f?.[s]; const bad=c&&c.n>=8&&c.lost>=3&&c.lost/c.n>=0.2; return [`${s} results (paper)`,c&&c.n?`lost ${c.lost} of last ${c.n}`:'--',bad?'negative':c?.n?'positive':'']; };
  const snapBad=(c)=>c&&c.n>=15&&c.lost/c.n>=0.2;
  setKV($('watchMood'),!Number.isFinite(m.ethPrice)?[['ETH data',esc(m.error||'loading…'),'negative']]:[
    ['ETH',`$${m.ethPrice.toFixed(2)}`],
    ['Last hour',pctTxt(m.move1hPct),lvlCls(m.move1hPct,lim.move1h)],
    ['Last 4 hours',pctTxt(m.move4hPct,1)],
    ['5-min swings',Number.isFinite(m.jumpiness)?`${m.jumpiness.toFixed(1)}× normal`:'--',Number.isFinite(m.jumpiness)?(m.jumpiness>=lim.jumpy[1]?'negative':m.jumpiness>=lim.jumpy[0]?'warn-text':'positive'):''],
    ['Bitcoin last hour',pctTxt(m.btcMove1hPct),lvlCls(m.btcMove1hPct,lim.btc1h)],
    ['Last-minute reversals (6h)',`rises ${snapTxt(m.snapUp)} · drops ${snapTxt(m.snapDown)}`,snapBad(m.snapUp)||snapBad(m.snapDown)?'warn-text':''],
    formRow('Up'), formRow('Down'),
    ['Live today',f?`${f.liveTradesToday} trades, ${f.liveLossesToday} lost`:'--',f?.liveLossesToday>=2?'warn-text':''],
    ...(m.error?[['Data',esc(m.error),'negative']]:[]),
  ]);
  const b=mw.brief;
  $('watchBrief').innerHTML=(b
    ?`<div class="watch-risk risk-${esc(b.risk)}">RISK ${esc(b.risk).toUpperCase()}</div><b>${esc(b.title)}</b><p>${esc(b.summary)}</p>${(b.watch||[]).length?`<ul>${b.watch.map(w=>`<li>${esc(w)}</li>`).join('')}</ul>`:''}<small class="muted">${eatHM(b.at)} EAT · ${esc(b.model)}${b.webSearch?' · web search':''} · ${llm.callsToday||0}/${llm.maxPerDay||0} today</small>`
    :`<p class="muted">${llm.enabled?'No AI brief yet. The first one runs within a minute or two.':'AI news reader is off: set MARKET_WATCH_LLM=true and OPENAI_API_KEY in .env.'}</p>`)
    +(llm.lastError?`<small class="negative">Last AI error: ${esc(llm.lastError)}</small>`:'');
  $('watchRefreshBtn').textContent=llm.inFlight?'UPDATING…':'REFRESH NEWS';
  $('watchRefreshBtn').disabled=!llm.enabled||llm.inFlight||watchBusy;
  const evs=mw.events||[];
  $('watchEvents').innerHTML=evs.length
    ?evs.map(e=>`<div class="watch-item${e.active?' active':''}"><b>${esc(e.when)}</b> ${esc(e.title)}${e.active?' <span class="tag red">NOW</span>':e.inWindow?` <span class="tag">IN ${esc(e.inWindow)}</span>`:''}</div>`).join('')
    :'<div class="muted">No high-impact US events in the next 48 hours (this week\'s calendar).</div>';
  const hs=mw.headlines||[];
  $('watchHeadlines').innerHTML=hs.length
    ?hs.map(h=>`<div class="watch-item">${h.flagged?'⚡ ':''}<small class="muted">${eatHM(h.atMs)} ${esc(h.source)}</small> ${h.url?`<a href="${esc(h.url)}" target="_blank" rel="noopener noreferrer">${esc(h.title)}</a>`:esc(h.title)}</div>`).join('')
    :'<div class="muted">No headlines yet.</div>';
}

$('watchPopActions').addEventListener('click',async(e)=>{
  const btn=e.target.closest('button'); if(!btn) return;
  const act=btn.dataset.watchAct, side=btn.dataset.watchSide;
  if(act==='seen') return watchMarkSeen();
  if(act==='flatten') return $('flattenLiveBtn').click();
  if(act==='disarm'){ await liveControl('/api/live/disarm'); return watchMarkSeen(); }
  if(side&&!liveBusy){
    liveBusy=true; const box=$('liveControlMsg'); box.textContent='saving live side...'; box.className='control-msg';
    try{
      const r=await fetch('/api/live/sides',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sides:side})}); const j=await r.json();
      box.textContent=j.message; box.className=`control-msg ${j.ok?'positive':'negative'}`;
      if(j.ok) watchMarkSeen();
    }catch(err){ box.textContent=`Live side not saved: ${err}`; box.className='control-msg negative'; }
    finally{ liveBusy=false; fetch('/api/snapshot').then(r=>r.json()).then(update).catch(()=>{}); }
  }
});
$('watchBadge').addEventListener('click',()=>{ const mw=snap?.marketWatch; if(!mw) return; watchManual=true; fillWatchPop(mw,snap.livePilot); $('watchPop').hidden=false; $('watchDim').hidden=false; });
$('watchDetailsBtn').addEventListener('click',()=>$('watchPanel').scrollIntoView({behavior:'smooth',block:'start'}));
document.addEventListener('keydown',(e)=>{ if(e.key==='Escape'&&!$('watchPop').hidden) watchMarkSeen(); });
$('watchRefreshBtn').addEventListener('click',async()=>{
  if(watchBusy) return; watchBusy=true; const box=$('liveControlMsg');
  try{
    const r=await fetch('/api/watch/refresh',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}); const j=await r.json();
    box.textContent=j.message; box.className=`control-msg ${j.ok?'positive':'negative'}`;
  }catch(err){ box.textContent=String(err); box.className='control-msg negative'; }
  finally{ watchBusy=false; watchSig=''; }
});
function renderNotifyBtn(){
  const b=$('watchNotifyBtn');
  if(!('Notification' in window)){ b.hidden=true; return; }
  b.textContent=Notification.permission==='granted'?'DESKTOP ALERTS ON':Notification.permission==='denied'?'DESKTOP ALERTS BLOCKED':'DESKTOP ALERTS';
  b.disabled=Notification.permission!=='default';
}
$('watchNotifyBtn').addEventListener('click',async()=>{ try{ await Notification.requestPermission(); }catch{} renderNotifyBtn(); });
renderNotifyBtn();

$('pauseBtn').addEventListener('click',async()=>{await fetch(snap?.paused?'/api/control/resume':'/api/control/pause',{method:'POST'});});
$('paperPauseBtn').addEventListener('click',async()=>{await fetch(snap?.paperPaused?'/api/control/paper-resume':'/api/control/paper-pause',{method:'POST'});});
// Resolves true only on the confirm button. Cancel has focus, so Enter/Escape/backdrop all cancel.
function confirmModal({title, body, facts=[], confirmLabel, tone=''}){
  return new Promise(resolve=>{
    const m=$('confirmModal'), ok=$('modalConfirm'), cancel=$('modalCancel');
    $('modalTitle').textContent=title;
    $('modalBody').textContent=body;
    setKV($('modalFacts'), facts);
    $('modalFacts').hidden=!facts.length;
    ok.textContent=confirmLabel;
    ok.className=`control ${tone}`;
    m.dataset.tone=tone;
    m.hidden=false;
    cancel.focus();
    const onKey=(e)=>{ if(e.key==='Escape') done(false); };
    function done(v){
      m.hidden=true; ok.onclick=cancel.onclick=m.onclick=null;
      document.removeEventListener('keydown',onKey);
      resolve(v);
    }
    ok.onclick=()=>done(true);
    cancel.onclick=()=>done(false);
    m.onclick=(e)=>{ if(e.target===m) done(false); };
    document.addEventListener('keydown',onKey);
  });
}

async function liveControl(path, modal){
  if(liveBusy) return;
  if(modal&&!(await confirmModal(modal))) return;
  liveBusy=true; renderLiveButtons(snap?.livePilot||{});
  const box=$('liveControlMsg'); box.textContent='working...'; box.className='control-msg';
  try{
    const r=await fetch(path,{method:'POST'}); const j=await r.json();
    box.textContent=j.message||JSON.stringify(j); box.className=`control-msg ${j.ok?'positive':'negative'}`;
  }catch(e){box.textContent=String(e);box.className='control-msg negative';}
  finally{
    liveBusy=false;
    fetch('/api/snapshot').then(r=>r.json()).then(update).catch(()=>renderLiveButtons(snap?.livePilot||{}));
  }
}

// SETTINGS panel: edits the running bot through /api/settings (applied immediately, saved to .env).
const BEST_SLOTS=['11:00-11:30','12:20-12:50','13:20-14:00','21:00-21:30','22:00-22:30','22:30-23:00'];
let settingsData=null;
function setSlotsEnabled(on){
  $('slotGrid').classList.toggle('disabled',!on);
  document.querySelectorAll('#slotGrid input, .slot-presets button').forEach(el=>{el.disabled=!on;});
}
function readSettingsForm(){
  const anyTime=$('setAnyTime').checked;
  return {
    liveStakeUsd:Number($('setLiveStake').value), liveMaxDailyLossUsd:Number($('setLiveCap').value),
    livePilotMaxTrades:Number($('setPilotCap').value), paperStakeUsd:Number($('setPaperStake').value),
    holdToSettlement:$('setHold').checked,
    liveSkipDays:[...document.querySelectorAll('#dayGrid input:checked')].map(i=>i.dataset.day),
    liveWindows:anyTime?[]:[...document.querySelectorAll('#slotGrid input:checked')].map(i=>i.dataset.slot),
  };
}
function showSettingsError(msg){ const e=$('settingsError'); e.textContent=msg||''; e.hidden=!msg; }
async function openSettings(keepValues){
  showSettingsError('');
  if(!keepValues){
    try{ settingsData=await (await fetch('/api/settings',{cache:'no-store'})).json(); }
    catch(e){ const box=$('liveControlMsg'); box.textContent=`Could not load settings: ${e}`; box.className='control-msg negative'; return; }
    const s=settingsData;
    $('setLiveStake').value=s.liveStakeUsd; $('setLiveCap').value=s.liveMaxDailyLossUsd;
    $('setPilotCap').value=s.livePilotMaxTrades; $('setPaperStake').value=s.paperStakeUsd;
    $('setPilotUsed').textContent=`(${s.pilotTradesUsed} used)`;
    $('setHold').checked=s.holdToSettlement; $('setAnyTime').checked=s.anyTime;
    $('slotGrid').innerHTML=s.slots.map(x=>`<label class="slot-chip ${x.note==='best'?'best':''}"><input type="checkbox" data-slot="${x.label}" ${x.selected?'checked':''}><span>${x.label}</span><small>${x.note}</small></label>`).join('');
    setSlotsEnabled(!s.anyTime);
    $('dayGrid').innerHTML=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(d=>`<label class="slot-chip day-chip"><input type="checkbox" data-day="${d}" ${s.skipDays.includes(d)?'checked':''}><span>${d}</span></label>`).join('');
  }
  $('settingsModal').hidden=false;
  $('setLiveStake').focus();
}
function closeSettings(){ $('settingsModal').hidden=true; }
function settingsChanges(next){
  const s=settingsData, out=[];
  const was=s.anyTime?'any time':s.slots.filter(x=>x.selected).map(x=>x.label).join(', ');
  const now=next.liveWindows.length?next.liveWindows.join(', '):'any time';
  if(next.liveStakeUsd!==s.liveStakeUsd) out.push(['Live stake',`${money(s.liveStakeUsd)} → ${money(next.liveStakeUsd)}`]);
  if(next.liveMaxDailyLossUsd!==s.liveMaxDailyLossUsd) out.push(['Live daily loss cap',`${money(s.liveMaxDailyLossUsd)} → ${money(next.liveMaxDailyLossUsd)}`]);
  if(next.livePilotMaxTrades!==s.livePilotMaxTrades) out.push(['Pilot trade cap',`${s.livePilotMaxTrades} → ${next.livePilotMaxTrades}`]);
  if(next.paperStakeUsd!==s.paperStakeUsd) out.push(['Paper stake',`${money(s.paperStakeUsd)} → ${money(next.paperStakeUsd)}`]);
  if(next.holdToSettlement!==s.holdToSettlement) out.push(['Hold to settlement',`${s.holdToSettlement?'on':'off'} → ${next.holdToSettlement?'on':'off'}`]);
  if(now!==was) out.push(['Live hours',now]);
  const skipWas=s.skipDays.join(', ')||'none', skipNow=next.liveSkipDays.join(', ')||'none';
  if(skipNow!==skipWas) out.push(['No live trading on',skipNow]);
  return out;
}
$('settingsBtn').addEventListener('click',()=>openSettings(false));
$('settingsCancel').addEventListener('click',closeSettings);
$('settingsModal').addEventListener('click',(e)=>{ if(e.target===$('settingsModal')) closeSettings(); });
$('settingsModal').addEventListener('keydown',(e)=>{ if(e.key==='Escape') closeSettings(); });
$('setAnyTime').addEventListener('change',(e)=>setSlotsEnabled(!e.target.checked));
document.querySelectorAll('.slot-presets button').forEach(b=>b.addEventListener('click',()=>{
  document.querySelectorAll('#slotGrid input').forEach(i=>{ i.checked=b.dataset.preset==='best'&&BEST_SLOTS.includes(i.dataset.slot); });
}));
$('settingsForm').addEventListener('submit',async(e)=>{
  e.preventDefault();
  const next=readSettingsForm();
  for(const [k,label] of [['liveStakeUsd','Live stake'],['liveMaxDailyLossUsd','Live daily loss cap'],['livePilotMaxTrades','Pilot trade cap'],['paperStakeUsd','Paper stake']])
    if(!Number.isFinite(next[k])||next[k]<1) return showSettingsError(`${label} must be at least 1`);
  if(!$('setAnyTime').checked&&!next.liveWindows.length) return showSettingsError('Select at least one time slot, or tick "Any time".');
  const changes=settingsChanges(next);
  if(!changes.length){ closeSettings(); const box=$('liveControlMsg'); box.textContent='Settings unchanged'; box.className='control-msg'; return; }
  closeSettings();
  const ok=await confirmModal({ title:'APPLY SETTINGS', tone:'warn', confirmLabel:'APPLY', facts:changes,
    body:'These take effect immediately on the running bot and are saved to .env. Stops are kept at 60% of each stake.' });
  if(!ok) return openSettings(true);
  const box=$('liveControlMsg'); box.textContent='saving settings...'; box.className='control-msg';
  try{
    const r=await fetch('/api/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(next)}); const j=await r.json();
    if(!j.ok){ box.textContent=''; box.className='control-msg'; await openSettings(true); return showSettingsError(j.message); }
    box.textContent=j.message; box.className='control-msg positive';
    fetch('/api/snapshot').then(r=>r.json()).then(update).catch(()=>{});
  }catch(err){ box.textContent=`Settings not saved: ${err}`; box.className='control-msg negative'; }
});

// LIVE SIDE toggle: which side live may buy (Both / Up / Down). Paper always trades both.
document.querySelectorAll('#liveSides button').forEach(b=>b.addEventListener('click',async()=>{
  const next=b.dataset.sides, cur=snap?.livePilot?.sides||'Both';
  if(next===cur||liveBusy) return;
  const other=next==='Up'?'Down':'Up';
  const ok=await confirmModal({ title:'LIVE SIDE', tone:'warn', confirmLabel:`SET ${sidesText(next)}`,
    body:next==='Both'?'Live may buy both Up and Down again.':`Live will only buy ${next}. ${other} setups keep trading on paper, so you can see when they recover.`,
    facts:[['Live side',`${sidesText(cur)} → ${sidesText(next)}`],['Paper','both sides (unchanged)'],['Takes effect','now · saved across restarts']] });
  if(!ok) return;
  liveBusy=true; renderLiveButtons(snap?.livePilot||{});
  const box=$('liveControlMsg'); box.textContent='saving live side...'; box.className='control-msg';
  try{
    const r=await fetch('/api/live/sides',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sides:next})}); const j=await r.json();
    box.textContent=j.message; box.className=`control-msg ${j.ok?'positive':'negative'}`;
  }catch(err){ box.textContent=`Live side not saved: ${err}`; box.className='control-msg negative'; }
  finally{
    liveBusy=false;
    fetch('/api/snapshot').then(r=>r.json()).then(update).catch(()=>renderLiveButtons(snap?.livePilot||{}));
  }
}));

$('armToggleBtn').addEventListener('click',()=>{
  const lp=snap?.livePilot||{}, ra=snap?.realAccount||{};
  if(lp.armed) return liveControl('/api/live/disarm');
  liveControl('/api/live/arm',{
    title:'ARM REAL TRADING', tone:'arm', confirmLabel:'ARM LIVE',
    body:'SAMMY may place real-money orders on the next setup that passes the live firewall.',
    facts:[
      ['Stake per trade',money(lp.stakeUsd)],
      ['Live side',sidesText(lp.sides||'Both'),lp.sides==='Up'?'side-up':lp.sides==='Down'?'side-down':''],
      ['Daily loss cap',money(lp.maxDailyLossUsd)],
      ['Loss room today',money(lp.dailyLossRemainingUsd)],
      ['Wallet cash',money(ra.cashBalanceUsd)],
      ['Pilot trades used',`${lp.startedPilotTrades||0} / ${lp.maxPilotTrades||0}`],
      ['SDK',lp.sdkConnected?'connected':'offline',lp.sdkConnected?'positive':'negative'],
    ],
  });
});
$('killToggleBtn').addEventListener('click',()=>{
  const lp=snap?.livePilot||{};
  if(lp.killSwitch) return liveControl('/api/live/reset-kill',{
    title:'RESET KILL SWITCH', confirmLabel:'RESET KILL',
    body:'Clears the kill switch. Live stays DISARMED until you press ARM LIVE.',
  });
  liveControl('/api/live/kill',{
    title:'KILL LIVE TRADING', tone:'danger', confirmLabel:'KILL LIVE',
    body:'Blocks all new real entries until you reset it. An open position is still managed and can still exit.',
  });
});
// FLATTEN is instant on purpose: no confirm box, because a collapsing price can lose most of its value in seconds.
$('flattenLiveBtn').addEventListener('click',async()=>{
  if(!snap?.livePilot?.openPosition||liveBusy) return;
  flattening=true;
  try{ await liveControl('/api/live/flatten'); } finally{ flattening=false; renderLiveButtons(snap?.livePilot||{}); }
});
window.addEventListener('resize',drawChart);
if(new URLSearchParams(location.search).get('demo')==='1'){
  const now=Date.now();
  const rawSeries=Array.from({length:150},(_,i)=>({tsMs:now-(149-i)*1000,value:2441.4+i*0.025+Math.sin(i/8)*0.55+(i>115?(i-115)*0.045:0)}));
  const twapSeries=rawSeries.map((p,i)=>({tsMs:p.tsMs,value:2441.0+i*0.014+Math.sin(i/14)*0.22}));
  const demo={version:9,mode:'paper',running:true,paused:false,now:new Date().toISOString(),market:{slug:'eth-updown-5m-DEMO',conditionId:'demo',startSec:0,endSec:0,upTokenId:'up',downTokenId:'down',tickSize:.01,negRisk:false},remainingSeconds:67,openTwap:2441.72,currentTwap:2443.18,currentRaw:2446.11,rawOpen:2444.59,quotes:{Up:{bid:.89,ask:.90},Down:{bid:.10,ask:.11}},chartBrain:{side:'Up',scoreUp:8.7,scoreDown:-3.1,preferredSide:'Up',preferredScore:8.7,reasons:['TWAP is on the Up side','strong bullish candle','30s trend agrees','strike safety is healthy'],warnings:[],structure15s:'HH/HL bullish',trend30s:'Up',trend60s:'Up',safetyRatio:2.14,expectedMoveUsd:.68,strikeDistanceUsd:1.46,recentVolBps:.6,current15s:{label:'strong_bullish'},previous15s:{label:'bullish_rejection'},candles15s:[]},llmOpinion:{generatedAt:new Date().toISOString(),market:'demo',bias:'Up',quality:'strong',regime:'bullish continuation after rejected pullback',reason:'Large impulse held, pullback rejected, and current structure remains HH/HL.',invalidation:'lose the most recent higher low',latencyMs:740},decision:{action:'PAPER_BUY_UP',side:'Up',score:8.7,ask:.90,reason:'Up late-confirmation setup passed Sammy chart rules',gate:'candidate'},feedHealth:{clobConnected:true,twapFresh:true,rawFresh:true,twapAgeMs:210,rawAgeMs:85,watchdogTrips:1},paper:{startingBankrollUsd:100,cashUsd:95,openValueUsd:5.16,pendingSettlementUsd:0,equityUsd:100.16,realizedPnlUsd:1.35,dailyRealizedPnlUsd:.84,wins:4,losses:1,trades:5,maxDrawdownUsd:1.12,dailyLossRemainingUsd:15},openPosition:{id:'demo',market:'demo',conditionId:'demo',side:'Up',openedAt:new Date().toISOString(),remainingAtEntry:74,stakeUsd:5,shares:5.49,entryAveragePrice:.90,entryEffectivePrice:.91,entryFeeUsd:.05,entryScore:8.7,safetyRatio:2.14,chartBrain:{},status:'OPEN',currentBid:.94,currentValueUsd:5.16,unrealizedPnlUsd:.16},recentTrades:[{market:'prev',side:'Down',entryAveragePrice:.89,exitPrice:1,realizedPnlUsd:.53,exitReason:'official_resolution',status:'CLOSED'},{market:'prev2',side:'Up',entryAveragePrice:.91,exitPrice:.82,realizedPnlUsd:-.49,exitReason:'position value stop',status:'CLOSED'}],decisionLog:[{ts:new Date().toISOString(),remaining:67,side:'Up',ask:.90,action:'BUY_UP',reason:'strong body + rejection support + strike safety 2.14x'},{ts:new Date(now-5000).toISOString(),remaining:72,side:'Up',ask:.89,action:'WAIT',reason:'confirming Up setup 1/2'},{ts:new Date(now-12000).toISOString(),remaining:79,side:'Up',ask:.88,action:'WAIT',reason:'chart score below threshold'}],rawSeries,twapSeries,candles15s:[],strategy:{style:'SAMMY late-confirmation momentum',entryBand:'85-95c',entryWindow:'T-110 to T-12',stakeUsd:5,stopValueRatio:.90,minScore:5.5,llmEnabled:true},realAccount:{mode:'shadow',configured:true,connected:true,wallet:'0x123',maskedWallet:'0x1234…abcd',portfolioValueUsd:12.34,positions:[],recentActivity:[],geoblock:{blocked:false,country:'KE'}},liveShadowIntents:[],liveReadiness:{requiredTrades:50,completedTrades:5,tradesReady:false,positivePnlRequired:true,realizedPnlUsd:1.35,pnlReady:true,accountConnected:true,geoblockClear:true,readyForTinyLivePilot:false,note:'demo'},livePilot:{enabled:true,armed:false,killSwitch:false,stakeUsd:5,maxDailyLossUsd:5,maxOpenPositions:1,maxPilotTrades:10,startedPilotTrades:0,completedPilotTrades:0,realizedPnlUsd:0,dailyRealizedPnlUsd:0,dailyLossRemainingUsd:5,recentPositions:[],sdkConnected:true,note:'demo'},counters:{price_band:640,too_early:410,chart_score:98,indecision:41,confirmation_reset:13,paper_entry:5}};
  demo.market.startSec=Math.floor(now/1000)-233; demo.market.endSec=demo.market.startSec+300; demo.strategy.entryWindow='normal T-110 to T-12';
  demo.marketWatch={enabled:true,level:'RED',rawLevel:'RED',since:new Date(now-12*60e3).toISOString(),key:'demo-red',
    reasons:[{level:'RED',kind:'market',text:'ETH moved +2.6% in the last hour'},{level:'AMBER',kind:'market',text:'ETH is swinging 2.1× more than normal'},{level:'AMBER',kind:'event',text:'Congressional Elections (Tue 18:16 EAT): markets can be jumpy until Wed 18:16'},{level:'AMBER',kind:'form',text:'Up trades lost 4 of their last 15 (paper, 3 days; break-even is about 1 in 12)'}],
    suggestion:'Consider DISARM until it calms down, or keep only the side that is winning.',suggestSide:'Down',badSides:['Up'],
    mood:{ethPrice:2426.4,jumpiness:2.1,move1hPct:2.58,move4hPct:4.6,btcMove1hPct:1.1,snapUp:{lost:6,n:27},snapDown:{lost:2,n:21}},
    form:{Up:{lost:4,n:15},Down:{lost:0,n:15},liveTradesToday:10,liveLossesToday:2,liveLossSides:['Up','Up']},
    events:[{when:'22:00',title:'FOMC Meeting Minutes',impact:'High',atMs:now+50*60e3,inWindow:'22:05-22:30'},{when:'Fri 16:30',title:'Non-Farm Employment Change + Unemployment Rate',impact:'High',atMs:now+40*3600e3}],
    headlines:[{title:'Bitcoin hits $80.5K as US stocks rally on midterm election results',source:'Cointelegraph',url:'https://cointelegraph.com/',atMs:now-30*60e3,flagged:false},{title:'Ether surges 7% as shorts are liquidated <script>alert(1)</script>',source:'CoinDesk',atMs:now-50*60e3,flagged:true}],
    brief:{at:new Date(now-5*60e3).toISOString(),risk:'high',title:'Election repricing and a short squeeze are moving crypto fast',summary:'Democrats won Congress overnight; crypto dipped, then rallied hard as short positions were closed. Expect sharp 5-minute swings this evening.',watch:['Wed 22:00 FOMC minutes (inside your 22:05-22:30 window)','Fri 16:30 US jobs report (no live trading Friday)'],model:'gpt-5.6-luna',webSearch:true,trigger:'scheduled'},
    llm:{enabled:true,model:'gpt-5.6-luna',webSearch:true,callsToday:3,maxPerDay:12,inFlight:false},
    limits:{jumpy:[1.6,2.5],move1h:[1.2,2.5],btc1h:[1.5,2.5]},updatedAt:new Date().toISOString()};
  demo.livePilot.armed=true; demo.livePilot.sides='Both';
  update(demo);
}else{
  fetch('/api/snapshot').then(r=>r.json()).then(update).catch(()=>{});
  import('/dashboard-state.js').then(({applyDashboardPacket})=>{
    function connect(){
      let state;
      const es=new EventSource('/api/events?patches=1');
      es.onmessage=(ev)=>{
        try{state=applyDashboardPacket(state,JSON.parse(ev.data));}
        catch{es.close();setTimeout(connect,1000);return;}
        try{update(state.snapshot);}catch{}
      };
      es.onerror=()=>{$('apiStatus').textContent='UI STREAM DOWN';$('apiStatus').className='badge bad';};
    }
    connect();
  }).catch(()=>{
    // A cached page can briefly meet an older server during a deployment.
    const es=new EventSource('/api/events');es.onmessage=(ev)=>{try{update(JSON.parse(ev.data));}catch{}};
    es.onerror=()=>{$('apiStatus').textContent='UI STREAM DOWN';$('apiStatus').className='badge bad';};
  });
}

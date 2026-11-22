"""Render observed broker costs and annotate earlier assumption-based reports."""
import datetime as dt
import hashlib
import html
import json
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
OUT=ROOT/'data/forex-broker-review'
data=json.loads((OUT/'cost-audit.json').read_text())
observed=data['commissionAudit']['matchedClosedPositions']
rates={}
for r in observed:rates.setdefault(r['symbol'],[]).append(r['roundTripCommissionAndFeeUsdPerLot'])
profile=[]
rows=''
for spec in data['currentSpecifications']:
    symbol=spec['symbol']
    sample=next(r for r in data['tickCostSamples'] if r['symbol']==symbol)
    values=rates.get(symbol,[])
    fee=values[0] if values and all(abs(x-values[0])<1e-8 for x in values) else None
    spread=sample['tickWeightedSpreadPips']
    profile.append(dict(symbol=symbol,observedRoundTripCommissionUsdPerLot=fee,matchedPositions=len(values),minimumLots=spec['minimumLots'],lotStep=spec['lotStep'],pipValueUsdPerMinimumLot=spec['pipValueUsdPerMinimumLot'],spreadTimeWeightedMeanPips=sample['timeWeightedMeanSpreadPipsCapped60s'],spreadTickP95Pips=spread['p95'],quoteTicks=spread['count'],currentSwap=spec['swap'],clock=sample['clock']))
    fee_text=f'${fee:.2f} ({len(values)} matched positions)' if fee is not None else 'not established from account deals'
    swap=spec['swap']
    rows+=f"<tr><td>{symbol}</td><td>{fee_text}</td><td>{sample['timeWeightedMeanSpreadPipsCapped60s']:.2f}</td><td>{spread['p95']:.2f}</td><td>${swap['longUsdPerLotOrdinaryRollover']:+.3f}</td><td>${swap['shortUsdPerLotOrdinaryRollover']:+.3f}</td></tr>"
correction=dict(createdAt=dt.datetime.now(dt.timezone.utc).isoformat(),status='cost_assumption_correction_not_a_strategy_retest',observedEurUsdRoundTripCommissionUsdPerLot=5,oldAssumedRoundTripCommissionUsdPerLot=10,evidence='Four matched EURUSD 0.01-lot opening/closing pairs each charged $0.05 on entry, $0 on exit, with no additional per-deal fee. No negative separate charge was found in the inspected history.',scope='Do not generalize the EURUSD fee to other symbols or all historical dates. Current swaps are not historical rates. Three-day spread observations do not establish long-run costs or slippage.',implication='Earlier studies remain simulations under their declared conservative assumptions, not final FundedNext account-specific profitability verdicts. Lower observed fees do not establish profitability. No strategies were rerun or promoted.',profile=profile,ordersPlaced=False)
(OUT/'cost-profile.json').write_text(json.dumps(correction,indent=2))
notices=[]
for name in ['forex-research','forex-range-reversion','forex-h4-trend','forex-failed-breakout']:
    report=ROOT/'data'/name/'report.html'
    if not report.exists():continue
    original=report.read_text(encoding='utf-8')
    if 'id="broker-cost-correction"' in original:continue
    notices.append(dict(report=name,originalHtmlSha256=hashlib.sha256(report.read_bytes()).hexdigest()))
    banner='<p id="broker-cost-correction" style="padding:16px;background:#fff0bd;border:1px solid #c89525"><strong>Cost correction, 16 November 2026:</strong> subsequent account inspection established $5/lot round-trip commission for four observed EURUSD positions; this study assumed $10/lot. Current broker spreads and direction-specific swaps also differ from some modelling assumptions. These are assumption-based scenarios, not final FundedNext account-specific verdicts. Results have not been recalculated. <a href="../forex-broker-review/report.html">Read the measured-cost audit and its limitations.</a></p>'
    report.write_text(original.replace('<body>','<body>'+banner,1),encoding='utf-8')
if notices:(OUT/'earlier-report-notices.json').write_text(json.dumps(notices,indent=2))
body=f'''<!doctype html><html><head><meta charset="utf-8"><title>FundedNext read-only broker audit</title><style>body{{font:16px system-ui;max-width:1150px;margin:30px auto;padding:15px}}td,th{{padding:10px;border-bottom:1px solid #ddd;text-align:left}}pre{{white-space:pre-wrap;background:#f3f5f8;padding:14px}}.notice{{background:#fff0bd;padding:16px}}</style></head><body><h1>FundedNext account cost audit</h1><p>Read-only inspection, {html.escape(data['generatedAt'])}. Account identifiers omitted; no trades submitted, modified or closed. At completion: Algo Trading {'enabled' if data['terminalAlgoTradingEnabled'] else 'disabled'}, {data['positions']} open positions, {data['pendingOrders']} pending orders.</p><p class="notice"><strong>Material correction:</strong> the four observed EURUSD positions paid $5 per lot round trip, entirely on entry. Earlier research assumed $10 round trip. Those scenarios must not be treated as final verdicts for this account. Other pairs' commissions remain unverified from deal history.</p><table><tr><th>Pair</th><th>Observed round-trip fee / lot</th><th>Mean spread, pips*</th><th>95th-percentile tick spread</th><th>Current long swap / lot</th><th>Current short swap / lot</th></tr>{rows}</table><p>*Mean spread is duration weighted with each quote gap capped at 60 seconds. Sample: broker-labelled 11-13 November 2026, 978,090 valid quote ticks. Busy quote periods influence tick percentiles more than quiet periods. These are not realized fill costs.</p><p>Swap values are USD per one standard lot for an ordinary rollover at current specifications; positive means credit. Wednesday triple rollover is configured. Rates can change. All four contracts have 100,000 units/lot, minimum and step 0.01 lots, and $0.10/pip at 0.01 lot. Account reports 1:100 leverage.</p><h2>Timestamp issue</h2><p>Live tick epochs are approximately two hours ahead of the independent UTC clock. Raw timestamps are preserved and this offset is flagged; a time-dependent strategy must validate broker clock and DST handling before use. API documentation describes UTC timestamps, so silently assuming UTC would be unsafe.</p><h2>What this establishes</h2><p>The observed fee and current contract details replace guesswork. They do not prove a trading edge, establish other symbols' commission, measure slippage, or justify an order. Existing frozen strategy rules and result JSON files were preserved; their HTML reports now carry the cost correction.</p><h2>Evidence</h2><p><a href="commission-audit.json">Matched commissions</a>, <a href="cost-audit.json">tick statistics and current specifications</a>, <a href="cost-profile.json">measured cost profile and correction</a>.</p><pre>{html.escape(json.dumps(data['limitations'],indent=2))}</pre></body></html>'''
(OUT/'report.html').write_text(body,encoding='utf-8')
print(json.dumps(dict(report=str(OUT/'report.html'),earlierReportsAnnotated=len(notices),ordersPlaced=False)))

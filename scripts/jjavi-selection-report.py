"""Render the second-stage research from saved data; no trading application imports."""
import csv
import datetime as dt
import html
import json
import math
import pathlib
import sys

ROOT=pathlib.Path(__file__).resolve().parents[1]
SOURCE=ROOT/'data'/'jjavi-study'
OUT=ROOT/'data'/'jjavi-selection-study'
sys.path.insert(0,str(SOURCE/'vendor'))
import plotly.graph_objects as go
from plotly.subplots import make_subplots

s=json.loads((OUT/'selection-summary.json').read_text(encoding='utf-8'))
b=s['behavior']
original=json.loads((SOURCE/'summary.json').read_text(encoding='utf-8'))
with (OUT/'position-management.csv').open(encoding='utf-8-sig') as handle: management=list(csv.DictReader(handle))
with (OUT/'local-entry-timing.csv').open(encoding='utf-8-sig') as handle: local=list(csv.DictReader(handle))
activity=json.loads((SOURCE/'activity.json').read_text(encoding='utf-8'))


def cash(v):return f"{'-' if v<0 else ''}${abs(v):,.2f}"
def percent(n,d):return f'{100*n/d:.1f}%' if d else 'n/a'
def table(head,rows):
    return '\n'.join(['| '+' | '.join(head)+' |','| '+' | '.join('---' for _ in head)+' |']+['| '+' | '.join(str(x).replace('|','/') for x in row)+' |' for row in rows])


fill_total=sum(x['fills'] for x in s['fill_size_bands'])
principal_total=sum(x['principal'] for x in s['fill_size_bands'])
fc=s['forecast_summary']
forecast_errors=json.loads((OUT/'forecast-errors.json').read_text(encoding='utf-8')) if (OUT/'forecast-errors.json').exists() else []
report=f'''jjavi: selecting and managing weather positions
Research snapshot: 11 November 2026 (Africa/Nairobi). Uses the frozen first-stage public-wallet dataset.

**Result**

The observable behavior is a combination of frequent small purchases, much larger active acquisitions, positions across several temperature buckets, and discretionary-looking reductions over hours. The evidence supports rejecting a uniform “buy pennies, sell at 2x” interpretation. It does not reveal the proprietary forecast signal or establish a reproducible profitable entry rule.

The first study found approximately $59,406 after trading fees in official position P&L. Its unresolved $342.44 whole-wallet cash-flow difference, nine unmatched token IDs and other source limitations still apply. This research does not turn those figures into an independently audited accounting result.

**What we can observe with high confidence**

{table(['Question','Observed result','Interpretation'],[
['Does he enter once?',f"{b['positions_with_multiple_buy_clusters']:,}/{b['all_positions']:,} positions had multiple purchase clusters ({percent(b['positions_with_multiple_buy_clusters'],b['all_positions'])}).",'Building positions over time is common. Clusters are a time heuristic, not identified orders.'],
['Does he automatically average down?',f"Later purchases above the initial cluster price: {cash(b['all_later_higher_cash'])}; below it: {cash(b['all_later_lower_cash'])}.",'The history is not dominated by adding only at lower prices. This does not identify his reason for adding.'],
['Is the exit always 2x?',f"Only {b['clean_first_exit_roughly_double']}/{b['clean_sellers']} clean first-sale observations were 1.8–2.2x acquisition cost.",'A universal first-profit-taking threshold around 2x is not supported.'],
['Does he cut losing positions?',f"{b['clean_first_exit_below_cost']}/{b['clean_sellers']} clean first sales were below 99% of acquisition cost.",'He sometimes sells at a loss, while many other losing positions go to zero.'],
['Does he sell partially?',f"{b['clean_first_sale_partial']}/{b['clean_sellers']} first sale clusters reduced less than 95% of prior inventory.",'Partial reductions are common among positions he sold.'],
['Does he buy again after selling?',f"{b['clean_reentries_after_sale']}/{b['clean_sellers']} clean sold positions had a later purchase.",'A one-entry, one-exit model misses observed reentries.'],
['Does he recover cost and keep shares?',f"{b['clean_cash_recovered_with_inventory']}/{b['clean_management_positions']} clean positions recovered cumulative purchase cash while meaningful shares remained.",'This occurs, but is not a universal rule.'],
])}

For the 709 clean positions with sales, median time from first purchase to first sale was **{b['clean_first_sell_delay_hours']['median']:.2f} hours**. The median first observed net sale proceeds per share were **{b['clean_first_exit_to_wac']['median']:.3f}x** the position's weighted acquisition cost immediately before that sale. The median first-sale cluster reduced **{100*b['clean_first_sale_fraction']['median']:.1f}%** of inventory. These are conditional descriptions of sold positions, not recommended targets or evidence that those levels were optimal.

Acquisition basis uses reported purchase cash and shares. It includes fees already present in the reported amounts, without deducting them twice. Clean management reconstruction excludes 51 positions with cash/P&L differences above $0.10, a merge, ambiguous same-second buys and sells, or inconsistent inventory. A “meaningful” retained holding for cash recovery means at least five shares and at least 5% of cumulative acquired shares at that instant. A later new purchase can put cash at risk again.

**The small fills do not describe where most money was deployed**

{table(['BUY fill size, principal','Fill count','Share of fills','Share of purchase dollars','Taker-filter share of dollars'],[[x['band'],f"{x['fills']:,}",percent(x['fills'],fill_total),percent(x['principal'],principal_total),percent(x['taker_principal'],x['principal'])] for x in s['fill_size_bands']])}

Purchases below $2 made up most fill counts but a small fraction of dollar purchases. Purchases of at least $50 represented only about 4% of fills but approximately 79% of purchase dollars; approximately 96% of their notional was returned by the API's taker-only filter. Fills can be pieces of an execution, so these are not order sizes.

This supports a working hypothesis of separate small-ticket and larger active-acquisition behavior. It does not prove that a bot generated the small fills, that every excluded-taker row was a particular limit-order type, or that the large trades used a particular weather model.

Of {s['cheap_start']['n']} positions whose first observed purchase cluster averaged below 5c, only {s['cheap_start']['later_average_at_least_25c']} finished with a lifetime average buy price of at least 25c. Thus the profitable 25–50c positions from the first report were generally not penny entries simply scaled all the way up. The cheap-ticket component and the moderate-price component should be studied separately.

**Entry timing and evolution**

For {s['local_daily_high_entries']:,} daily-high token positions mapped to a local timezone, {s['local_entry_days'].get('0',0):,} first bought on the target local calendar date, {s['local_entry_days'].get('1',0):,} the previous local date, and {s['local_entry_days'].get('2',0):,} two dates earlier. Three first purchases fall after the target date; source timing/enrichment anomalies were not silently corrected. These are token positions, not independent weather days.

In the 23-event metadata sample, the median first fill occurred approximately {s['listing_delay_hours']['median']:.1f} hours after Gamma's event start timestamp. This sample does not support a rule that he invariably fills immediately on market creation. A first fill also does not tell us when a resting order was originally submitted. Gamma's displayed noon end timestamps were not treated as the weather day's true observation cutoff.

{table(['Month of first purchase','Positions','Median cumulative purchases per position','Median lifetime average buy price'],[[r['month'],r['positions'],cash(r['median_position_purchases']),f"{100*r['median_lifetime_weighted_buy_price']:.1f}c"] for r in s['entry_month_metrics']])}

By dollar notional, taker-filtered BUYs rose from approximately 49% in May to approximately 88% in July and 87% in August. The observed sizing and execution mix evolved. We cannot assume the account followed one unchanged recipe throughout its history.

**Case studies: what selected winners hide**

The following use the whole city/date basket and matched official Gamma terminal outcomes. Winners and losers were selected for illustration after observing results; they are not an unbiased validation sample.
'''
for c in s['cases']:
    rows=[]
    for p in sorted(c['positions'],key=lambda x:abs(x['pnl']),reverse=True):
        resolution=p['resolution']
        rows.append([p['title'],p['outcome'],cash(p['buy_cash']),cash(p['sale_cash']),cash(p['pnl']),resolution['terminal_payout'] if resolution else 'unmatched'])
    report+=f"\n**{c['city']}, {c['target_date']} — whole basket {cash(c['pnl'])}**\n\n"
    report+=table(['Bucket','Held outcome','Purchases','Sale receipts','Lifetime P&L','Terminal payout per share'],rows)+'\n'
    if c['city']=='Munich':
        report+='\nThe 24c-degree bucket means 24 degrees Celsius, not a 24-cent entry. That token was acquired for about $41 at an average price below one cent. Partial sales returned about $569 and the remaining winners were redeemed. Its roughly $4,883 profit shrank to roughly $3,924 after the other seven buckets. The largest cash allocation was not the bucket that produced the largest win.\n'
    elif c['city']=='London' and c['target_date']=='2026-06-23':
        report+='\nThe headline-style low-tail winner generated substantial sale proceeds before redemption, while the other buckets lost money. The winning token also ultimately settled at $1, so those early sales gave up some terminal upside in exchange for earlier cash and reduced exposure. That is not proof the exit was mistaken when made.\n'
    elif c['city']=='London':
        report+='\nThe 34-degree bucket gained about $2,648, while the 35-degree bucket lost about $1,912. Other buckets reduced the final result further, to about $533. This is a distribution of bets, not a single highly accurate temperature call.\n'
    elif c['city']=='Paris':
        report+='\nHe sold the eventual winning 27-degree token for less than its acquisition cost and lost heavily on 26 degrees. This event contradicts any claim that his management consistently protects against forecast errors or always exits the right bucket.\n'
    else:
        report+='\nSales of the losing 35-degree token recovered about $486 that would have had zero terminal value. Nevertheless, the whole event still lost about $1,354. Loss reduction and overall profitability are different measurements.\n'

report+=f'''
For the five illustrative baskets, the sold-share comparison asks what the exact shares sold would have paid at terminal resolution. It does not simulate a tradable alternative portfolio: holding those shares changes available capital, exposure and potentially later decisions. It must not be used to conclude that always holding or always selling would improve the strategy.

**Can we identify the forecast model?**

I retrieved archived individual ECMWF IFS and GFS runs for {fc['fetched_events']} sampled events, using the contract's airport coordinates and elevation from the Aviation Weather Center. The primary sample was specified without using P&L: the first and middle eligible daily-high event in each London/Paris/Munich month in June–August. An eligible event had a first fixed five-minute purchase window costing at least $10. Five additional winner/loser examples were requested separately.

Runs were initialized at least eight hours before that first purchase window, with a run no later than local midnight so that the entire target day was covered. The eight-hour lag is an assumption to avoid obvious lookahead, not proof of the exact historical publication time. Forecast hours were requested as UTC epoch seconds and converted with IANA timezones; no reliance was placed on the provider's current-day timezone abbreviation.

The result is an exploratory comparison, not a model identification or trading backtest:

{table(['Measure','Count'],[
['Primary events requested',fc['primary_events_requested']],
['Primary events with complete, clean, matched comparisons',fc['primary_events_usable']],
['Dominant initial YES bucket within 1C of ECMWF point maximum',fc['ecmwf_within_1C']],
['Dominant initial YES bucket within 1C of GFS point maximum',fc['gfs_within_1C']],
['Within 1C of either point forecast',fc['either_within_1C']],
['Within 1C of both point forecasts',fc['both_within_1C']],
['Models disagree by at least 2C in usable primary events',fc['models_disagree_by_2C']],
])}

For an exact-degree bucket, distance is absolute difference from its labeled temperature. For an open-ended tail, distance is zero for a point estimate on the included side and distance to the labeled boundary otherwise. This one-degree diagnostic is not an estimated probability. “Dominant” means largest cash allocation in the initial window, not his largest eventual share holding or the final winner.

The archive returned capacity errors for some requests despite bounded, slower sequential retries; {len(forecast_errors)} requested event forecasts remained unavailable. Some fetched samples also had token/position reconciliation problems and were excluded. Availability and reconciliation exclusions can bias this small sample. We did not substitute reanalysis, final observations or stitched hindsight weather for unavailable pre-entry runs.

A global model's hourly maximum at the nearest grid cell is not the final station's observed daily maximum, and models can have station-specific biases. Older full-day runs also omit information from later runs and intraday observations. The current comparisons therefore do not establish which model he used, whether his probabilities were calibrated, or that buying the model's nearest bucket is profitable.

**A working description, with confidence levels**

{table(['Component','Confidence','What the record supports'],[
['Multiple buckets and unequal sizing','High','Several outcomes are held for the same weather event; large payout exposure can come from a cheap, low-cash ticket.'],
['Position building and partial reductions','High','Repeated acquisitions, partial sales and reentries are directly observed.'],
['A uniform 2x first exit','Not supported','Only a small minority of first-sale observations cluster near 2x cost.'],
['Automatic martingale sizing','Not established','Later purchases above the initial price substantially exceed purchases below it; exact triggers are unknown.'],
['Small-ticket versus large active-trade components','Plausible','Fill counts and dollar allocation have very different execution profiles.'],
['Forecast distribution or station-bias advantage','Plausible, unproven','Consistent with weather specialization, but no original signals or probability estimates were recovered.'],
['A particular weather provider or AI model','Unknown','Two archived point forecasts and a small sample cannot identify the original signal.'],
['Profitable copying or a ready-to-deploy clone','Not established','Historical executable books, latency and contemporaneous signals are missing.'],
])}

**Concrete next experiment**

The next defensible task is a prospective paper study with two separately reported components: cheap-tail bids and larger forecast-driven acquisitions. The present research does not establish that the two share the same entry rule.

For each component, log the exact airport/rules and local-day boundary; model initialization and actual retrieval time; station observations already available; a probability for every temperature bucket; executable bid/ask depth; filled and unfilled decisions; and event-level worst-case exposure. Use a forecast-error distribution calibrated only on earlier data, not a hand-assigned confidence score. Model point maxima alone are insufficient.

Compare frozen exit policies on the same new opportunities: holding, partial cost recovery, and reducing a position when its estimated value falls below the executable sale bid after costs. Treat a fixed 2x exit as a hypothesis, not jjavi's recovered rule. Assess the full basket, fees and realistic fills; do not select only the profitable cities or example trades after seeing outcomes.

No live changes were made. This research supplies observed behavior and testable hypotheses, not a verified profitable replacement strategy.

**Methods and files**

The primary purchase/sale cluster uses consecutive same-token, same-side fills with gaps of at most 60 seconds. It identifies observed activity batches, not submitted orders. A sensitivity check using fixed-span 10-, 60- and 300-second windows found multiple purchase windows in {s['purchase_window_sensitivity'][0]['multiple_purchase_windows']:,}, {s['purchase_window_sensitivity'][1]['multiple_purchase_windows']:,} and {s['purchase_window_sensitivity'][2]['multiple_purchase_windows']:,} positions respectively; the broad position-building finding survives that change.

Sources: [jjavi profile](https://polymarket.com/@jjavi), [Polymarket public API contract](https://data-api.polymarket.com/v2/openapi.json), [Gamma event API](https://gamma-api.polymarket.com/events), [Open-Meteo single-run documentation](https://open-meteo.com/en/docs/single-runs-api), [Aviation Weather Center station data](https://aviationweather.gov/api/data/stationinfo?ids=EGLC,LFPB,EDDM,LIML,LIMC&format=json). Exact request URLs and timestamps are preserved in `raw/`. Open-Meteo's run initialization time is not its publication time; that distinction is material here.

- `charts.html`: standalone interactive execution, management and case-study charts.
- `position-management.csv`: all positions with reconstructed management features and clean/excluded flags.
- `purchase-clusters.csv`, `sale-clusters.csv`, `large-purchase-windows.csv`.
- `local-entry-timing.csv`: local calendar-day alignment.
- `forecast-comparison.csv`: point-forecast comparisons, cohort selection and eligibility flags.
- `forecast-cohort.json`, `forecast-errors.json`, `metadata-errors.json`: sampling and coverage.
- `selection-summary.json`, `behavior.json`, `mechanics.json`, `event-metadata.json`.
- `raw/`: archived Gamma responses, station metadata and individual forecast runs/errors.

Reproduce from the repository root: `python scripts/jjavi-selection.py behavior`, `metadata`, `probe` (station discovery), `forecasts`, `mechanics`, `synthesize`, followed by `python scripts/jjavi-selection-report.py`. Existing source data remains frozen. Cached raw responses are reused; the script never imports the trading engine or credentials.
'''
report=report.replace('The 24c-degree bucket means 24 degrees Celsius, not a 24-cent entry.','The 24-degree bucket means 24 degrees Celsius, not a 24-cent entry.')
(OUT/'FINDINGS.md').write_text(report,encoding='utf-8')

config={'responsive':True,'displaylogo':False}
layout={'template':'plotly_dark','paper_bgcolor':'#101826','plot_bgcolor':'#101826','font':{'family':'Arial','size':13},'margin':{'l':70,'r':35,'t':90,'b':65}}
fig=make_subplots(rows=1,cols=2,subplot_titles=('Purchase fills: count versus deployed dollars','First sale relative to acquisition cost'))
bands=s['fill_size_bands']
fig.add_trace(go.Bar(x=[x['band'] for x in bands],y=[100*x['fills']/fill_total for x in bands],name='% of BUY fill count',marker_color='#94a3b8'),row=1,col=1)
fig.add_trace(go.Bar(x=[x['band'] for x in bands],y=[100*x['principal']/principal_total for x in bands],name='% of BUY dollars',marker_color='#60a5fa'),row=1,col=1)
ratios=[float(p['first_exit_to_wac']) for p in management if p['clean_management_reconstruction']=='True' and p['first_exit_to_wac'] and float(p['first_exit_to_wac'])>0]
fig.add_trace(go.Histogram(x=[math.log2(x) for x in ratios],xbins={'start':-6,'end':7,'size':.25},name='First sales',marker_color='#34d399'),row=1,col=2)
fig.update_layout(**layout,height=470,barmode='group',legend={'orientation':'h','y':1.2})
fig.update_yaxes(title_text='Percent',row=1,col=1)
fig.update_yaxes(title_text='Positions',row=1,col=2)
fig.update_xaxes(tickvals=[-3,-2,-1,0,1,2,3,4,5,6],ticktext=['0.125x','0.25x','0.5x','1x','2x','4x','8x','16x','32x','64x'],row=1,col=2)
fig.add_vline(x=0,line_dash='dot',line_color='#f87171',row=1,col=2)
fig.add_vline(x=1,line_dash='dot',line_color='#fbbf24',row=1,col=2)
first_html=fig.to_html(full_html=False,include_plotlyjs=True,config=config)

case_fig=make_subplots(rows=2,cols=1,shared_xaxes=True,vertical_spacing=.18,subplot_titles=('Observed executions — hover for the temperature bucket','Cumulative purchases and receipts, not account equity'))
buttons=[]
for index,c in enumerate(s['cases']):
    visible=index==0
    for side,symbol,color in [('buy','triangle-up','#60a5fa'),('sell','triangle-down','#fb923c')]:
        points=[p for p in c['timeline'] if p[side+'_cash']>0 and p[side+'_price'] is not None]
        case_fig.add_trace(go.Scatter(x=[dt.datetime.fromtimestamp(p['start'],dt.timezone.utc) for p in points],y=[100*p[side+'_price'] for p in points],mode='markers',name=side.upper(),visible=visible,
                         marker={'symbol':symbol,'color':color,'size':[5+3*math.log10(1+p[side+'_cash']) for p in points]},
                         customdata=[[p['title'],p['outcome'],p[side+'_cash'],p[side+'_shares']] for p in points],
                         hovertemplate='%{x|%Y-%m-%d %H:%M UTC}<br>%{customdata[0]} / %{customdata[1]}<br>Price %{y:.2f}c<br>Cash $%{customdata[2]:,.2f}<br>Shares %{customdata[3]:,.2f}<extra>'+side.upper()+'</extra>'),row=1,col=1)
    token_ids={p['token_id'] for p in c['positions']}
    aa=sorted([a for a in activity if a['token_id'] in token_ids and a['type'] in ('TRADE','REDEEM')],key=lambda x:x['timestamp'])
    cash_buys,cash_receipts=0,0;dates=[];cum_buys=[];cum_receipts=[]
    for a in aa:
        if a['type']=='TRADE' and a['side']=='BUY':cash_buys+=a['usdc_size']
        elif a['type']=='REDEEM' or (a['type']=='TRADE' and a['side']=='SELL'):cash_receipts+=a['usdc_size']
        dates.append(dt.datetime.fromtimestamp(a['timestamp'],dt.timezone.utc));cum_buys.append(cash_buys);cum_receipts.append(cash_receipts)
    for name,values,color in [('Purchase cash',cum_buys,'#60a5fa'),('Sales + redemption receipts',cum_receipts,'#34d399')]:
        case_fig.add_trace(go.Scatter(x=dates,y=values,name=name,visible=visible,line={'color':color,'shape':'hv'},hovertemplate='%{x|%Y-%m-%d %H:%M UTC}<br>$%{y:,.2f}<extra>%{fullData.name}</extra>'),row=2,col=1)
    title=f"{c['city']} {c['target_date']} — whole-basket position P&L {cash(c['pnl'])}"
    buttons.append({'label':c['city']+' '+c['target_date'],'method':'update','args':[{'visible':[j//4==index for j in range(len(s['cases'])*4)]},{'title':{'text':title}}]})
case_fig.update_layout(**layout,height=800,title={'text':buttons[0]['args'][1]['title']['text']},updatemenus=[{'buttons':buttons,'x':0,'y':1.16}],legend={'orientation':'h','y':-.12})
case_fig.update_yaxes(title_text='Fill price (cents)',range=[0,102],row=1,col=1)
case_fig.update_yaxes(title_text='USD cash flows',tickprefix='$',row=2,col=1)
case_fig.update_xaxes(title_text='UTC time; fill clusters are not submitted orders',row=2,col=1)
case_html=case_fig.to_html(full_html=False,include_plotlyjs=False,config=config)

doc='''<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>jjavi: selection and position management</title><style>body{background:#101826;color:#e2e8f0;font:16px/1.6 Arial,sans-serif;max-width:1300px;margin:0 auto;padding:25px}a{color:#93c5fd}.note{background:#1e293b;padding:18px;border-radius:10px}p{max-width:1050px}</style></head><body><h1>How jjavi selected and managed positions</h1><p>Most purchase prints were tiny; most deployed dollars came from much larger fills. Multiple entries, partial reductions and reentries are observed. A universal 2x first exit is not supported.</p><p><a href="FINDINGS.md">Full findings</a> · <a href="position-management.csv">Position management CSV</a> · <a href="forecast-comparison.csv">Archived forecast comparisons</a> · <a href="../jjavi-study/REPORT.md">First-stage audit</a></p><p class="note">Management results use 2,151 clean position reconstructions, including 709 with sales. Forecast comparisons are exploratory and incomplete; capacity errors and reconciliation exclusions are recorded. The original selection signal remains unknown. Source cash/P&amp;L discrepancies from the first study remain unresolved.</p>'''+first_html+'''<p>The sale multiple uses net proceeds per share versus weighted acquisition cost just before the first observed sale. It does not reveal an intended order trigger or prove an optimal target. Dashed lines show 1x and 2x.</p>'''+case_html+'''<p>Choose a case in the dropdown. Prices are actual observed fill-cluster averages. The lower chart includes purchases, sales and redemptions for the case's token set; it is a cash-flow view and does not mark held inventory. These examples were selected after observing results and are not an unbiased strategy backtest.</p></body></html>'''
(OUT/'charts.html').write_text(doc,encoding='utf-8')
print('Saved',OUT/'FINDINGS.md')
print('Saved',OUT/'charts.html')
print('Forecast coverage',fc)

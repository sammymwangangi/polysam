"""Generate the saved research report and standalone interactive charts."""
from __future__ import annotations

import csv
import datetime as dt
import html
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = ROOT / 'data' / 'jjavi-study'
sys.path.insert(0, str(OUT / 'vendor'))
from plotly import graph_objects as go
from plotly.subplots import make_subplots

s = json.loads((OUT / 'summary.json').read_text(encoding='utf-8'))
positions = list(csv.DictReader((OUT / 'positions.csv').open(encoding='utf-8-sig')))
activity = json.loads((OUT / 'activity.json').read_text(encoding='utf-8'))
curve = json.loads((OUT / 'raw' / 'pnl.json').read_text(encoding='utf-8'))['response']['data']['points']
official = s['official_stats']['all_time_pnl']
wallet = s['wallet']


def money(v):
    return f"{'-' if v < 0 else ''}${abs(v):,.2f}"


def signed(v):
    return f"{'+' if v >= 0 else '-'}${abs(v):,.2f}"


def pct(v):
    return f'{v * 100:.1f}%'


def table(headers, rows):
    return '\n'.join(['| ' + ' | '.join(headers) + ' |', '| ' + ' | '.join('---' for _ in headers) + ' |'] + ['| ' + ' | '.join(str(x).replace('|', '/') for x in row) + ' |' for row in rows])


def simple_positions(ps):
    return table(['Position / outcome', 'Cumulative buys', 'Sales', 'Redemptions', 'API total P&L'],
                 [[p['title'] + ' / ' + p['outcome'], money(p['buy_cash']), money(p['sell_cash']), money(p['redeem_cash']), signed(p['pnl'])] for p in ps])


trading_cash = sum(a['usdc_size'] * (1 if a['side'] == 'SELL' else -1) for a in activity if a['type'] == 'TRADE')
trading_cash += sum(a['usdc_size'] for a in activity if a['type'] in ('REDEEM', 'MERGE'))
types = {x['type']: x for x in s['activity_totals']}
buy_role = s['roles'][0]
cost_share_takers = buy_role['taker_principal'] / buy_role['all_principal']
top10_share = sum(x['pnl'] for x in s['best_positions'][:10]) / s['positions']['pnl']
first_days = s['entry_date_leads_UTC']
daily_count = sum(first_days.values())
report = f"""jjavi: complete accessible public-record study
Snapshot: 11 November 2026, Africa/Nairobi. Wallet: `{wallet}`.

**Finding**

The official API supports a historically profitable account: {signed(official['position_pnl'])} in position P&L after fees, plus {money(official['wallet_income'])} in rebates/rewards/yield, for {signed(official['economic_pnl'])} before any external costs. The record does not support a 93% overall profitable-position rate. It shows a mixed approach with many losing cheap positions, larger profitable positions, purchases of multiple buckets, and substantial early selling. The forecasting rule that selected those positions is not public.

This study exhausted the available public cursor feeds. That is different from an independently complete on-chain accounting audit: the exact source discrepancies below remain unresolved.

**Sources and reproducibility**

- [Public profile](https://polymarket.com/@jjavi).
- [Official account stats](https://data-api.polymarket.com/v2/user-stats?user={wallet}).
- [Official API contract](https://data-api.polymarket.com/v2/openapi.json), saved in `raw/openapi.json`.
- Public activity, trades, taker-filtered trades, CLOSED positions, OPEN positions with archived markets included and no dust floor, and a separate REDEEMABLE_LOST coverage check.
- Feeds start at `start=1`; the end timestamp is fixed in `snapshot.json`. All cursor filters were preserved. Raw pages include URL, retrieval time, pagination and original response; coverage files include SHA-256 hashes. Every walk ended at `has_more=false` / no next cursor.
- Commands from the repository root: `python scripts/study-jjavi.py fetch`, `python scripts/study-jjavi.py takers`, `python scripts/study-jjavi.py analyze`, then `python scripts/jjavi-report.py`. The report/chart dependency is isolated in this directory's `vendor/` folder.

No wallet credentials were loaded and no orders or server settings were changed.

**Coverage**

{table(['Measure','Result'], [
['Activity rows', f"{s['coverage']['activity']:,}"],
['Trade-feed rows, including maker and taker', f"{s['coverage']['trades']:,}"],
['Trade rows in activity feed', f"{s['coverage']['activity_trade_rows']:,}"],
['Distinct condition IDs in trade feed', s['coverage']['conditions_in_trades']],
['Unique served position tokens after overlap removal', s['positions']['n']],
['First trade, UTC', s['coverage']['first_trade']],
['Last trade, UTC', s['coverage']['last_trade']],
['Last activity, UTC', s['coverage']['last_activity']],
['Position value reported now', '$0.00'],
])}

There were no November trades in these exhausted feeds. The final trade was August 19 at 15:30:43 EAT; the last activity was a September 1 redemption. This finding applies to this wallet, not any undiscovered wallets controlled by the same person.

**Profit and volume: correct units**

{table(['Metric','Official API result'], [
['Compatibility profile/chart profit before trading fees', money(official['trade_pnl'])],
['Trading fees already charged in position P&L', money(-official['fees'])],
['Position P&L after fees', money(official['position_pnl'])],
['Maker rebates', money(official['maker_rebate'])],
['Taker rebates', money(official['taker_rebate'])],
['Rewards and yield', money(official['sponsored_income'])],
['Economic P&L including wallet income', money(official['economic_pnl'])],
['Cumulative traded shares, stats snapshot', f"{official['volume']:,.2f} shares"],
['USD turnover, same stats snapshot', money(official['volume_usdc'])],
])}

The approximately 2.7 million volume headline is shares in this API, not $2.7 million. Its USD turnover is approximately $480,000. Turnover recycles capital and is not a bankroll or an ROI denominator. Fees are not subtracted a second time from position P&L. External hosting, data, financing and tax costs are not included in the official economic result.

**The win-rate claim**

Across {s['positions']['n']:,} unique position tokens: {s['positions']['wins']:,} were profitable, {s['positions']['losses']:,} lost money and {s['positions']['flat']} were flat. The profitable-position rate, including flats in the denominator, is **{pct(s['positions']['win_rate'])}**. A token position aggregates its complete served lifetime; it is not one fill, one order or an independent bet.

The CLOSED endpoint alone is heavily biased toward redeemed/sold positions. Losing resolved tokens often remain held at a zero price, and therefore appear OPEN/REDEEMABLE. Including those losses is essential. Seven dust positions appeared in both OPEN and CLOSED with matching total P&L; they were counted once, retaining the OPEN representation of residual basis. The separate lost-token walk duplicates the OPEN set here and was not added again.

Grouping siblings by city, target date and high/low market type (other markets by parent event) gives {s['events']['n']} baskets: {s['events']['wins']} profitable, {s['events']['losses']} losing, {s['events']['flat']} flat; **{pct(s['events']['win_rate'])}** profitable. Even these baskets can be correlated across cities and weather systems.

Average profitable position: {signed(s['positions']['average_win'])}. Average losing position: {signed(s['positions']['average_loss'])}. Position profit factor: {s['positions']['profit_factor']:.2f}. The account made money through payoff sizes as well as selection; a high hit rate was not necessary.

**Entry prices and where profits came from**

The median individual BUY fill price was {s['buy_fill_prices']['median'] * 100:.1f} cents. Many fills were tiny: the median BUY fill cash amount was {money(s['buy_fill_cash']['median'])}. Fills are pieces of executions; that is not the median order size.

The following buckets use each token's share-weighted average of all observed BUY fill prices. P&L is the served token's full lifetime total, including early sales. They do not measure a pure hold-to-settlement strategy or show that a price band alone causes profit.

{table(['Average buy-price band','Positions','Profitable','Total P&L'], [[x['price_band'],x['n'],pct(x['win_rate']),signed(x['pnl'])] for x in s['price_bands']])}

Approximately half of the reconstructed net position profit came from the **25–50 cent** band, despite the focus on spectacular penny entries. Some token attribution is imperfect as described under reconciliation.

**Sizing, execution and exits**

- Median cumulative purchases per position token: {money(s['position_buy_cash']['median'])}; maximum: {money(s['position_buy_cash']['max'])}.
- Median cumulative purchases per event basket: {money(s['event_buy_cash']['median'])}; maximum: {money(s['event_buy_cash']['max'])}. These are cumulative purchases, not maximum simultaneous inventory at risk.
- Median distinct positions per basket: {s['positions_per_event']['median']:.0f}; maximum {s['positions_per_event']['max']:.0f}. Multiple buckets must be evaluated together.
- At least {s['positions_with_sales']} position tokens had SELL activity, across {s['events_with_sales']} baskets. The activity feed includes 3,394 SELL fills. An implementation that always holds every purchase to settlement would omit this observed behavior.
- The API taker-only filter returned {buy_role['taker_fills']:,} of {buy_role['all_fills']:,} BUY fills ({pct(buy_role['taker_fraction'])}), but {pct(cost_share_takers)} of BUY dollar notional. Small fills dominate counts; larger purchases dominate money. The remaining rows were excluded by the taker filter. This is API classification, not a reconstruction of submitted order types, cancellations or queue position. The public bio's market-buy warning should not be used as proof of a uniform historical execution policy.
- For daily temperature tokens with matched buys, {first_days.get('0',0):,}/{daily_count:,} first entered on the target UTC date, {first_days.get('1',0):,} one UTC calendar date earlier, and {first_days.get('2',0):,} two earlier. This is UTC date arithmetic, not each station's local-day cutoff or an exact hours-to-settlement calculation. It shows that the history includes advance positioning rather than solely last-minute observation trades.
- The activity feed reports three collateral deposits totaling {money(types['DEPOSIT']['cash'])}, including $6,000 before the first trade, and withdrawals totaling {money(types['WITHDRAWAL']['cash'])}. These are reported collateral movements, not an independent audit of all capital sources. No capital ROI is asserted.

**Cities**

{table(['City','Baskets','Profitable baskets','Position P&L'], [[x['city'],x['n'],pct(x['win_rate']),signed(x['pnl'])] for x in s['cities'][:10]])}

London, Munich and Paris contributed most of the reconstructed profit. The small samples in other cities do not establish which cities should be selected prospectively. These are historical attributions, not a validated city-selection rule.

**Wins, losses and concentration**

Largest profitable positions:

{simple_positions(s['best_positions'][:5])}

Largest losing positions:

{simple_positions(s['worst_positions'][:5])}

Individual losses can be offset by other buckets in the same event. The worst net basket was {s['worst_events'][0]['event'].replace('|',' / ')} at {signed(s['worst_events'][0]['pnl'])}; the best was {s['best_events'][0]['event'].replace('|',' / ')} at {signed(s['best_events'][0]['pnl'])}.

The ten best token positions contributed {pct(top10_share)} of overall net position profit. That is a concentration statistic, not the fraction of all winning proceeds. The daily-sampled position-P&L series showed a maximum drawdown of {money(s['drawdown']['position_pnl']['daily_sample_max_drawdown'])}, from August 7 to August 8 on the UTC observation grid. Intraday drawdown can be larger. This is dollar drawdown in cumulative P&L, not a percentage of account equity.

**Monthly changes in the official daily chart**

{table(['UTC chart-sampling month','Change in after-fee position P&L'], [[x['month'],signed(x['position_pnl_change'])] for x in s['months_by_chart_sampling_time']])}

Daily observations include marked inventory, may carry older source blocks forward, and can assign a boundary day's change to the next UTC month. These are changes between chart samples, not a cash-settlement ledger. The chart is flat for November because the sampled wallet has no new trades then.

**Reconciliation and limits**

1. Deduplicated position total P&L sums to {money(s['positions']['pnl'])}, within {money(abs(s['api_pnl_vs_positions_delta']))} of the official {money(official['position_pnl'])}. Position columns are rounded; the small aggregate difference is consistent with rounding but was not forced to zero.
2. The trade feed contains 33,536 rows; activity contains 33,538 TRADE rows, two additional tiny BUY prints. One pair of trade rows has identical exposed fields. There is no unique public log index on those rows, so no arbitrary fill deduplication was performed. Endpoint raw pages remain available.
3. Official stats use a canonical 33,439 trade count and approximately $479,505 cash turnover; the raw all-roles trade walk contains approximately $480,729 principal. These source counts are not identical. The stats snapshot's source timestamp is carried forward in the daily curve; independent API routes are not an atomic snapshot.
4. Sixty-six activity trade rows touch nine token IDs absent from the served position set. Historical tokens, market identity and any migration/allocation effects are not fully reconciled. Several large per-token cash-vs-P&L discrepancies occur around August 9–11. We do not assign an unverified explanation.
5. Summing raw activity sales + redemptions + merges - purchases gives **{money(trading_cash)}**, {money(trading_cash-official['position_pnl'])} above official after-fee position P&L. This difference is unresolved. Consequently the account's exact net profit is not independently verified by this study; the official result remains the primary reported figure. No invented balancing adjustment was added.
6. Per-token cash reconstruction excludes allocation of the two MERGE transactions; their {money(types['MERGE']['cash'])} cash proceeds are included at whole-wallet level. Allocating a paired merge wholly to one outcome would distort its return. Missing native acquisition records also limit per-token reconstruction.
7. No historical order-book replay, original forecasts, submitted/cancelled quotes, exact latency, pending failed transactions or independent chain-log audit was obtained. Fills alone cannot establish the forecasting model, fair probabilities at entry, or a follower's achievable returns.

**Assessment for a new strategy**

This record supports studying weather trading. It does not support targeting a 93% hit rate, buying every cheap outcome, or copying after his fills. A closer description of the observed behavior is: accumulate differently sized positions across temperature buckets, realize some gains through sales, accept many cheap losses, and earn enough on the winners to cover losses and fees.

For a reproducible successor, the missing evidence is an entry rule with contemporaneous station-level forecast probabilities and executable book prices. A prospective paper study should freeze that rule, log the exact forecast vintage, score the full distribution against the contract's resolution source, group correlated buckets, and measure net returns with realistic liquidity. This audit does not authorize a live deployment or establish that the historical edge still exists.

**Files**

- `charts.html`: standalone interactive P&L and price-band charts; works without an internet connection.
- `positions.csv`: all 2,202 served, unique token positions and matched activity.
- `events.csv`: all 677 grouped event baskets.
- `trades.csv`: all raw 33,536 trade-feed rows.
- `cities.csv`, `price-bands.csv`, `daily-pnl.csv`, `collateral-flows.csv`.
- `summary.json`: computed metrics and largest winners/losers.
- `raw/`, `*-coverage.json`: source data, request provenance and pagination coverage.
"""
(OUT / 'REPORT.md').write_text(report, encoding='utf-8')

fig = make_subplots(rows=2, cols=1, vertical_spacing=.18,
                    subplot_titles=('Cumulative public P&L: fees and income separated', 'Position P&L by lifetime weighted average BUY price'))
xs = [dt.datetime.fromtimestamp(p['timestamp'], dt.timezone.utc) for p in curve]
for field, name, color in [('trade_pnl','Before trading fees','#94a3b8'),('position_pnl','After trading fees','#60a5fa'),('economic_pnl','After fees + wallet income','#34d399')]:
    fig.add_trace(go.Scatter(x=xs, y=[p.get(field) for p in curve], name=name, line={'color':color,'width':2.3}, hovertemplate='%{x|%Y-%m-%d UTC}<br>$%{y:,.2f}<extra>%{fullData.name}</extra>'), row=1,col=1)
bands = s['price_bands']
fig.add_trace(go.Bar(x=[x['price_band'] for x in bands], y=[x['pnl'] for x in bands], name='After-fee position P&L', marker_color='#60a5fa', customdata=[[x['n'],x['win_rate']*100] for x in bands], hovertemplate='%{x}<br>P&L $%{y:,.2f}<br>%{customdata[0]} positions<br>%{customdata[1]:.1f}% profitable<extra></extra>'),row=2,col=1)
fig.update_layout(template='plotly_dark', height=890, title={'text':'jjavi — public record, retrieved 11 November 2026','x':.04}, margin={'l':75,'r':30,'t':110,'b':60}, paper_bgcolor='#101826',plot_bgcolor='#101826',legend={'orientation':'h','y':1.06,'x':0},font={'family':'Arial','size':13})
fig.update_yaxes(tickprefix='$',tickformat=',.0f')
fig.update_xaxes(title_text='UTC daily chart observations; intraday drawdown not measured', row=1,col=1)
fig.update_xaxes(title_text='Price band attribution includes early sales; not a prospective rule', row=2,col=1)
chart = fig.to_html(full_html=False, include_plotlyjs=True, config={'responsive':True,'displaylogo':False})
page = '''<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>jjavi public-record study</title><style>body{background:#101826;color:#e2e8f0;font:16px/1.55 Arial,sans-serif;margin:0 auto;max-width:1250px;padding:24px}a{color:#93c5fd}.note{padding:18px;background:#1e293b;border-radius:10px}p{max-width:1000px}</style></head><body><h1>jjavi: profitable history, a different story from the tweet</h1><p>Official after-fee position P&amp;L: <strong>$59,406.33</strong>. With wallet income: <strong>$61,638.28</strong>. About <strong>25.9%</strong> of served position tokens were profitable. Last trade: <strong>19 August 2026</strong>.</p><p class="note">All cursor feeds were exhausted. Source reconciliation is incomplete: raw activity cash flows differ from official position P&amp;L by $342.44, and nine traded token IDs are absent from served positions. The report documents these gaps. These charts describe this wallet's historical results; they do not reconstruct its original forecasts or a follower's achievable fills.</p><p><a href="REPORT.md">Full report</a> · <a href="positions.csv">Positions CSV</a> · <a href="events.csv">Event baskets CSV</a> · <a href="trades.csv">Trade fills CSV</a></p>''' + chart + '''<p>The approximately 2.7 million volume headline is <strong>shares</strong>; the official stats' dollar turnover is approximately $480,000. The price-band chart attributes each token's lifetime P&amp;L to its observed weighted-average buy price, including early sales. Seven overlapping open/closed token rows were counted once. Fees are not subtracted twice.</p></body></html>'''
(OUT / 'charts.html').write_text(page, encoding='utf-8')
print(f'Report: {OUT / "REPORT.md"}')
print(f'Charts: {OUT / "charts.html"}')
print(f'Whole-wallet activity P&L: {trading_cash:.6f}; difference vs official {trading_cash-official["position_pnl"]:.6f}')

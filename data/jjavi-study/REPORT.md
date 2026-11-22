jjavi: complete accessible public-record study
Snapshot: 11 November 2026, Africa/Nairobi. Wallet: `0x6ff2cb14da8be7eb57541d250a0196c5f295f140`.

**Finding**

The official API supports a historically profitable account: +$59,406.33 in position P&L after fees, plus $2,231.95 in rebates/rewards/yield, for +$61,638.28 before any external costs. The record does not support a 93% overall profitable-position rate. It shows a mixed approach with many losing cheap positions, larger profitable positions, purchases of multiple buckets, and substantial early selling. The forecasting rule that selected those positions is not public.

This study exhausted the available public cursor feeds. That is different from an independently complete on-chain accounting audit: the exact source discrepancies below remain unresolved.

**Sources and reproducibility**

- [Public profile](https://polymarket.com/@jjavi).
- [Official account stats](https://data-api.polymarket.com/v2/user-stats?user=0x6ff2cb14da8be7eb57541d250a0196c5f295f140).
- [Official API contract](https://data-api.polymarket.com/v2/openapi.json), saved in `raw/openapi.json`.
- Public activity, trades, taker-filtered trades, CLOSED positions, OPEN positions with archived markets included and no dust floor, and a separate REDEEMABLE_LOST coverage check.
- Feeds start at `start=1`; the end timestamp is fixed in `snapshot.json`. All cursor filters were preserved. Raw pages include URL, retrieval time, pagination and original response; coverage files include SHA-256 hashes. Every walk ended at `has_more=false` / no next cursor.
- Commands from the repository root: `python scripts/study-jjavi.py fetch`, `python scripts/study-jjavi.py takers`, `python scripts/study-jjavi.py analyze`, then `python scripts/jjavi-report.py`. The report/chart dependency is isolated in this directory's `vendor/` folder.

No wallet credentials were loaded and no orders or server settings were changed.

**Coverage**

| Measure | Result |
| --- | --- |
| Activity rows | 34,155 |
| Trade-feed rows, including maker and taker | 33,536 |
| Trade rows in activity feed | 33,538 |
| Distinct condition IDs in trade feed | 2108 |
| Unique served position tokens after overlap removal | 2202 |
| First trade, UTC | 2026-05-17T10:14:28+00:00 |
| Last trade, UTC | 2026-08-19T12:30:43+00:00 |
| Last activity, UTC | 2026-09-01T17:01:24+00:00 |
| Position value reported now | $0.00 |

There were no November trades in these exhausted feeds. The final trade was August 19 at 15:30:43 EAT; the last activity was a September 1 redemption. This finding applies to this wallet, not any undiscovered wallets controlled by the same person.

**Profit and volume: correct units**

| Metric | Official API result |
| --- | --- |
| Compatibility profile/chart profit before trading fees | $68,351.95 |
| Trading fees already charged in position P&L | $8,945.62 |
| Position P&L after fees | $59,406.33 |
| Maker rebates | $686.09 |
| Taker rebates | $975.70 |
| Rewards and yield | $570.17 |
| Economic P&L including wallet income | $61,638.28 |
| Cumulative traded shares, stats snapshot | 2,682,233.56 shares |
| USD turnover, same stats snapshot | $479,504.93 |

The approximately 2.7 million volume headline is shares in this API, not $2.7 million. Its USD turnover is approximately $480,000. Turnover recycles capital and is not a bankroll or an ROI denominator. Fees are not subtracted a second time from position P&L. External hosting, data, financing and tax costs are not included in the official economic result.

**The win-rate claim**

Across 2,202 unique position tokens: 571 were profitable, 1,615 lost money and 16 were flat. The profitable-position rate, including flats in the denominator, is **25.9%**. A token position aggregates its complete served lifetime; it is not one fill, one order or an independent bet.

The CLOSED endpoint alone is heavily biased toward redeemed/sold positions. Losing resolved tokens often remain held at a zero price, and therefore appear OPEN/REDEEMABLE. Including those losses is essential. Seven dust positions appeared in both OPEN and CLOSED with matching total P&L; they were counted once, retaining the OPEN representation of residual basis. The separate lost-token walk duplicates the OPEN set here and was not added again.

Grouping siblings by city, target date and high/low market type (other markets by parent event) gives 677 baskets: 302 profitable, 369 losing, 6 flat; **44.6%** profitable. Even these baskets can be correlated across cities and weather systems.

Average profitable position: +$320.22. Average losing position: -$76.43. Position profit factor: 1.48. The account made money through payoff sizes as well as selection; a high hit rate was not necessary.

**Entry prices and where profits came from**

The median individual BUY fill price was 3.0 cents. Many fills were tiny: the median BUY fill cash amount was $0.31. Fills are pieces of executions; that is not the median order size.

The following buckets use each token's share-weighted average of all observed BUY fill prices. P&L is the served token's full lifetime total, including early sales. They do not measure a pure hold-to-settlement strategy or show that a price band alone causes profit.

| Average buy-price band | Positions | Profitable | Total P&L |
| --- | --- | --- | --- |
| <1c | 361 | 1.7% | +$2,745.39 |
| 1-5c | 503 | 7.2% | +$12,381.62 |
| 5-10c | 255 | 8.6% | +$1,874.20 |
| 10-25c | 413 | 24.9% | +$1,568.35 |
| 25-50c | 447 | 49.2% | +$29,781.42 |
| 50-75c | 156 | 80.1% | +$10,664.26 |
| 75-90c | 54 | 87.0% | +$310.62 |
| 90-100c | 13 | 92.3% | +$80.50 |

Approximately half of the reconstructed net position profit came from the **25–50 cent** band, despite the focus on spectacular penny entries. Some token attribution is imperfect as described under reconciliation.

**Sizing, execution and exits**

- Median cumulative purchases per position token: $43.85; maximum: $2,068.88.
- Median cumulative purchases per event basket: $251.26; maximum: $3,563.33. These are cumulative purchases, not maximum simultaneous inventory at risk.
- Median distinct positions per basket: 3; maximum 11. Multiple buckets must be evaluated together.
- At least 722 position tokens had SELL activity, across 399 baskets. The activity feed includes 3,394 SELL fills. An implementation that always holds every purchase to settlement would omit this observed behavior.
- The API taker-only filter returned 3,138 of 30,142 BUY fills (10.4%), but 82.9% of BUY dollar notional. Small fills dominate counts; larger purchases dominate money. The remaining rows were excluded by the taker filter. This is API classification, not a reconstruction of submitted order types, cancellations or queue position. The public bio's market-buy warning should not be used as proof of a uniform historical execution policy.
- For daily temperature tokens with matched buys, 1,113/2,187 first entered on the target UTC date, 850 one UTC calendar date earlier, and 219 two earlier. This is UTC date arithmetic, not each station's local-day cutoff or an exact hours-to-settlement calculation. It shows that the history includes advance positioning rather than solely last-minute observation trades.
- The activity feed reports three collateral deposits totaling $6,257.10, including $6,000 before the first trade, and withdrawals totaling $68,224.30. These are reported collateral movements, not an independent audit of all capital sources. No capital ROI is asserted.

**Cities**

| City | Baskets | Profitable baskets | Position P&L |
| --- | --- | --- | --- |
| London | 146 | 61.0% | +$24,443.17 |
| Munich | 54 | 61.1% | +$10,515.39 |
| Paris | 98 | 44.9% | +$9,218.18 |
| Amsterdam | 59 | 35.6% | +$6,135.99 |
| New York City | 90 | 44.4% | +$3,595.92 |
| Milan | 38 | 60.5% | +$3,493.08 |
| Madrid | 74 | 32.4% | +$2,710.69 |
| Warsaw | 10 | 50.0% | +$600.35 |
| Toronto | 34 | 41.2% | +$468.28 |
| Wellington | 6 | 16.7% | +$31.57 |

London, Munich and Paris contributed most of the reconstructed profit. The small samples in other cities do not establish which cities should be selected prospectively. These are historical attributions, not a validated city-selection rule.

**Wins, losses and concentration**

Largest profitable positions:

| Position / outcome | Cumulative buys | Sales | Redemptions | API total P&L |
| --- | --- | --- | --- | --- |
| Will the highest temperature in Munich be 24°C on August 6? / Yes | $41.15 | $569.07 | $4,355.35 | +$4,883.28 |
| Will the highest temperature in Paris be 31°C on August 15? / Yes | $209.99 | $0.00 | $4,052.36 | +$3,842.42 |
| Will the highest temperature in London be 32°C or below on June 23? / Yes | $74.92 | $3,657.70 | $0.00 | +$3,582.82 |
| Will the highest temperature in Madrid be 30°C or below on August 15? / Yes | $65.59 | $937.91 | $2,637.64 | +$3,509.96 |
| Will the highest temperature in Paris be 35°C or below on June 23? / Yes | $77.79 | $2,959.44 | $0.00 | +$2,881.69 |

Largest losing positions:

| Position / outcome | Cumulative buys | Sales | Redemptions | API total P&L |
| --- | --- | --- | --- | --- |
| Will the highest temperature in London be 35°C on August 13? / Yes | $1,997.20 | $85.29 | $0.00 | -$1,911.87 |
| Will the highest temperature in Amsterdam be 34°C on August 13? / Yes | $1,881.85 | $221.94 | $0.00 | -$1,659.90 |
| Will the highest temperature in Milan be 35°C on August 14? / Yes | $2,068.88 | $485.81 | $0.00 | -$1,583.07 |
| Will the highest temperature in Milan be 35°C on August 11? / Yes | $1,386.72 | $14.99 | $0.00 | -$1,371.73 |
| Will the highest temperature in Munich be 27°C on August 7? / Yes | $1,187.62 | $0.00 | $0.00 | -$1,187.61 |

Individual losses can be offset by other buckets in the same event. The worst net basket was daily high / Paris / 2026-08-18 at -$1,529.55; the best was daily high / Munich / 2026-08-06 at +$3,923.81.

The ten best token positions contributed 50.1% of overall net position profit. That is a concentration statistic, not the fraction of all winning proceeds. The daily-sampled position-P&L series showed a maximum drawdown of $2,388.95, from August 7 to August 8 on the UTC observation grid. Intraday drawdown can be larger. This is dollar drawdown in cumulative P&L, not a percentage of account equity.

**Monthly changes in the official daily chart**

| UTC chart-sampling month | Change in after-fee position P&L |
| --- | --- |
| 2026-05 | +$6,340.19 |
| 2026-06 | +$10,933.19 |
| 2026-07 | +$25,006.90 |
| 2026-08 | +$17,228.20 |
| 2026-09 | -$102.15 |
| 2026-10 | +$0.00 |
| 2026-11 | +$0.00 |

Daily observations include marked inventory, may carry older source blocks forward, and can assign a boundary day's change to the next UTC month. These are changes between chart samples, not a cash-settlement ledger. The chart is flat for November because the sampled wallet has no new trades then.

**Reconciliation and limits**

1. Deduplicated position total P&L sums to $59,406.37, within $0.05 of the official $59,406.33. Position columns are rounded; the small aggregate difference is consistent with rounding but was not forced to zero.
2. The trade feed contains 33,536 rows; activity contains 33,538 TRADE rows, two additional tiny BUY prints. One pair of trade rows has identical exposed fields. There is no unique public log index on those rows, so no arbitrary fill deduplication was performed. Endpoint raw pages remain available.
3. Official stats use a canonical 33,439 trade count and approximately $479,505 cash turnover; the raw all-roles trade walk contains approximately $480,729 principal. These source counts are not identical. The stats snapshot's source timestamp is carried forward in the daily curve; independent API routes are not an atomic snapshot.
4. Sixty-six activity trade rows touch nine token IDs absent from the served position set. Historical tokens, market identity and any migration/allocation effects are not fully reconciled. Several large per-token cash-vs-P&L discrepancies occur around August 9–11. We do not assign an unverified explanation.
5. Summing raw activity sales + redemptions + merges - purchases gives **$59,748.76**, $342.44 above official after-fee position P&L. This difference is unresolved. Consequently the account's exact net profit is not independently verified by this study; the official result remains the primary reported figure. No invented balancing adjustment was added.
6. Per-token cash reconstruction excludes allocation of the two MERGE transactions; their $1,189.62 cash proceeds are included at whole-wallet level. Allocating a paired merge wholly to one outcome would distort its return. Missing native acquisition records also limit per-token reconstruction.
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

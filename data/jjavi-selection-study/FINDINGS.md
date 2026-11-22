jjavi: selecting and managing weather positions
Research snapshot: 11 November 2026 (Africa/Nairobi). Uses the frozen first-stage public-wallet dataset.

**Result**

The observable behavior is a combination of frequent small purchases, much larger active acquisitions, positions across several temperature buckets, and discretionary-looking reductions over hours. The evidence supports rejecting a uniform “buy pennies, sell at 2x” interpretation. It does not reveal the proprietary forecast signal or establish a reproducible profitable entry rule.

The first study found approximately $59,406 after trading fees in official position P&L. Its unresolved $342.44 whole-wallet cash-flow difference, nine unmatched token IDs and other source limitations still apply. This research does not turn those figures into an independently audited accounting result.

**What we can observe with high confidence**

| Question | Observed result | Interpretation |
| --- | --- | --- |
| Does he enter once? | 1,518/2,202 positions had multiple purchase clusters (68.9%). | Building positions over time is common. Clusters are a time heuristic, not identified orders. |
| Does he automatically average down? | Later purchases above the initial cluster price: $83,630.55; below it: $22,059.62. | The history is not dominated by adding only at lower prices. This does not identify his reason for adding. |
| Is the exit always 2x? | Only 43/709 clean first-sale observations were 1.8–2.2x acquisition cost. | A universal first-profit-taking threshold around 2x is not supported. |
| Does he cut losing positions? | 221/709 clean first sales were below 99% of acquisition cost. | He sometimes sells at a loss, while many other losing positions go to zero. |
| Does he sell partially? | 485/709 first sale clusters reduced less than 95% of prior inventory. | Partial reductions are common among positions he sold. |
| Does he buy again after selling? | 216/709 clean sold positions had a later purchase. | A one-entry, one-exit model misses observed reentries. |
| Does he recover cost and keep shares? | 155/2151 clean positions recovered cumulative purchase cash while meaningful shares remained. | This occurs, but is not a universal rule. |

For the 709 clean positions with sales, median time from first purchase to first sale was **10.61 hours**. The median first observed net sale proceeds per share were **1.164x** the position's weighted acquisition cost immediately before that sale. The median first-sale cluster reduced **37.0%** of inventory. These are conditional descriptions of sold positions, not recommended targets or evidence that those levels were optimal.

Acquisition basis uses reported purchase cash and shares. It includes fees already present in the reported amounts, without deducting them twice. Clean management reconstruction excludes 51 positions with cash/P&L differences above $0.10, a merge, ambiguous same-second buys and sells, or inconsistent inventory. A “meaningful” retained holding for cash recovery means at least five shares and at least 5% of cumulative acquired shares at that instant. A later new purchase can put cash at risk again.

**The small fills do not describe where most money was deployed**

| BUY fill size, principal | Fill count | Share of fills | Share of purchase dollars | Taker-filter share of dollars |
| --- | --- | --- | --- | --- |
| 2-50 USD | 5,677 | 18.8% | 18.5% | 39.7% |
| <2 USD | 23,268 | 77.2% | 2.9% | 5.6% |
| >=50 USD | 1,197 | 4.0% | 78.6% | 95.8% |

Purchases below $2 made up most fill counts but a small fraction of dollar purchases. Purchases of at least $50 represented only about 4% of fills but approximately 79% of purchase dollars; approximately 96% of their notional was returned by the API's taker-only filter. Fills can be pieces of an execution, so these are not order sizes.

This supports a working hypothesis of separate small-ticket and larger active-acquisition behavior. It does not prove that a bot generated the small fills, that every excluded-taker row was a particular limit-order type, or that the large trades used a particular weather model.

Of 851 positions whose first observed purchase cluster averaged below 5c, only 3 finished with a lifetime average buy price of at least 25c. Thus the profitable 25–50c positions from the first report were generally not penny entries simply scaled all the way up. The cheap-ticket component and the moderate-price component should be studied separately.

**Entry timing and evolution**

For 1,999 daily-high token positions mapped to a local timezone, 1,116 first bought on the target local calendar date, 778 the previous local date, and 102 two dates earlier. Three first purchases fall after the target date; source timing/enrichment anomalies were not silently corrected. These are token positions, not independent weather days.

In the 23-event metadata sample, the median first fill occurred approximately 37.2 hours after Gamma's event start timestamp. This sample does not support a rule that he invariably fills immediately on market creation. A first fill also does not tell us when a resting order was originally submitted. Gamma's displayed noon end timestamps were not treated as the weather day's true observation cutoff.

| Month of first purchase | Positions | Median cumulative purchases per position | Median lifetime average buy price |
| --- | --- | --- | --- |
| 2026-05 | 314 | $15.00 | 4.4c |
| 2026-06 | 488 | $27.85 | 5.4c |
| 2026-07 | 881 | $65.42 | 14.1c |
| 2026-08 | 519 | $112.34 | 15.2c |

By dollar notional, taker-filtered BUYs rose from approximately 49% in May to approximately 88% in July and 87% in August. The observed sizing and execution mix evolved. We cannot assume the account followed one unchanged recipe throughout its history.

**Case studies: what selected winners hide**

The following use the whole city/date basket and matched official Gamma terminal outcomes. Winners and losers were selected for illustration after observing results; they are not an unbiased validation sample.

**London, 2026-06-23 — whole basket $2,804.47**

| Bucket | Held outcome | Purchases | Sale receipts | Lifetime P&L | Terminal payout per share |
| --- | --- | --- | --- | --- | --- |
| Will the highest temperature in London be 32°C or below on June 23? | Yes | $74.92 | $3,657.70 | $3,582.82 | 1 |
| Will the highest temperature in London be 35°C on June 23? | Yes | $718.30 | $401.77 | -$316.52 | 0 |
| Will the highest temperature in London be 34°C on June 23? | Yes | $395.25 | $132.80 | -$262.44 | 0 |
| Will the highest temperature in London be 33°C on June 23? | Yes | $165.31 | $0.00 | -$165.30 | 0 |
| Will the highest temperature in London be 36°C on June 23? | Yes | $23.33 | $0.00 | -$23.32 | 0 |
| Will the highest temperature in London be 37°C on June 23? | Yes | $10.82 | $0.00 | -$10.76 | 0 |

The headline-style low-tail winner generated substantial sale proceeds before redemption, while the other buckets lost money. The winning token also ultimately settled at $1, so those early sales gave up some terminal upside in exchange for earlier cash and reduced exposure. That is not proof the exit was mistaken when made.

**Munich, 2026-08-06 — whole basket $3,923.81**

| Bucket | Held outcome | Purchases | Sale receipts | Lifetime P&L | Terminal payout per share |
| --- | --- | --- | --- | --- | --- |
| Will the highest temperature in Munich be 24°C on August 6? | Yes | $41.15 | $569.07 | $4,883.28 | 1 |
| Will the highest temperature in Munich be 26°C on August 6? | Yes | $538.32 | $0.00 | -$538.23 | 0 |
| Will the highest temperature in Munich be 25°C on August 6? | Yes | $343.89 | $0.00 | -$343.83 | 0 |
| Will the highest temperature in Munich be 27°C on August 6? | Yes | $268.78 | $204.99 | -$63.78 | 0 |
| Will the highest temperature in Munich be 23°C on August 6? | Yes | $6.44 | $0.00 | -$6.43 | 0 |
| Will the highest temperature in Munich be 28°C on August 6? | Yes | $3.51 | $0.00 | -$3.51 | 0 |
| Will the highest temperature in Munich be 29°C or higher on August 6? | Yes | $2.48 | $0.00 | -$2.48 | 0 |
| Will the highest temperature in Munich be 22°C on August 6? | Yes | $1.21 | $0.00 | -$1.20 | 0 |

The 24-degree bucket means 24 degrees Celsius, not a 24-cent entry. That token was acquired for about $41 at an average price below one cent. Partial sales returned about $569 and the remaining winners were redeemed. Its roughly $4,883 profit shrank to roughly $3,924 after the other seven buckets. The largest cash allocation was not the bucket that produced the largest win.

**London, 2026-08-13 — whole basket $533.10**

| Bucket | Held outcome | Purchases | Sale receipts | Lifetime P&L | Terminal payout per share |
| --- | --- | --- | --- | --- | --- |
| Will the highest temperature in London be 34°C on August 13? | Yes | $1,153.63 | $998.04 | $2,647.99 | 1 |
| Will the highest temperature in London be 35°C on August 13? | Yes | $1,997.20 | $85.29 | -$1,911.87 | 0 |
| Will the highest temperature in London be 36°C on August 13? | Yes | $116.80 | $0.00 | -$116.72 | 0 |
| Will the highest temperature in London be 33°C on August 13? | Yes | $82.99 | $0.00 | -$82.98 | 0 |
| Will the highest temperature in London be 32°C on August 13? | Yes | $3.33 | $0.00 | -$3.33 | 0 |

The 34-degree bucket gained about $2,648, while the 35-degree bucket lost about $1,912. Other buckets reduced the final result further, to about $533. This is a distribution of bets, not a single highly accurate temperature call.

**Paris, 2026-08-18 — whole basket -$1,529.55**

| Bucket | Held outcome | Purchases | Sale receipts | Lifetime P&L | Terminal payout per share |
| --- | --- | --- | --- | --- | --- |
| Will the highest temperature in Paris be 26°C on August 18? | Yes | $953.22 | $0.00 | -$953.20 | 0 |
| Will the highest temperature in Paris be 28°C on August 18? | Yes | $340.82 | $38.92 | -$301.90 | 0 |
| Will the highest temperature in Paris be 25°C or below on August 18? | Yes | $217.72 | $0.00 | -$217.71 | 0 |
| Will the highest temperature in Paris be 27°C on August 18? | Yes | $438.95 | $382.22 | -$56.74 | 1 |

He sold the eventual winning 27-degree token for less than its acquisition cost and lost heavily on 26 degrees. This event contradicts any claim that his management consistently protects against forecast errors or always exits the right bucket.

**Milan, 2026-08-14 — whole basket -$1,354.35**

| Bucket | Held outcome | Purchases | Sale receipts | Lifetime P&L | Terminal payout per share |
| --- | --- | --- | --- | --- | --- |
| Will the highest temperature in Milan be 35°C on August 14? | Yes | $2,068.88 | $485.81 | -$1,583.07 | 0 |
| Will the highest temperature in Milan be 34°C on August 14? | Yes | $146.87 | $0.00 | $253.22 | 1 |
| Will the highest temperature in Milan be 36°C on August 14? | Yes | $24.50 | $0.00 | -$24.50 | 0 |

Sales of the losing 35-degree token recovered about $486 that would have had zero terminal value. Nevertheless, the whole event still lost about $1,354. Loss reduction and overall profitability are different measurements.

For the five illustrative baskets, the sold-share comparison asks what the exact shares sold would have paid at terminal resolution. It does not simulate a tradable alternative portfolio: holding those shares changes available capital, exposure and potentially later decisions. It must not be used to conclude that always holding or always selling would improve the strategy.

**Can we identify the forecast model?**

I retrieved archived individual ECMWF IFS and GFS runs for 14 sampled events, using the contract's airport coordinates and elevation from the Aviation Weather Center. The primary sample was specified without using P&L: the first and middle eligible daily-high event in each London/Paris/Munich month in June–August. An eligible event had a first fixed five-minute purchase window costing at least $10. Five additional winner/loser examples were requested separately.

Runs were initialized at least eight hours before that first purchase window, with a run no later than local midnight so that the entire target day was covered. The eight-hour lag is an assumption to avoid obvious lookahead, not proof of the exact historical publication time. Forecast hours were requested as UTC epoch seconds and converted with IANA timezones; no reliance was placed on the provider's current-day timezone abbreviation.

The result is an exploratory comparison, not a model identification or trading backtest:

| Measure | Count |
| --- | --- |
| Primary events requested | 18 |
| Primary events with complete, clean, matched comparisons | 12 |
| Dominant initial YES bucket within 1C of ECMWF point maximum | 6 |
| Dominant initial YES bucket within 1C of GFS point maximum | 4 |
| Within 1C of either point forecast | 7 |
| Within 1C of both point forecasts | 3 |
| Models disagree by at least 2C in usable primary events | 4 |

For an exact-degree bucket, distance is absolute difference from its labeled temperature. For an open-ended tail, distance is zero for a point estimate on the included side and distance to the labeled boundary otherwise. This one-degree diagnostic is not an estimated probability. “Dominant” means largest cash allocation in the initial window, not his largest eventual share holding or the final winner.

The archive returned capacity errors for some requests despite bounded, slower sequential retries; 9 requested event forecasts remained unavailable. Some fetched samples also had token/position reconciliation problems and were excluded. Availability and reconciliation exclusions can bias this small sample. We did not substitute reanalysis, final observations or stitched hindsight weather for unavailable pre-entry runs.

A global model's hourly maximum at the nearest grid cell is not the final station's observed daily maximum, and models can have station-specific biases. Older full-day runs also omit information from later runs and intraday observations. The current comparisons therefore do not establish which model he used, whether his probabilities were calibrated, or that buying the model's nearest bucket is profitable.

**A working description, with confidence levels**

| Component | Confidence | What the record supports |
| --- | --- | --- |
| Multiple buckets and unequal sizing | High | Several outcomes are held for the same weather event; large payout exposure can come from a cheap, low-cash ticket. |
| Position building and partial reductions | High | Repeated acquisitions, partial sales and reentries are directly observed. |
| A uniform 2x first exit | Not supported | Only a small minority of first-sale observations cluster near 2x cost. |
| Automatic martingale sizing | Not established | Later purchases above the initial price substantially exceed purchases below it; exact triggers are unknown. |
| Small-ticket versus large active-trade components | Plausible | Fill counts and dollar allocation have very different execution profiles. |
| Forecast distribution or station-bias advantage | Plausible, unproven | Consistent with weather specialization, but no original signals or probability estimates were recovered. |
| A particular weather provider or AI model | Unknown | Two archived point forecasts and a small sample cannot identify the original signal. |
| Profitable copying or a ready-to-deploy clone | Not established | Historical executable books, latency and contemporaneous signals are missing. |

**Concrete next experiment**

The next defensible task is a prospective paper study with two separately reported components: cheap-tail bids and larger forecast-driven acquisitions. The present research does not establish that the two share the same entry rule.

For each component, log the exact airport/rules and local-day boundary; model initialization and actual retrieval time; station observations already available; a probability for every temperature bucket; executable bid/ask depth; filled and unfilled decisions; and event-level worst-case exposure. Use a forecast-error distribution calibrated only on earlier data, not a hand-assigned confidence score. Model point maxima alone are insufficient.

Compare frozen exit policies on the same new opportunities: holding, partial cost recovery, and reducing a position when its estimated value falls below the executable sale bid after costs. Treat a fixed 2x exit as a hypothesis, not jjavi's recovered rule. Assess the full basket, fees and realistic fills; do not select only the profitable cities or example trades after seeing outcomes.

No live changes were made. This research supplies observed behavior and testable hypotheses, not a verified profitable replacement strategy.

**Methods and files**

The primary purchase/sale cluster uses consecutive same-token, same-side fills with gaps of at most 60 seconds. It identifies observed activity batches, not submitted orders. A sensitivity check using fixed-span 10-, 60- and 300-second windows found multiple purchase windows in 1,558, 1,526 and 1,479 positions respectively; the broad position-building finding survives that change.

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

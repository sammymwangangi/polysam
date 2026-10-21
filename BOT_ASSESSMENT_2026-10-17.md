SAMMY v0.9.1 assessment — 17 October 2026 (Africa/Nairobi)

Recommendation: preserve the project, pause $50 live experimentation, and spend the next bounded research period on reconciliation, valid measurement, and a frozen forward test. A dependable six-month profit stream is not established. The recent window results justify further inexpensive research, not increased stakes.

Scope: inspected the strategy, candle builder, settlement projection, live execution, pilot ledger, account handling, journal, configuration, and reporting code. Read the current paper and live ledgers, investigated today's losing market, and scanned all 21 top-level daily shadow journals through the existing settlement report and a separate read-only diagnostic. The nested data/data legacy journal and backup state files were not merged into performance totals; doing so without deduplication could count trades twice. Checked current primary-source documentation and research. TypeScript typecheck passed. No production code, settings, arming state, orders, or credentials were changed.

The bot was running while records were read. Numbers below describe inspected snapshots, not an immutable end-of-day export. No wallet transaction reconciliation was performed, so reported P/L is recorded ledger P/L, not independently verified account profit after every operating cost.

| Sample | Completed trades | Profitable trades | Recorded P/L |
| --- | ---: | ---: | ---: |
| Retained live, September 18–October 17 | 132 | 99 (75.0%) | -$302.49 |
| Current paper ledger, October 9–17 | 357 | 302 (84.6%) | +$97.23 |
| Today's live, October 17 | 8 | 7 (87.5%) | -$10.85 |
| Live since October 15, retrospectively matching current windows and excluding Friday | 15 | 14 (93.3%) | +$18.42 |
| All retained live retrospectively matching current windows and Friday exclusion | 37 | 34 (91.9%) | -$26.69 |

The full live history combines different stakes and exit settings; it is not a clean test of the current strategy. The 15-trade result uses $50 stakes, but is a selected retrospective subset rather than untouched validation. The historical 37-trade subset shows why variable sizing matters: a high win rate can coexist with negative dollar P/L.

The current schedule is 11:00–11:30, 12:20–12:50, 13:20–14:00, 21:00–21:30, and 22:00–23:00 EAT, with Friday excluded. Applying that selection retrospectively to the current paper ledger gives 73 trades and +$246.45. Those trades mix exit policies. Neither this subset nor its counterfactual hold-to-settlement results establish the performance of a newly frozen policy.

The paper ledger's profit factor is approximately 1.04. Its $97.23 gain on $35,700 cumulative stake is a small margin, vulnerable to execution differences and costs. Cumulative stake is turnover, not initial capital. The report's simple per-trade uncertainty interval includes negative returns and does not account for dependence between markets. Retained trade sums must be reconciled with cash history, starting balances, resets, fees and any dropped older records.

1. Today's loss

The losing live entry was Up at approximately 13:23:37 EAT in eth-updown-5m-1792232400. Requested stake was $50, recorded shares 53.537628, and recorded all-in cost about 93.39 cents per share. It resolved Down, losing the full $50.

The saved configuration has HOLD_TO_SETTLEMENT=true. engine.ts returns before all stop and chart/TWAP exit logic when this is enabled. A complete stake loss is therefore part of the selected policy, not evidence that a stop necessarily malfunctioned. Do not turn stops back on solely to explain this loss; compare complete, frozen exit policies.

The entry score was about 6.84 and strike-safety ratio about 2.27. These are rule outputs, not calibrated win probabilities. The paper entry context showed a supporting 30-second trend, an opposing 60-second trend, and mixed structure. A candle spanning only $0.06 in ETH was classified as strong bullish because its relative body occupied the full candle range; the previous $0.01-range candle was classified as bullish rejection. Investigate whether candle magnitude relative to volatility and feed resolution should matter, but do not add a filter from one losing example.

The saved LLM opinion at entry was a request error: its API key had been invalidated. Invalid opinions contribute zero score. A working LLM would not be a guarantee that this trade would have been avoided.

The paper position opened roughly 1.17 seconds before the live position. Recorded effective cost was about 91.32 cents for paper versus 93.39 cents for live. That comparison includes differing stake and accounting conventions; it is an execution-quality diagnostic, not a measured CPU bottleneck.

2. Candles and probability

sammyStrategy.ts already uses current and previous 15-second candles, 30- and 60-second trends, structure, short price impulses, and strike distance relative to estimated remaining volatility. Its score weights are hand-set. A score of 7 does not mean a 70% or 97% win chance.

settlementProjection.ts already contains another engine: a Chainlink-based projection of the final average and probUp. It assumes a 60-second averaging window, a two-second lag, and a short-lookback random-walk volatility model. It is observation-only and does not authorize entries. Validate those assumptions against each market's actual rules, missing observations, source/vendor changes, and official outcomes before using its probabilities.

The unmodified settlement report scanned 21 journals and found 2,036 markets with projection data. It used 1,990 outcomes after filling gaps with terminal-quote inference. It reported that a negative-model-edge filter would have removed losing trades. That recommendation is not sufficient evidence for enabling a live filter.

A separate diagnostic restricted outcome labels to the 800 markets with ledger-recorded official outcomes, derived tick times from market end minus remaining time, and matched only observations at or before entry. This addresses the observed difference between journal wall-clock timestamps and the calibrated market-clock entry timestamps. It does not make the sample independent or out of sample.

| Time remaining | Projection Brier score | Market midpoint Brier score | Markets |
| --- | ---: | ---: | ---: |
| 60 seconds | 0.0746 | 0.0734 | 798 |
| 45 seconds | 0.0499 | 0.0425 | 799 |
| 30 seconds | 0.0272 | 0.0216 | 798 |

Lower Brier score is better. The market benchmark was better at all three times. These are descriptive results on selected, recorded markets; no significance test or untouched validation was performed.

The negative-model-edge filter conclusion also changed: the corrected diagnostic's 42 SAMMY paper trades below zero modeled edge earned +$195.90, and its seven live trades below zero earned +$21.17. The original report had classified its below-zero subsets as losing. Time alignment and label selection materially affect the answer. Do not promote this filter based on the existing report.

A hypothetical model strategy also changes results under outcome selection. Those hypothetical fills use quoted asks and estimated fees, without realistic queue/depth, latency, full account constraints or selection correction. They are research leads only. The model currently provides no established trading edge.

At a 90-cent purchase price, nine wins and one total loss only break even before fees. Polymarket's current crypto fee formula increases the required win rate. Trade only when a conservatively estimated probability exceeds executable all-in cost by enough to survive estimation uncertainty and execution deterioration. With discretionary early exits, evaluate the entire policy's net P/L as well as settlement probability.

3. LLM use

The LLM is asynchronous and cannot sign orders, but its opinion already changes the strategy score: agreement can add up to 1.0 and disagreement subtract up to 1.25. It is not purely decorative commentary. It sees much of the same information as the rule engine; that is not automatically independent evidence.

The best near-term uses are inexpensive session summaries, structured loss and execution postmortems, anomaly triage, and suggested experiments that must pass offline and forward validation. Compare locked variants with and without its score adjustment. Keep live probability estimation, order decisions, risk budgets, sizing, emergency handling, and credential access in deterministic code. Do not grant additional authority or increase call frequency without measured incremental net value.

4. Engineering priorities

Keep and extend the existing useful controls: calibrated market time, stale-feed gates, depth validation, capped prices, restart disarming, persistent kill switch, and cautious handling of ambiguous buy responses.

First address platform compatibility. The repository pins @polymarket/client 0.10.0 and subscribes directly to legacy RTDS price topics. Current official documentation describes migration to authenticated PolyBolt reference feeds, with SDK support from 0.11.0 and planned removal of deprecated SDK price topics. This is a compatibility task, not a claim that today's loss was caused by deprecation. Preserve provider identity and USD/USDT semantics: blindly replacing the Binance stream with a default Chainlink stream changes the strategy's inputs.

Next reconcile fills, fees, cash movements, redemption receipts, and unresolved inventory. engine.ts records configured live stake as actualSpendUsd rather than independently reconstructing exact executed debit. livePilot.ts records a theoretical winning payout upon resolution, before proving redemption cash receipt. Track matched trades through confirmed or failed settlement; official documentation distinguishes these states. Retry and verify failed redemptions durably.

Make the daily loss budget a pre-trade worst-case reservation, including pending resolutions. The current entry check blocks when already-realized daily P/L reaches the cap. It does not guarantee losses cannot exceed $75: for example, an entry permitted while daily P/L is -$50 could lose another $50. A full $50 stake remains at risk under hold-to-settlement.

Audit the dependency on paper state. The real entry currently waits for successful paper simulation and paper risk eligibility before live preflight. An exhausted paper bankroll or failed paper simulation can block real entries. Separate observational paper behavior from explicitly intended live risk requirements, and revalidate the directional signal immediately before submission.

Measure feed receipt to signal, signing, submission acknowledgment and fill, including p50/p95/p99, quote deterioration, rejection causes and uncertainty recovery. The current loop is approximately one second and logging uses synchronous appendFileSync. Move bulky logging and dashboard work off the order path while preserving durable, ordered order-state records and bounded queues. Use an event-driven decision path where justified.

FOK can legitimately reject opportunities if the full order is unavailable. FAK permits partial execution but requires correct partial-fill and residual-inventory handling. Do not pursue fill rate by removing price limits, blindly retrying unknown fills, or spending away the edge.

5. Language and competition

Do not fund a whole Go, Rust or Elixir rewrite now. Profile the existing system first. A rewrite cannot remove network transit, venue processing, liquidity competition, stale signals or a negative expected return. Consider a small isolated component only if measurements identify local computation as a material bottleneck. Reliability and profitability must be tested separately from latency.

Public data and a more sophisticated model do not establish exclusive information. The OpenMarket preprint is a relevant caution: its BTC 15-minute experiment, using synchronized Binance/Polymarket data and a Rust pipeline, did not find an out-of-sample tradable edge. It does not prove SAMMY's ETH five-minute strategy cannot work.

6. Decision with limited resources

Set a fixed lab spending ceiling and a review date now. Keep essential living money outside that ceiling; if no loss-tolerant budget remains, use paper only. Past spending is not evidence that further spending is justified.

Freeze a versioned baseline: schedule, days, entry rules, exit policy, sizing and LLM treatment. Keep a separate future chronological test and log all attempted variants. Record configuration changes with timestamps. Use all opportunities, including rejected and skipped ones, to study behavior without selecting only winners.

A 30-day paper-first review period with roughly 200–300 settled opportunities is an initial checkpoint, not automatic statistical proof. Require positive net expectancy after realistic fees, execution slippage and operating costs, with uncertainty assessed by day/session blocks, acceptable drawdown, correct accounting, and no unresolved order-state failures. If the budget or deadline arrives before the evidence, stay on paper. A small apparent edge may need substantially more observations.

Only after credible evidence should minimal live stakes test paper-to-live differences. Never scale to recover earlier losses. A six-month survival probability would require reliable starting capital, true return distribution, correlated loss behavior, sizing and stop rules, activity, operating costs and model drift. Those inputs are not established here. Giving a numerical success probability would invent precision.

The SaaS idea should have its own small demand test. Journaling, transparent risk controls, replay, monitoring and execution tooling can be useful product hypotheses without promising profitable signals. Confirm willingness to pay and cost per customer before building a broad trading platform. Multiuser trading requires separate account state, secrets and per-user risk limits. Revenue is not assured because the software exists.

Sources consulted:

- [Polymarket fees](https://docs.polymarket.com/trading/fees): current fee formula and market-specific fee parameters.
- [Polymarket RTDS to PolyBolt migration](https://docs.polymarket.com/migrate/rtds-to-polybolt): authentication, topic mapping, vendor/currency changes and SDK compatibility.
- [Polymarket order types](https://docs.polymarket.com/trading/place-orders): FOK/FAK and changing execution prices.
- [Polymarket real-time order updates](https://docs.polymarket.com/trading/realtime-order-updates): matched, confirmed, retried and failed trades.
- [Node.js filesystem documentation](https://nodejs.org/api/fs.html#synchronous-example): synchronous filesystem operations block the event loop.
- [OpenMarket preprint, July 2026](https://arxiv.org/abs/2607.26245): a separate BTC 15-minute experiment with a null out-of-sample result.
- [Bailey et al., The Probability of Backtest Overfitting](https://www.davidhbailey.com/dhbpapers/backtest-prob.pdf): selection across many tested configurations undermines apparent backtest performance.


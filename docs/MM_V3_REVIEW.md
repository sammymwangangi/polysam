# MM v3 correction and evaluation — 2026-11-11

## User-requested unlimited paper run

The user subsequently requested another run with no paper limits. `MM_UNLIMITED_PAPER=true` now disables daily, overall and per-market loss limits, bankroll exhaustion, inventory/share caps, the 48-hour expiry, sample-count limits and the negative-P&L rejection stop. Quote size remains 20 shares and paper equity continues to track all gains/losses, including negative balances. The experiment remains paper only and requires `REAL_ACCOUNT_MODE=off`. Manual stop, data freshness, entry/hedge economics and execution/accounting checks still apply. This setting does not enable any live execution.

The previous halted run is archived intact before the fresh unlimited run starts. Its losses are not counted as new-run results or erased from the archive. The bounded-evaluation sections below describe the earlier configuration and remain available when unlimited mode is false.

## Screenshot follow-up: evaluation remains halted

The first v3 run settled four market records with three fills, no completed pairs and net trading P&L of -$11.2974. ETH contributed -$11.30; the 0.01-share BTC position contributed +$0.0026. No result has been deleted or reset.

The screenshot exposed additional defects: settled maker cards remained visible, their fills were listed again beside ledger fills, and tiny quantities rounded to zero. These are corrected. Share-weighted markouts now match the evaluation report. The hedge description now says that a hedge is conditional, rather than promising that a leftover will be closed.

The original risk calculation incorrectly treated every bid commitment as a possible loss simultaneously. The corrected bound evaluates both settlement outcomes: if Up wins, Down bids can lose their cost, while filled Up bids add payout minus cost; the reverse holds for Down. It includes bids awaiting cancellation and keeps their full cash commitments as a separate liquidity check. Proposed pairing bids now undergo cash and incremental-risk admission too. Tests enumerate possible partial fills to verify the bound.

The old halt did not save its trigger values, so the exact threshold reading cannot be reconstructed from the ledger. Its original reason remains persisted. Future automatic halts save timestamp, daily and overall worst-case P&L, and committed cash. The report labels this run HALTED_RISK_REVIEW_REQUIRED. The process may serve the corrected dashboard, but quoting remains halted; there is no automatic reset or budget increase.

These defects do not explain away the losses. Quote-time hedgeability is not fill-time hedgeability. The entry rule still lacks a demonstrated timing edge, and rejecting a losing hedge leaves the original inventory exposed. The candidate has no basis for promotion or claims of competitive performance.

The previous baseline and V2 experiments failed their paper evaluation. Their ledgers are preserved. Their exact losses cannot be interpreted as verified live execution results because the old fill simulator overallocated some public prints. No historical results have been recalculated with invented replacement fills.

## Corrected behavior

- One finite trade-volume budget is allocated in price/time order. Only direct-token SELL prints are used as evidence for passive buys; complementary BUY prints are omitted rather than inferred twice.
- A trade below a simulated bid does not automatically fill the whole order. Missing, stale, malformed and unhealthy trade inputs cannot create fills.
- Same-price quantity reductions cancel the old order. Replacement bids wait for cancellation latency; orders already cancelling can still fill before acknowledgement.
- Pairing cannot round small leftovers up into new exposure. New exposure stops while unmatched inventory exists.
- FIFO lots determine unmatched cost; cheap old pairs cannot subsidise new expensive leftovers.
- Before an opening bid, the full opposite-side ask depth, including the verified market taker fee, must leave the configured edge. This is an admission check at quote time, not a guarantee that future hedge liquidity will remain available.
- Taker hedges require full depth, cancellation acknowledgement and a positive aggregate pair margin after fees. A rejected hedge can leave inventory exposed to settlement; it is not disguised as an exit.
- Paper cash and trading P&L exclude estimated rebates. Legacy reports retain their original accounting and cannot be appended to by v3.
- Active inventory is checkpointed on fills and every 250ms. Shutdown and restart preserve inventory for official settlement. A ledger append followed by a crash cannot settle the same slug twice. A hard crash can still lose events after the last successful disk write.
- Market fees and minimum constraints are fetched for each window. Unknown or unsupported parameters prevent quoting. The returned minimum is conservatively enforced as both shares and notional because the public API descriptions use inconsistent units; this restriction may reduce fills. It must be resolved against authenticated order validation before any live adapter is considered.
- The uncalibrated Binance fair-value proxy is disabled. Binance remains a freshness and movement detector, not the settlement source.

## Bounded candidate

`deploy/lab/lab-env-mm3` defines a fresh paper candidate on ETH/BTC 5m, port 8497. These are explicit engineering limits, not optimized or proven profitable parameters:

- $1,000 simulated starting cash; 20-share quotes; 2-cent minimum pair margin.
- $20 worst-case spending/inventory budget per market, $25 daily loss budget, $50 overall evaluation loss budget. Reservations include in-flight bids; the overall budget is not reset by a restart.
- At most 400 filled market records or 48 hours from the first evaluation start. The expiry and halt state survive restarts.
- Nonpositive trading P&L after 30 filled market records rejects the candidate automatically. A stop file, `lab/run/mm3/STOP_MM`, halts quoting. Existing simulated inventory remains pending official settlement.
- Raw received market messages, action records, market parameters and settings are stored alongside the ledger. These support inspection; they are not a complete exchange matching-engine reconstruction.
- Stop immediately through `POST http://127.0.0.1:8497/api/mm/stop`. This saves inventory and keeps the status server available. It does not automatically restart quoting.

`npm run mm:evaluate` reports net trading P&L, volume, fees, estimated rebates, settled drawdown, share-weighted markouts and unresolved positions. It groups same-window BTC/ETH returns for a deterministic bootstrap screen. A preliminary paper pass requires at least 100 filled windows across two EAT days, positive lower bootstrap bound and nonnegative 5s/30s markouts with at least 80% passive-share measurement coverage and no unresolved positions. Serial dependence, selection effects and public-feed queue uncertainty still prevent treating this as proof of a live edge. No code path enables live trading.

If activity is insufficient by the deadline, that is a rejection of the executable opportunity at these settings—not a reason to extend the run automatically. Passing a preliminary screen is a research result; it does not authorize funding or establish superiority over another bot.

## Competitive benchmark

The [POLBOTS catalog](https://polbots.com/#catalog) is a list of different products, markets and strategies; its rankings are not a common audited performance standard. Relevant comparisons include [norm1e69](https://polbots.com/bot/norm1e69), [GoodFallen](https://polbots.com/bot/goodfallen) and [StepAhead](https://polbots.com/bot/stepahead). Their public descriptions include rebates and differing exposure profiles. We have not obtained their private strategy source or independently reproduced their net returns.

An honest comparison must use the same dates, market universe, capital, execution venue/latency, net fee treatment, actual eligible rebate receipts, outstanding exposure and drawdown. Compare net profit per dollar traded and capital employed as well as absolute dollars. Paper estimates cannot establish that we match a live competitor.

Primary references checked: [Polymarket fees](https://docs.polymarket.com/trading/fees), [market constraints and fee schedules](https://docs.polymarket.com/market-data/market-details), [market stream](https://docs.polymarket.com/market-data/realtime-data), [maker rebates](https://docs.polymarket.com/programs/maker-rebates). A live ETH window was inspected through Gamma and CLOB: it specifies Chainlink ETH/USD TWAP settlement, a minimum value of 5, and a fee schedule with rate 0.07, exponent 1 and taker-only fees. Market metadata is fetched again at runtime; this observation is not hardcoded as a universal schedule.

## Validation and operation

Run `npm run test:mm` and `npm run typecheck`. Tests run in an isolated temporary directory with wallet/API variables stripped and no real feeds or orders. They cover fill allocation, cancellation timing, quantity changes, FIFO accounting, profitable/unprofitable hedges, inventory persistence, crash recovery and risk limits.

`npm run lab` now selects only the guarded candidate. Historical MM variants and uncalibrated fair-value runs will not silently restart. `node scripts/mm-resume.mjs` starts the candidate in the background after checking the port and backing up its data. A persisted halt must be reviewed; restarting the process does not clear it.

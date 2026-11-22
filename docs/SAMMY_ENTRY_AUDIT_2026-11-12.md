# SAMMY entry audit — 12 November 2026

This research does not change the existing live account, its stake, or its arming state. It does not implement Martingale, a stop-loss, or a promise to recover previous losses.

## Inputs and reproducibility

Run `node scripts/sammy-entry-audit.mjs`. Outputs are `data/sammy-entry-audit/report.json` and `calibration-model.json`; the latter is labelled research-only. Input filenames and SHA-256 hashes are included.

Inputs are the locally saved GCP snapshots from 11 November: 1,886 paper positions and 300 live positions. They are not a fresh server-history export. All 300 live closed positions total -$319.852753. One live position lacks an official outcome and is excluded from settlement-outcome experiments, but remains included in this actual ledger total.

Dates are Africa/Nairobi. Development observations are before 24 October; validation is 24 October–2 November; the later-period check begins 3 November. The user had already identified November as a troubled period. This later-period check is retrospective, not an untouched prospective test. No threshold found here has independent forward validation.

The replay vetoes historically recorded entries. It does not invent delayed entries or fill prices. Skipping an entry may allow another entry later in the same window; only new forward runs can measure that behavior. Dollar sums preserve original, changing stakes. Equal-stake return sums are reported separately and must not be presented as verified live profits at a new stake.

## Findings

The later live subset has 42 trades, 35 winning outcomes and seven losing outcomes, with actual P&L -$111.20. Its equal-stake average winning return is approximately 8.66%, so one full-stake loss consumes about 11.5 average winning returns under those observed payoffs.

Sixteen predefined fixed entry filters, four cooldown lengths and a regularised probability model were checked. Raising chart-score or safety requirements and switching to Down alone did not provide a consistent rescue across earlier and later paper periods. A 60-minute cooldown retained a later live subset losing $58.65; it still lost. Cooldowns are compared only against the official-resolution-exit cohort, not against early-exit trades whose eventual outcome timing is unknown. Cooldowns only react after the accepted trade's recorded official-resolution close time, never to an outcome that had not yet been known.

The probability model uses only entry-time price, safety, score, remaining time, hourly movement, direction, EAT hour and early-lock status. Regularisation is selected on validation probability loss. It has not established a predictive improvement. Adding a one-percentage-point predicted edge requirement produced no accepted trades. A more complicated label does not make this model profitable.

A candidate worth a controlled test is vetoing all-in prices below 93c. In the later period it retained 17/17 live winners totalling +$27.49, versus -$111.20 for all 42 live entries. Paper retained 240/251 winners and +3.7496 equal-stake return units. However, the same paper filter lost -0.5999 units in development and -1.1692 units in validation. These contrary periods are part of the result. Choosing 93c after inspecting the later period is hypothesis generation, not proof.

This filter buys more expensive favourites and therefore earns smaller wins. It must improve win frequency sufficiently to compensate; it does not reduce the loss on a failed fixed-stake entry. The 17 live wins are too few to establish that requirement.

## Forward comparison

`node scripts/start-sammy-research.mjs` starts two local, isolated paper engines:

- Control: port 8501, usual SAMMY entry settings.
- Candidate: port 8502, same settings plus an executable all-in entry floor of 93c.

Both start with $150 simulated cash, use fixed $5 entries, hold to official settlement, and have paid AI analysis and market-watch disabled. The candidate's research floor requires REAL_ACCOUNT_MODE=off and cannot be enabled in a live account. Normal wallet/Telegram/OpenAI variables are stripped by the lab launcher. The default live strategy remains unchanged.

### Restarting the comparison (13 November)

Run `npm run paper:sammy-compare` from the project folder. The launcher backs up both existing data folders, preserves balances and trades, starts a hidden background supervisor, and verifies both dashboard HTTP responses, synchronized clocks and paper-only settings before reporting success. It refuses to start another supervisor when the recorded PID is still alive or either port is occupied. Background engines have separate Windows process groups. Research engines retry failures indefinitely with delays capped at 60 seconds; errors remain visible in `lab/sammy-research.err.log` and each engine's `lab/run/<name>/lab.log`.

The previous run recorded Windows interruption exit code 3221225786, then stopped retrying after repeated quick exits. This identifies interruption rather than a logged strategy exception; the logs do not identify what sent it. Restarting does not reset the experiment or make an incomplete historical run comparable to an uninterrupted run. Missing opening reference data after a mid-window start is expected until the next five-minute boundary. These are local processes: the computer must remain awake; this launcher does not install a service or restart after a reboot automatically.

The floor is checked after the fresh REST execution simulation, so fees and depth are included. A rejected early setup can be reconsidered later; those later entries are new observations, not outcomes reconstructed from the historical entry list.

The comparison runs all day and does not reproduce historical manually chosen live windows. It isolates the entry veto under a common schedule and stake. No trading-window schedule is retrospectively chosen from the results.

Judge net returns at equal stakes, drawdown, loss clusters, trade count and missed winners together. Do not promote the candidate from a handful of wins, change the floor after each loss, or use its paper balance as money available for a bill.

## A further hypothesis requiring different evidence

At the original 12 November audit, the code logged an observation-only Chainlink settlement projection in sammy_tick journals. Recent November journals needed to replay it were absent from the local snapshots. The later experiment below retrieves those observations from the server; the Binance proxy is not a substitute for Chainlink settlement.

## Settlement-aware experiment (15 November)

`npm run paper:sammy-settlement` starts fresh isolated profiles on 8503 (unchanged SAMMY control) and 8504 (settlement entry v1). The previously stopped 8501/8502 profiles remain stopped. Both new profiles use $150 simulated cash, $5 fixed stakes, and hold to official settlement. Real-account modes, incompatible assets/window lengths, automatic exits, and a simultaneous 93c floor are rejected by configuration validation. No real-account service was deployed or restarted.

The candidate recomputes the existing Chainlink projection after the REST execution simulation. It requires full 60-second reconstruction, published/reconstructed TWAP disagreement no more than $0.02, fresh spot and TWAP observations within 3 seconds, a complete already-observed portion of the final TWAP window, and usable volatility. Only an estimated probability at least one percentage point above executable all-in cost permits the SAMMY entry. The one-point margin is fixed for the experiment, not selected by maximizing historical profit. Every assessment and rejection is journaled. The dashboard displays the last probability, cost, and estimated edge.

The physical approximation assumes a driftless Gaussian random walk and an empirically observed two-second TWAP lag; both are assumptions, not guarantees. Its raw probabilities are calibrated with a two-parameter monotone logistic map. `scripts/extract-settlement-research.py` reads server journals without changing the bot, and matches the last projection preceding the actual `paper_entry` journal event. It additionally checks prediction market time against entry market time. This avoids mixing host-clock timestamps with market-clock timestamps or matching a future observation.

The exported input contains 873 official-outcome entries. Only 528 pass projection quality checks; 436 are usable for development and probability calibration before 12 November. Regularization is selected using 8-11 November probability loss, then coefficients are refitted on eligible pre-12 November outcomes. Later results are retrospective because these market periods were already examined. Primary replay returns hold entries to their official outcome using recorded net shares, while original realized P&L and early exits are reported separately. This distinction matters because some original positions exited early. Historical entry vetoes do not reconstruct alternative delayed entries or live fills.

The initial calibration provides very weak separation: intercept 2.191862, slope 0.005439. It largely compresses raw forecasts toward 90% for this population of SAMMY-selected entries. It has not established an improvement over market prices. The 91 quality-matched later entries produce 87 wins/4 losses for the hold-to-settlement baseline; the calibrated veto retains 15 wins/1 loss, skips 72 winners/3 losers, and earns less normalized profit. The accepted earlier development and validation subsets both lose money. These adverse findings are part of the experiment, not omitted in favour of the recent winning sample.

`npm run report:settlement-entry` regenerates the replay report and calibration from the saved export. The lab copies the artifact into the candidate's own data folder and refuses a restart with different calibration bytes in an existing run. Use a separate experiment folder for a changed model. `npm run report:settlement-forward` compares the new ledgers at equal stakes, including open/pending positions and control markets missing from the candidate. `npm run test:settlement-entry` checks probability, quality, cost, and paper-only configuration guards. Tests import config in an empty temporary directory without real credentials.

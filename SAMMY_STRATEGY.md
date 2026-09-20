# SAMMY Strategy — v0.9

v0.9 deliberately keeps the v0.7.3 trading style unchanged. The live layer is an execution/risk boundary, not a second strategy.

## Normal entry

- T-110 to T-12 seconds remaining.
- Side price between 85c and 95c.
- Chart score >= 5.5.
- Strike-safety, TWAP side, spread, candle anatomy and continuation rules from v0.7.3.
- 2 confirmations.

## Early Lock

- T-165 to T-111.
- 85c to 95c.
- Score >= 7.0.
- Strike safety >= 1.25x.
- 30s + 60s trend agreement and supportive candle/structure context.
- 3 confirmations.

## Exit rules

Unchanged from v0.7.3:

- 8-second grace period.
- Soft position-value zone = 70% of stake, 2 confirmations.
- Emergency position-value stop = 40% of stake, immediate.
- Strong structure invalidation <= -6.0, 3 confirmations.
- TWAP reversal requires adverse structure and 3 confirmations.

Paper uses `PAPER_STAKE_USD`; real uses `LIVE_STAKE_USD`, so the ratios scale automatically.

## LLM

The LLM remains advisory/contextual and asynchronous. v0.9 fixes the previous `unparsed_response` problem by requesting strict Structured Outputs. It does not get a direct order-submission capability and cannot delay emergency exits.

## Real-money pilot

A signal is not enough to place a real trade. The exact same SAMMY signal must additionally pass the live firewall. These checks are deliberately operational, not directional: they prevent bad execution or account-state errors without making SAMMY's market-reading strategy more conservative.

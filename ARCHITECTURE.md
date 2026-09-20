# SAMMY v0.9 Architecture

```text
Polymarket CLOB WS/REST ─┐
RTDS raw ETH + TWAP ─────┼─> Candle / chart brain ─> SAMMY signal
Gamma / resolution ──────┘                 │
                                           ├─> Paper twin ($10 default)
                                           │
                                           └─> LIVE firewall (only if ARMED)
                                                  │
                                                  ├─ geo clear
                                                  ├─ kill switch clear
                                                  ├─ daily live loss room
                                                  ├─ <= 1 SAMMY live position
                                                  ├─ pilot <= 10 trades
                                                  ├─ real cash + buffer
                                                  ├─ feeds fresh
                                                  ├─ fresh REST depth/identity
                                                  ├─ SDK price cross-check
                                                  └─ no account order/position conflict
                                                         │
                                                         v
                                                Official @polymarket/client
                                                FOK BUY / FOK SELL
```

## Trust boundaries

### Strategy brain
Decides whether a setup fits Sammy's trading style. v0.9 does not intentionally tighten strategy thresholds simply because live mode exists; the copied `.env` remains authoritative.

### LLM analyst
Runs asynchronously and produces cached structured context. It is never a signer, never holds credentials, and never submits an order.

### Live firewall
Owns operational permission to trade. Strategy cannot override it. It blocks stale data, conflicting exposure, insufficient cash, daily-loss breaches, pilot-cap breaches, geoblock uncertainty, and bad execution/depth conditions.

### Signer / SDK
`POLYMARKET_PRIVATE_KEY` is read only from the local process environment. `@polymarket/client` creates the authenticated secure client. The key is never emitted into the dashboard, journal, report, or API responses.

### Operator controls
Every process starts DISARMED. Arming is runtime-only. Kill switch is persistent. Risk-reducing exits are permitted while new entries are disarmed or killed.

## Cash balance

The dashboard reads the production Polygon collateral token balance for the configured Polymarket wallet through `eth_call(balanceOf)` and combines it with the Data API position value. This keeps paper cash and real cash completely separate in the UI.

## Live order flow

### BUY
1. SAMMY paper signal reaches confirmation.
2. Paper twin executes its existing simulated trade.
3. If real LIVE is armed, live preflight runs in parallel where possible.
4. REST order-book simulation validates identity, timestamp, depth, minimum order size, and expected fill.
5. Official SDK independently estimates the FOK market price.
6. Cash, open order, existing target-token position and geoblock checks pass.
7. SDK submits FOK BUY with `maxSpend=LIVE_STAKE_USD` as an **estimated all-in spend target** and a capped `maxPrice`; SAMMY's pilot ledger conservatively debits the configured live budget.
8. Only a `matched` response is treated as a real open SAMMY position.

### SELL
Real position marking uses the executable bid. The existing v0.7.3 exit rules determine whether the position should exit. Before a sell, a fresh bid-depth simulation runs and the SDK submits FOK SELL with a bounded `minPrice`.

### Expiry
An unexited live position becomes `PENDING_RESOLUTION`. Official resolution updates the live ledger. When `LIVE_AUTO_REDEEM=true`, a winning held-to-resolution position is redeemed through the official SDK; failure is logged and can be handled manually.

## Failure behavior

- Unknown or accepted-but-nonmatched live order state -> fail closed; no automatic second order.
- KILL -> no new entries; arming cleared.
- Restart -> arming cleared; persisted live position continues to be tracked.
- Account/feed/geoblock uncertainty -> no new live order.
- Exit errors -> position remains OPEN; SAMMY retries only on subsequent qualifying exit cycles and never marks it closed without a matched sell.

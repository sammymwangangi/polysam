# Polymarket SAMMY Trader v0.9.1

SAMMY v0.9.1 is the first patch release on top of the v0.9 live-capable pilot. It keeps the same strategy and live-risk firewall, while making explicit Polymarket FOK not-filled BUY outcomes safer and more resilient through bounded, fail-closed retries.

## What changed in v0.9.1

- Adds configurable live FOK retry controls:
  - `LIVE_FOK_RETRY_COUNT`
  - `LIVE_FOK_RETRY_DELAY_MS`
  - `LIVE_FOK_RETRY_MAX_TOTAL_MS`
- Retries only explicit FOK not-filled BUY rejections.
- Does **not** blindly retry timeouts, transport errors, ambiguous responses, or unrelated order failures.
- Refreshes the execution snapshot before every retry.
- Re-checks live armed / kill-switch state, remaining market time, feed freshness, open orders, existing target-token shares, fresh REST depth, SDK-vs-REST execution price agreement, and SAMMY's 95c entry ceiling before each retry.
- Aborts instead of chasing price outside the configured entry band.
- Carries the refreshed execution estimate into the live position record.
- Adds **EAT session-performance analytics** for both paper and real trades.
- Persists each trade's EAT entry timestamp, hour and session bucket.
- Tracks **MAE/MFE** from entry through close for new paper and real trades.
- Adds hourly and session-bucket reporting with trades, W/L, win rate, P/L, averages and drawdown.
- Makes the **REAL account the primary dashboard account**, with a compact REAL vs PAPER strip at the top so live balances are visible without scrolling.

Recommended retry defaults:

```env
LIVE_FOK_RETRY_COUNT=2
LIVE_FOK_RETRY_DELAY_MS=250
LIVE_FOK_RETRY_MAX_TOTAL_MS=1500
```

## v0.9 live pilot baseline

SAMMY v0.9 added an explicitly armed real-money pilot beside the paper twin. It does **not intentionally tighten your SAMMY entry/exit strategy**: copy your existing v0.8 `.env` so the strategy values you have actually been testing carry forward.

### What changed in v0.9

- **Actual Polymarket order capability** through the official `@polymarket/client` SDK.
- **Process always starts DISARMED.** A real order cannot be submitted until the operator presses **ARM LIVE** in the localhost dashboard.
- Real BUYs use **FOK market orders** with a maximum acceptable price and the SDK's `maxSpend` **estimated all-in spend target**. SAMMY also keeps a local cash buffer and treats `LIVE_STAKE_USD` as the conservative pilot budget for its own P/L ledger.
- Real SELLs use **FOK market orders** with a minimum acceptable price.
- Live risk firewall: startup geoblock check, persistent kill switch, real daily-loss cap, one SAMMY real position at a time, 10-trade pilot cap, real cash/buffer check, open-order/position conflict check, stale-feed rejection, fresh REST depth validation, SDK/REST price cross-check, and slippage ceiling.
- **Separate real stake** (`LIVE_STAKE_USD`) from the paper stake.
- **Real cash balance** is read from the production collateral token on Polygon and shown separately from paper money.
- LLM analyst now requests **strict structured output** and remains asynchronous; emergency exits never wait for it.
- Optional **auto-redeem** after an officially resolved winning live position.
- Real pilot state survives restarts, but **ARMED never survives a restart**. The kill switch does survive.

## Requirements

- Node.js **24+** (required by the current official Polymarket TypeScript client).
- A Polymarket wallet/deposit-wallet address.
- For `REAL_ACCOUNT_MODE=live`, the corresponding local signer private key. **Never send that key to ChatGPT, paste it into screenshots, or commit `.env`.**

## Upgrade from v0.8

Copy your paper history first while no paper position is open:

```powershell
Copy-Item `
  ".\polymarket-sammy-trader-v0.8\data" `
  ".\polymarket-sammy-trader-v0.9\data" `
  -Recurse -Force

Copy-Item `
  ".\polymarket-sammy-trader-v0.8\.env" `
  ".\polymarket-sammy-trader-v0.9\.env" `
  -Force
```

Then add the new v0.9 live variables from `.env.example`.

## Recommended activation sequence

### 1. Install and type-check

```powershell
npm install
npm run typecheck
```

### 2. Configure live locally

At minimum:

```env
REAL_ACCOUNT_MODE=live
POLYMARKET_WALLET_ADDRESS=0xYOUR_POLYMARKET_WALLET
POLYMARKET_PRIVATE_KEY=0xYOUR_LOCAL_SIGNER_KEY
LIVE_TRADING_ENABLED=true
LIVE_STAKE_USD=5
LIVE_MAX_DAILY_LOSS_USD=5
LIVE_MAX_OPEN_POSITIONS=1
LIVE_PILOT_MAX_TRADES=10
```

The paper twin can remain at `$10`; live stake is independent.

### 3. Read-only live safety check

```powershell
npm run live:check
```

This authenticates the SDK and checks wallet/cash/geoblock/open orders/approvals. It **does not place an order**.

### 4. Set up official trading approvals if `live:check` says they are missing

This step can submit approval transactions, but still places no prediction-market order.

PowerShell for one run:

```powershell
$env:LIVE_SETUP_APPROVALS="true"
npm run live:setup
Remove-Item Env:LIVE_SETUP_APPROVALS
```

Then run:

```powershell
npm run live:check
```

again and require `Trading approvals: READY`.

### 5. Start SAMMY

```powershell
npm run dev
```

Open:

```text
http://127.0.0.1:9797
```

Even in `REAL_ACCOUNT_MODE=live`, the dashboard starts **LIVE DISARMED**.

### 6. Verify the REAL ACCOUNT panel

Before arming, confirm that the dashboard displays the same wallet and cash you expect on Polymarket. Paper equity and real cash are deliberately shown in different panels.

### 7. ARM LIVE deliberately

Press **ARM LIVE**. The browser asks for confirmation. Only after that can the next SAMMY signal reach the live risk firewall.

The pilot is hard-limited by `LIVE_PILOT_MAX_TRADES=10` and the daily live-loss cap.

## Live controls

- **ARM LIVE** — enables new real entries after all live-firewall checks pass.
- **DISARM** — blocks new real entries. Existing live positions continue to be managed/exited.
- **KILL LIVE** — persistent kill switch. Blocks new entries and disarms immediately. It does not pretend an existing position is closed.
- **FLATTEN** — attempts an immediate risk-reducing FOK sell of SAMMY's current real position while its market is still active.
- **RESET KILL** — clears the kill switch but leaves live DISARMED.

`PAUSE` also blocks new entries, but exits remain active.

## Live firewall

Immediately before a real BUY, SAMMY checks:

1. operator has armed LIVE;
2. kill switch is clear;
3. pilot trade cap not reached;
4. live daily-loss cap not reached;
5. no SAMMY live position is already open;
6. no conflicting active real position/open order exists;
7. TWAP, raw ETH and CLOB quotes are fresh;
8. account sync and startup/periodic geoblock are clear;
9. real pUSD cash covers live stake + buffer;
10. fresh REST book identity/depth/minimum-size checks pass;
11. SDK FOK price estimate agrees with REST within the configured slippage tolerance;
12. estimated price remains inside SAMMY's 85–95c entry band.

Only then is a signed FOK order submitted.

Risk-reducing exits remain enabled while DISARMED or KILLED. The live layer does **not intentionally make the strategy more conservative**. Your copied `.env` remains authoritative for SAMMY's entry/exit thresholds; the firewall only controls whether an otherwise-valid signal is operationally safe to submit.

## LLM behavior

The LLM is an asynchronous chart analyst. It receives compact market structure and is requested with a strict JSON schema:

- `bias`: `Up | Down | Wait`
- `quality`: `weak | medium | strong`
- `regime`
- `reason`
- `invalidation`

The deterministic execution loop never waits for the LLM. An LLM timeout or parse failure therefore cannot delay an emergency exit.

## Persistent files

- `data/runtime-state.json` — paper ledger.
- `data/live-pilot-state.json` — real pilot trade ledger and persistent kill-switch state.
- `data/shadow-*.ndjson` — audit journal.

Private keys are never written into these files by SAMMY.

## Commands

```text
npm run dev          start dashboard + engine
npm run typecheck    TypeScript validation
npm run build        compile to dist/
npm run account:check public account/cash connectivity
npm run live:check   authenticated live readiness check; zero market orders
npm run live:setup   approval setup only; requires LIVE_SETUP_APPROVALS=true
npm run reconcile    reconcile paper + live ledger with official outcomes
npm run report       paper + real pilot report with EAT hour/session analytics
npm run channel      preview the public results channel (-- --send-test posts a setup test, -- --cards saves the images)
npm run site         website: landing page + SAMMY Terminal on 127.0.0.1:8090 (deploy/site/README.md)
npm run report:capacity  copy-trading capacity from logged order-book depth (-- --stake=30 --since=2026-11-06)
```

## Public results channel, builder code, capacity

- **Public results channel** (`PUBLIC_CHANNEL_*` in `.env.example`): after each LIVE trade settles, the bot posts
  WIN/LOSS, entry price and result (units or dollars) plus the season record to a Telegram channel, and a daily
  summary at `PUBLIC_DAILY_AT_EAT` (weekly line on Sundays). Entries are never posted. It reads the live ledger
  on its own 20 s timer, so it cannot delay an order. `/channel` on your phone shows the season and posts waiting.
  State: `data/public-channel-state.json` (which trades were posted; delete it to re-initialise).
- **Pinned scoreboard** (`PUBLIC_PIN_SCOREBOARD`): one pinned channel message with the season record, result,
  streaks, today and the last trade, edited after every trade (silent, no notification).
- **Result images** (`PUBLIC_CARDS`): a 1080x1920 image for each win and each trading day, sent to your private
  chat as a file ready for TikTok / WhatsApp status; `both` also posts the daily summary in the channel as an
  image. Rendered off the main thread (resvg + bundled Inter font); if the renderer is missing, text posts go on.
- **Waitlist button** (`PUBLIC_WAITLIST_URL`): a button under the scoreboard and the daily summary, e.g. a VIP
  channel invite link with "Request admin approval" on, so the join requests are your waitlist.
- **Website** (`npm run site`, `site/`): a landing page with the live Season record and SAMMY Terminal, a read-only
  live view of every Polymarket crypto Up/Down market (price to beat, live Chainlink average, odds, depth, Market
  Watch, AI brief). Separate process from the bot; the bot only writes `data/site/*.json`. See `deploy/site/README.md`.
- **Builder code** (`POLYMARKET_BUILDER_CODE`): attached to every live buy and sell for Builders Program
  attribution. A malformed code is ignored at startup; a refused order is re-sent once without it.
- **Capacity research**: every paper entry now logs `execution.depth` (USD of asks at the top ask, +1c, +2c,
  +3c and up to the entry cap, from the book the entry already fetched). `npm run report:capacity` turns that
  into how many copy-traders at a given stake could fill within 1-3c of the bot, overall and inside the live windows.

## Important pilot behavior

v0.9.1 is live-capable software. Keep the first pilot deliberately small. The live ledger uses the configured `LIVE_STAKE_USD` as a conservative entry debit for SAMMY's pilot P/L. The **REAL ACCOUNT cash/equity panel is authoritative for account-level venue balances**, including fee/accounting differences. If an order response is accepted but returns an unexpected non-matched state, SAMMY fails closed and activates the kill switch for manual inspection rather than guessing that no exposure exists.

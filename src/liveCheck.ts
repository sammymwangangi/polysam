import process from "node:process";
import { config } from "./config.js";
import { LiveAccountMonitor } from "./liveAccount.js";
import { LiveTrader } from "./liveTrader.js";

function mask(addr?: string): string { return addr ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : "--"; }
function money(v?: number): string { return v == null ? "--" : `$${v.toFixed(2)}`; }

async function main() {
  console.log("SAMMY v0.9 LIVE SAFETY CHECK — NO ORDER IS PLACED\n");
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(major) || major < 24) throw new Error(`Node 24+ is required by the current @polymarket/client SDK. Current Node: ${process.versions.node}`);
  if (config.realAccountMode !== "live") throw new Error("Set REAL_ACCOUNT_MODE=live before live:check. This command still places zero orders.");
  if (!config.liveTradingEnabled) throw new Error("Set LIVE_TRADING_ENABLED=true before live:check. This command still places zero orders.");

  const account = new LiveAccountMonitor();
  const snapshot = await account.sync();
  if (!snapshot.connected) throw new Error(`Real account sync failed: ${snapshot.error ?? "unknown error"}`);
  if (snapshot.geoblock?.blocked !== false) throw new Error(`Geoblock check is not clear: ${JSON.stringify(snapshot.geoblock ?? {})}`);

  const trader = new LiveTrader();
  await trader.connect();
  const [openOrders, approvals] = await Promise.all([
    trader.openOrderCount(),
    trader.approvalState(),
  ]);

  console.log(`Wallet:             ${snapshot.maskedWallet ?? mask(snapshot.wallet)}`);
  console.log(`SDK signer:         ${trader.maskedSigner ?? "--"}`);
  console.log(`SDK wallet:         ${trader.maskedWallet ?? "--"}`);
  console.log(`Cash collateral:    ${money(snapshot.cashBalanceUsd)}`);
  console.log(`Position value:     ${money(snapshot.portfolioValueUsd)}`);
  console.log(`Total equity:       ${money(snapshot.totalEquityUsd)}`);
  console.log(`Open orders:        ${openOrders}`);
  console.log(`Trading approvals:  ${approvals.isFullyApproved ? "READY" : `MISSING (ERC20 ${approvals.missingErc20}, ERC1155 ${approvals.missingErc1155})`}`);
  console.log(`Public positions:   ${snapshot.positions.filter((p) => (p.size ?? 0) > 0.0001).length}`);
  console.log(`Geoblock:           ${snapshot.geoblock?.blocked === false ? "CLEAR" : "BLOCKED/UNKNOWN"}${snapshot.geoblock?.country ? ` (${snapshot.geoblock.country}${snapshot.geoblock.region ? `/${snapshot.geoblock.region}` : ""})` : ""}`);
  console.log(`Live pilot stake:   $${config.liveStakeUsd.toFixed(2)}`);
  console.log(`Daily live loss cap:$${config.liveMaxDailyLossUsd.toFixed(2)}`);
  console.log(`Pilot trade cap:    ${config.livePilotMaxTrades}`);
  console.log(`Readiness gate:     ${config.liveRequireReadinessGate ? "ENFORCED" : "OPERATOR OVERRIDE (pilot still starts DISARMED)"}`);
  console.log(`\nResult: SAFE TO START DISARMED = ${openOrders === 0 && approvals.isFullyApproved && snapshot.geoblock?.blocked === false ? "YES" : "NO"}`);
  console.log("This check did not create, sign, or submit any market order.");
  await trader.close();
}

main().catch((err) => { console.error(`\nLIVE CHECK FAILED: ${err instanceof Error ? err.message : String(err)}`); process.exitCode = 1; });

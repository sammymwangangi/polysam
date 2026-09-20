import { config } from "./config.js";
import { LiveAccountMonitor } from "./liveAccount.js";

if (config.realAccountMode === "off") {
  console.error("REAL_ACCOUNT_MODE=off. Set readonly, shadow, or live and POLYMARKET_WALLET_ADDRESS first.");
  process.exitCode = 2;
} else {
  const monitor = new LiveAccountMonitor();
  const s = await monitor.sync();
  console.log("SAMMY real-account connectivity check");
  console.log("=====================================");
  console.log(`Mode:              ${s.mode}`);
  console.log(`Wallet:            ${s.maskedWallet ?? "--"}`);
  console.log(`Connected:         ${s.connected ? "YES" : "NO"}`);
  console.log(`Cash collateral:   ${s.cashBalanceUsd == null ? "n/a" : `$${s.cashBalanceUsd.toFixed(2)}`}`);
  console.log(`Position value:    ${s.portfolioValueUsd == null ? "n/a" : `$${s.portfolioValueUsd.toFixed(2)}`}`);
  console.log(`Total equity:      ${s.totalEquityUsd == null ? "n/a" : `$${s.totalEquityUsd.toFixed(2)}`}`);
  console.log(`Open positions:    ${s.positions.length}`);
  console.log(`Recent activity:   ${s.recentActivity.length}`);
  console.log(`Geoblock:          ${s.geoblock ? (s.geoblock.blocked ? "BLOCKED" : "CLEAR") : "unknown"}`);
  if (s.error) console.log(`Error:             ${s.error}`);
  if (!s.connected) process.exitCode = 1;
}

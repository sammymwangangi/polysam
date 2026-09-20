import process from "node:process";
import { config } from "./config.js";
import { LiveTrader } from "./liveTrader.js";

async function main() {
  console.log("SAMMY v0.9 TRADING APPROVAL SETUP\n");
  if (config.realAccountMode !== "live" || !config.liveTradingEnabled) {
    throw new Error("REAL_ACCOUNT_MODE=live and LIVE_TRADING_ENABLED=true are required");
  }
  if ((process.env.LIVE_SETUP_APPROVALS ?? "").toLowerCase() !== "true") {
    throw new Error("This command can submit official trading-approval transactions. Set LIVE_SETUP_APPROVALS=true locally for this one run, then remove it.");
  }
  const trader = new LiveTrader();
  await trader.connect();
  const before = await trader.approvalState();
  console.log(`Before: fully approved = ${before.isFullyApproved}; missing ERC20=${before.missingErc20}, ERC1155=${before.missingErc1155}`);
  if (!before.isFullyApproved) {
    console.log("Submitting the official SDK trading-approval setup. No prediction-market order is placed by this command.");
    await trader.setupApprovals();
  }
  const after = await trader.approvalState();
  console.log(`After:  fully approved = ${after.isFullyApproved}; missing ERC20=${after.missingErc20}, ERC1155=${after.missingErc1155}`);
  if (!after.isFullyApproved) throw new Error("Approvals are still incomplete; do not arm live trading.");
  await trader.close();
}

main().catch((err) => { console.error(`\nAPPROVAL SETUP FAILED: ${err instanceof Error ? err.message : String(err)}`); process.exitCode = 1; });

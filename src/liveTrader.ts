import "./polymarketUserAgent.js";
import { createSecureClient, forkEnvironmentConfig, OrderSide, OrderType, type SecureClient } from "@polymarket/client";
import { builderApiKey } from "@polymarket/client/node";
import { privateKey } from "@polymarket/client/viem";
import { http } from "viem";
import { config } from "./config.js";

export type LiveOrderResult = {
  ok: boolean;
  orderId?: string;
  status?: string;
  makingAmount?: number;
  takingAmount?: number;
  code?: string;
  message?: string;
  ambiguous?: boolean;
};

function mask(addr?: string): string | undefined {
  return addr && addr.length > 12 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr;
}
function sameAddress(a?: string, b?: string): boolean { return Boolean(a && b && a.toLowerCase() === b.toLowerCase()); }
function num(v: string | number | undefined): number { const x = Number(v ?? 0); return Number.isFinite(x) ? x : 0; }

function isExplicitFokNotFilled(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("couldn't be fully filled") && message.includes("FOK");
}

export class LiveTrader {
  /** Date.now() of the last order sent; background pre-checks fetched before it are discarded. */
  lastOrderSentAt = 0;
  private client?: SecureClient;
  private signerAddress?: string;
  private walletAddress?: string;

  get connected(): boolean { return Boolean(this.client); }
  get maskedSigner(): string | undefined { return mask(this.signerAddress); }
  get maskedWallet(): string | undefined { return mask(this.walletAddress); }

  async connect(): Promise<void> {
    if (this.client) return;
    if (config.realAccountMode !== "live") throw new Error("LiveTrader.connect requires REAL_ACCOUNT_MODE=live");
    const signer = privateKey(config.polymarketPrivateKey, { transport: http(config.polygonRpcUrl) });
    const signerAddress = await signer.getAddress();
    const builderAuth = builderApiKey({
      key: config.polymarketBuilderApiKey,
      secret: config.polymarketBuilderSecret,
      passphrase: config.polymarketBuilderPassphrase,
    });

    const client = await createSecureClient({
      signer,
      wallet: config.polymarketWalletAddress,
      apiKey: builderAuth,
      // The SDK's built-in Polygon RPC (polygon.drpc.org) rejects batches of more than 10 calls on its free plan
      // (HTTP 400 since Nov 4 2026), which broke the startup approvals check. Use POLYGON_RPC_URL, like the signer.
      environment: forkEnvironmentConfig({ name: "production", rpc: config.polygonRpcUrl }),
    });
    if (!sameAddress(client.account.wallet, config.polymarketWalletAddress)) {
      throw new Error(`SDK wallet mismatch: configured ${mask(config.polymarketWalletAddress)} vs SDK ${mask(client.account.wallet)}`);
    }
    this.client = client;
    this.signerAddress = signerAddress;
    this.walletAddress = client.account.wallet;
  }

  private requireClient(): SecureClient {
    if (!this.client) throw new Error("Live Polymarket SDK client is not connected");
    return this.client;
  }

  async estimateBuyPrice(assetId: string, amountUsd: number): Promise<number> {
    const client = this.requireClient();
    const price = await client.estimateMarketPrice({
      assetId,
      amount: amountUsd,
      side: OrderSide.BUY,
      orderType: OrderType.FOK,
    });
    const n = Number(price);
    if (!Number.isFinite(n) || n <= 0 || n >= 1) throw new Error(`Invalid SDK estimated buy price: ${String(price)}`);
    return n;
  }

  async placeBuy(assetId: string, stakeUsd: number, maxPrice: number): Promise<LiveOrderResult> {
    const client = this.requireClient();
    this.lastOrderSentAt = Date.now();
    try {
      const response = await client.placeMarketOrder({
        assetId,
        side: OrderSide.BUY,
        amount: stakeUsd,
        maxSpend: stakeUsd,
        maxPrice,
        orderType: OrderType.FOK,
      });
      if (!response.ok) return { ok: false, code: response.code, message: response.message, ambiguous: false };
      if (response.status !== "matched") {
        if (response.status === "live") {
          try { await client.cancelOrder({ orderId: response.orderId }); } catch { /* fail closed in caller */ }
        }
        return {
          ok: false,
          orderId: response.orderId,
          status: response.status,
          makingAmount: num(response.makingAmount),
          takingAmount: num(response.takingAmount),
          message: `Accepted BUY returned non-matched status ${response.status}; live pilot must be disarmed and exposure checked manually`,
          ambiguous: true,
        };
      }
      return {
        ok: true,
        orderId: response.orderId,
        status: response.status,
        makingAmount: num(response.makingAmount),
        takingAmount: num(response.takingAmount),
      };
    } catch (error) {
      if (isExplicitFokNotFilled(error)) {
        return {
          ok: false,
          code: "fok_not_filled",
          message: error instanceof Error ? error.message : String(error),
          ambiguous: false,
        };
      }
      // Any other failure (timeout, network, venue error) may have matched after submission: an untracked
      // position would have no stop-loss, so report it as ambiguous and let the caller fail closed.
      return {
        ok: false,
        code: "buy_error",
        message: `BUY failed with unknown fill state; live pilot killed for manual exposure check: ${error instanceof Error ? error.message : String(error)}`,
        ambiguous: true,
      };
    }
  }

  async placeSell(assetId: string, shares: number, minPrice: number): Promise<LiveOrderResult> {
    const client = this.requireClient();
    this.lastOrderSentAt = Date.now();
    let response: Awaited<ReturnType<SecureClient["placeMarketOrder"]>>;
    try {
      response = await client.placeMarketOrder({
        assetId,
        side: OrderSide.SELL,
        shares,
        minPrice,
        orderType: OrderType.FOK,
      });
    } catch (error) {
      if (isExplicitFokNotFilled(error)) {
        return { ok: false, code: "fok_not_filled", message: error instanceof Error ? error.message : String(error), ambiguous: false };
      }
      throw error;
    }
    if (!response.ok) return { ok: false, code: response.code, message: response.message };
    if (response.status !== "matched") {
      if (response.status === "live") {
        try { await client.cancelOrder({ orderId: response.orderId }); } catch { /* fail closed in caller */ }
      }
      return {
        ok: false,
        orderId: response.orderId,
        status: response.status,
        makingAmount: num(response.makingAmount),
        takingAmount: num(response.takingAmount),
        message: `Accepted SELL returned non-matched status ${response.status}; exposure must be checked manually`,
        ambiguous: true,
      };
    }
    return {
      ok: true,
      orderId: response.orderId,
      status: response.status,
      makingAmount: num(response.makingAmount),
      takingAmount: num(response.takingAmount),
    };
  }

  async approvalState(): Promise<{ isFullyApproved: boolean; missingErc20: number; missingErc1155: number }> {
    const client = this.requireClient();
    const state = await client.fetchTradingApprovalsState();
    return {
      isFullyApproved: state.isFullyApproved,
      missingErc20: state.missing.erc20.length,
      missingErc1155: state.missing.erc1155.length,
    };
  }

  async setupApprovals(): Promise<void> {
    const client = this.requireClient();
    await client.setupTradingApprovals();
  }

  async openOrderCount(): Promise<number> {
    const client = this.requireClient();
    const page = await client.listOpenOrders().firstPage();
    return page.items.length;
  }

  async positionShares(assetId: string): Promise<number> {
    return (await this.positionSharesAll()).get(assetId) ?? 0;
  }

  /** Shares held per token id (positions with a positive size only). */
  async positionSharesAll(): Promise<Map<string, number>> {
    const client = this.requireClient();
    const page = await client.listPositions({ user: client.account.wallet }).firstPage();
    const out = new Map<string, number>();
    for (const x of page.items as any[]) {
      const shares = Number(x?.currentSize ?? 0);
      if (Number.isFinite(shares) && shares > 0) out.set(String(x.assetId), shares);
    }
    return out;
  }

  async redeem(conditionId: string): Promise<string | undefined> {
    const client = this.requireClient();
    const handle = await client.redeemPositions({ conditionId });
    const outcome = await handle.wait();
    return outcome.transactionHash;
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = undefined;
    if (c) await c.closeSubscriptions().catch(() => undefined);
  }
}

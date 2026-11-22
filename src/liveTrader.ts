import "./polymarketUserAgent.js";
import { createSecureClient, forkEnvironmentConfig, OrderSide, OrderType, type SecureClient } from "@polymarket/client";
import { builderApiKey } from "@polymarket/client/node";
import { privateKey } from "@polymarket/client/viem";
import { http } from "viem";
import { config } from "./config.js";
import { alerts } from "./alerts.js";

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

/** A venue rejection that names the builder code: the order was refused, so it is safe to retry without one. */
function isBuilderCodeRejection(code?: string, message?: string): boolean {
  return /builder/i.test(`${code ?? ""} ${message ?? ""}`);
}

/** A thrown error that proves the order was never accepted (client-side check or a 4xx refusal) and names the builder code. */
function thrownBuilderCodeRejection(error: unknown): { code?: string; message: string } | undefined {
  const e = error as { name?: string; status?: number; code?: string; message?: string } | undefined;
  const refused = e?.name === "UserInputError" || (e?.name === "RequestRejectedError" && Number(e.status) >= 400 && Number(e.status) < 500 && e.status !== 408 && e.status !== 429);
  return refused && isBuilderCodeRejection(e?.code, e?.message) ? { code: e?.code, message: String(e?.message) } : undefined;
}

export class LiveTrader {
  /** Date.now() of the last order sent; background pre-checks fetched before it are discarded. */
  lastOrderSentAt = 0;
  private client?: SecureClient;
  private signerAddress?: string;
  private walletAddress?: string;
  /** POLYMARKET_BUILDER_CODE, until Polymarket refuses it once; then orders go out untagged for this run. */
  private builderCode: string | undefined = config.polymarketBuilderCode || undefined;

  get connected(): boolean { return Boolean(this.client); }
  get builderCodeActive(): boolean { return Boolean(this.builderCode); }

  /** Turns the builder code off after a refusal so attribution can never cost more than the one refused order. */
  private dropBuilderCode(code?: string, message?: string): void {
    if (!this.builderCode) return;
    this.builderCode = undefined;
    const why = `${code ?? ""} ${message ?? ""}`.trim();
    console.warn(`[builder] Polymarket refused an order with the builder code (${why}); sending orders WITHOUT it until restart`);
    alerts.send(`⚠️ Polymarket refused the builder code (${why.slice(0, 200)}). Orders now go out without it until restart: check POLYMARKET_BUILDER_CODE.`);
  }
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
        ...(this.builderCode ? { builderCode: this.builderCode } : {}),
      });
      if (!response.ok) {
        // Refused (never matched): drop the builder code and send the same order once more without it.
        if (this.builderCode && isBuilderCodeRejection(response.code, response.message)) {
          this.dropBuilderCode(response.code, response.message);
          return this.placeBuy(assetId, stakeUsd, maxPrice);
        }
        return { ok: false, code: response.code, message: response.message, ambiguous: false };
      }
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
      const builderRefusal = this.builderCode ? thrownBuilderCodeRejection(error) : undefined;
      if (builderRefusal) {
        this.dropBuilderCode(builderRefusal.code, builderRefusal.message);
        return this.placeBuy(assetId, stakeUsd, maxPrice);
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
        ...(this.builderCode ? { builderCode: this.builderCode } : {}),
      });
    } catch (error) {
      if (isExplicitFokNotFilled(error)) {
        return { ok: false, code: "fok_not_filled", message: error instanceof Error ? error.message : String(error), ambiguous: false };
      }
      const builderRefusal = this.builderCode ? thrownBuilderCodeRejection(error) : undefined;
      if (builderRefusal) {
        this.dropBuilderCode(builderRefusal.code, builderRefusal.message);
        return this.placeSell(assetId, shares, minPrice);
      }
      throw error;
    }
    if (!response.ok) {
      if (this.builderCode && isBuilderCodeRejection(response.code, response.message)) {
        this.dropBuilderCode(response.code, response.message);
        return this.placeSell(assetId, shares, minPrice);
      }
      return { ok: false, code: response.code, message: response.message };
    }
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

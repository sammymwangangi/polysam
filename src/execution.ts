import { config } from "./config.js";
import type {
  AskDepth,
  BookLevel,
  ExecutionRejectCategory,
  ExecutionSimulation,
  MarketInfo,
  SideName,
} from "./types.js";

function n(v: unknown): number | undefined {
  const x = Number(v);
  return Number.isFinite(x) ? x : undefined;
}

function timestampMs(v: unknown): number | undefined {
  const x = n(v);
  if (x == null) return undefined;
  if (x < 1e11) return x * 1000;
  return x;
}

async function getJson(url: string): Promise<any> {
  try {
    const r = await fetch(url, {
      signal: AbortSignal.timeout(config.executionTimeoutMs),
    });

    if (!r.ok) {
      throw new Error(`HTTP ${r.status} for ${url}`);
    }

    return await r.json();
  } catch (err) {
    const target = new URL(url);

    if (
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError")
    ) {
      throw new Error(
        `REST timeout after ${config.executionTimeoutMs}ms: ${target.pathname}${target.search}`,
      );
    }

    throw err;
  }
}

/** Ask liquidity summary from an ascending ask list (no extra request: reuses the entry's book). */
function askDepth(asks: BookLevel[], cap: number): AskDepth | undefined {
  if (!asks.length) return undefined;
  const top = asks[0].price;
  const usdUpTo = (limit: number) => asks.reduce((sum, l) => (l.price <= limit + 1e-9 ? sum + l.price * l.size : sum), 0);
  const r = (v: number) => Math.round(v * 100) / 100;
  return {
    topAsk: top, usdAtTop: r(usdUpTo(top)), usdPlus1c: r(usdUpTo(top + 0.01)), usdPlus2c: r(usdUpTo(top + 0.02)),
    usdPlus3c: r(usdUpTo(top + 0.03)), usdToCap: r(usdUpTo(cap)), usdTo99c: r(usdUpTo(0.99)), cap, levels: asks.length,
  };
}

function tokenForSide(market: MarketInfo, side: SideName): string {
  return side === "Up" ? market.upTokenId : market.downTokenId;
}

function reject(
  base: Partial<ExecutionSimulation> & Pick<ExecutionSimulation, "tokenId" | "requestedCashUsd">,
  category: ExecutionRejectCategory,
  reason: string,
): ExecutionSimulation {
  return {
    executable: false,
    reason,
    rejectCategory: category,
    tokenId: base.tokenId,
    requestedCashUsd: base.requestedCashUsd,
    principalUsd: base.principalUsd ?? 0,
    fillRatio: base.fillRatio ?? 0,
    grossShares: base.grossShares ?? 0,
    netShares: base.netShares ?? 0,
    feeUsdEquivalent: base.feeUsdEquivalent ?? 0,
    averageFillPrice: base.averageFillPrice ?? 0,
    effectivePricePerNetShare: base.effectivePricePerNetShare ?? 0,
    topAsk: base.topAsk ?? 0,
    restAskPrice: base.restAskPrice,
    wsAsk: base.wsAsk,
    wsRestDivergence: base.wsRestDivergence,
    restBookPriceDivergence: base.restBookPriceDivergence,
    highestAskUsed: base.highestAskUsed ?? 0,
    levelsUsed: base.levelsUsed ?? 0,
    minOrderSizeShares: base.minOrderSizeShares ?? 0,
    bookAgeMs: base.bookAgeMs ?? Infinity,
    tickSize: base.tickSize ?? 0,
    feeRate: base.feeRate ?? 0,
    feeExponent: base.feeExponent,
    feeTakerOnly: base.feeTakerOnly,
    snapshotTimestampMs: base.snapshotTimestampMs ?? 0,
    bookAssetId: base.bookAssetId,
    bookConditionId: base.bookConditionId,
    depth: base.depth,
  };
}

export async function simulateTakerBuy(
  market: MarketInfo,
  side: SideName,
  cashUsd: number,
  wsAsk?: number,
  // Price band the fill must stay inside. Defaults to SAMMY's band; the paper experiments pass their own.
  band: { min: number; max: number } = { min: config.entryMinPrice, max: config.entryMaxPrice },
): Promise<ExecutionSimulation> {
  const tokenId = tokenForSide(market, side);
  const base = { tokenId, requestedCashUsd: cashUsd, wsAsk };

  try {
    const [book, price, info] = await Promise.all([
      getJson(`${config.clobRest}/book?token_id=${encodeURIComponent(tokenId)}`),
      getJson(`${config.clobRest}/price?token_id=${encodeURIComponent(tokenId)}&side=SELL`),
      getJson(`${config.clobRest}/clob-markets/${encodeURIComponent(market.conditionId)}`),
    ]);

    const bookAssetId = String(book?.asset_id ?? book?.tokenId ?? book?.token_id ?? "") || undefined;
    const bookConditionId = String(book?.market ?? book?.conditionId ?? book?.condition_id ?? "") || undefined;
    const identity = { ...base, bookAssetId, bookConditionId };

    if (bookAssetId && bookAssetId !== tokenId) {
      return reject(identity, "asset_mismatch", `REST book asset_id does not match selected ${side} token`);
    }
    if (bookConditionId && market.conditionId && bookConditionId !== market.conditionId) {
      return reject(identity, "condition_mismatch", "REST book market/condition id does not match discovered market");
    }

    const snapTs = timestampMs(book?.timestamp);
    if (snapTs == null) return reject(identity, "stale_book", "order book has no usable timestamp");
    const age = Math.max(0, Date.now() - snapTs);

    // The public REST API currently returns asks from high -> low, but do not
    // rely on ordering. Sort ascending so asks[0] is always the true lowest ask.
    const asks: BookLevel[] = (Array.isArray(book?.asks) ? book.asks : [])
      .map((x: any) => ({ price: Number(x?.price), size: Number(x?.size) }))
      .filter((x: BookLevel) => Number.isFinite(x.price) && Number.isFinite(x.size) && x.price > 0 && x.price < 1 && x.size > 0)
      .sort((a: BookLevel, b: BookLevel) => a.price - b.price);

    const bookMos = n(book?.min_order_size ?? book?.minOrderSize) ?? 0;
    const infoMos = n(info?.mos) ?? 0;
    const minOrderSizeShares = Math.max(bookMos, infoMos);
    const tickSize = n(book?.tick_size ?? book?.tickSize) ?? n(info?.mts) ?? market.tickSize;
    const feeRate = n(info?.fd?.r) ?? ((n(info?.tbf) ?? 0) / 10_000);
    const feeExponent = n(info?.fd?.e);
    const feeTakerOnly = typeof info?.fd?.to === "boolean" ? info.fd.to : undefined;
    const restAskPrice = n(price?.price);

    const common = {
      ...identity,
      minOrderSizeShares,
      bookAgeMs: age,
      tickSize,
      feeRate,
      feeExponent,
      feeTakerOnly,
      snapshotTimestampMs: snapTs,
      restAskPrice,
    };

    if (age > config.maxBookAgeMs) {
      return reject(common, "stale_book", `order book is stale (${age.toFixed(0)}ms old)`);
    }
    if (!asks.length) return reject(common, "empty_book", "order book has no asks");
    if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate > 1) {
      return reject(common, "invalid_fee", `invalid fee rate ${String(feeRate)}`);
    }

    const topAsk = asks[0].price;
    const withTop = { ...common, topAsk, highestAskUsed: topAsk, depth: askDepth(asks, band.max) };

    if (restAskPrice != null) {
      const restBookPriceDivergence = Math.abs(restAskPrice - topAsk);
      const tolerance = Math.max(tickSize, 0.001) * config.maxRestPriceDivergenceTicks + 1e-9;
      if (restBookPriceDivergence > tolerance) {
        return reject(
          { ...withTop, restBookPriceDivergence },
          "rest_price_mismatch",
          `REST /book ask ${(topAsk * 100).toFixed(1)}c vs /price SELL ${(restAskPrice * 100).toFixed(1)}c diverge by ${(restBookPriceDivergence * 100).toFixed(1)}c`,
        );
      }
    }

    if (wsAsk != null && Number.isFinite(wsAsk)) {
      const wsRestDivergence = Math.abs(wsAsk - topAsk);
      const tolerance = Math.max(tickSize, 0.001) * config.maxWsRestDivergenceTicks + 1e-9;
      if (wsRestDivergence > tolerance) {
        return reject(
          { ...withTop, wsRestDivergence },
          "ws_rest_divergence",
          `WS ask ${(wsAsk * 100).toFixed(1)}c vs REST ask ${(topAsk * 100).toFixed(1)}c diverge by ${(wsRestDivergence * 100).toFixed(1)}c`,
        );
      }
    }

    if (topAsk > band.max) {
      return reject(
        withTop,
        "entry_price",
        `REST top ask ${(topAsk * 100).toFixed(1)}c > max ${(band.max * 100).toFixed(0)}c`,
      );
    }
    if (topAsk < band.min) {
      return reject(
        withTop,
        "entry_price",
        `REST top ask ${(topAsk * 100).toFixed(1)}c < floor ${(band.min * 100).toFixed(0)}c`,
      );
    }

    let remainingCash = cashUsd;
    let principalUsd = 0;
    let grossShares = 0;
    let netShares = 0;
    let feeUsdEquivalent = 0;
    let highestAskUsed = 0;
    let levelsUsed = 0;

    for (const level of asks) {
      if (remainingCash <= 1e-9) break;
      if (level.price > band.max) break;
      const levelMaxCash = level.price * level.size;
      const takeCash = Math.min(remainingCash, levelMaxCash);
      if (takeCash <= 0) continue;

      const levelGrossShares = takeCash / level.price;
      // Official fee formula: shares * feeRate * p * (1-p), denominated in
      // USDC-equivalent. For a BUY, model the fee as shares removed from the fill.
      const levelFeeUsd = levelGrossShares * feeRate * level.price * (1 - level.price);
      const levelFeeShares = level.price > 0 ? levelFeeUsd / level.price : 0;
      const levelNetShares = Math.max(0, levelGrossShares - levelFeeShares);

      principalUsd += takeCash;
      grossShares += levelGrossShares;
      netShares += levelNetShares;
      feeUsdEquivalent += levelFeeUsd;
      remainingCash -= takeCash;
      highestAskUsed = level.price;
      levelsUsed += 1;
    }

    const fillRatio = cashUsd > 0 ? principalUsd / cashUsd : 0;
    const averageFillPrice = grossShares > 0 ? principalUsd / grossShares : 0;
    const effectivePricePerNetShare = netShares > 0 ? principalUsd / netShares : Infinity;
    const detail = {
      ...withTop,
      principalUsd,
      fillRatio,
      grossShares,
      netShares,
      feeUsdEquivalent,
      averageFillPrice,
      effectivePricePerNetShare,
      highestAskUsed,
      levelsUsed,
    };

    if (fillRatio < config.minFillRatio) {
      return reject(
        detail,
        "depth",
        `only ${(fillRatio * 100).toFixed(1)}% of $${cashUsd.toFixed(2)} could fill at <= ${(band.max * 100).toFixed(0)}c`,
      );
    }
    if (minOrderSizeShares > 0 && grossShares + 1e-9 < minOrderSizeShares) {
      return reject(
        detail,
        "minimum_size",
        `gross size ${grossShares.toFixed(3)} shares < market minimum ${minOrderSizeShares.toFixed(3)} shares`,
      );
    }
    if (averageFillPrice > band.max + 1e-9) {
      return reject(
        detail,
        "entry_price",
        `average fill ${(averageFillPrice * 100).toFixed(1)}c > max ${(band.max * 100).toFixed(0)}c`,
      );
    }
    if (!Number.isFinite(effectivePricePerNetShare) || netShares <= 0) {
      return reject(detail, "invalid_net_shares", "fee-adjusted net shares are invalid");
    }

    return { executable: true, ...detail };
  } catch (err) {
    return reject(base, "snapshot_failure", `execution snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function simulateTakerSell(
  market: MarketInfo,
  side: SideName,
  shares: number,
  wsBid?: number,
  // Stop-loss exits must not be blocked because prices moved between feeds mid-crash;
  // book freshness and depth are still enforced.
  opts: { skipPriceAgreement?: boolean } = {},
): Promise<import("./types.js").SellSimulation> {
  const tokenId = tokenForSide(market, side);
  const base = {
    executable: false,
    tokenId,
    requestedShares: shares,
    sharesSold: 0,
    fillRatio: 0,
    grossProceedsUsd: 0,
    feeUsdEquivalent: 0,
    netProceedsUsd: 0,
    averageFillPrice: 0,
    topBid: 0,
    wsBid,
    lowestBidUsed: 0,
    levelsUsed: 0,
    bookAgeMs: Infinity,
    tickSize: market.tickSize,
    feeRate: 0,
    snapshotTimestampMs: 0,
  } satisfies import("./types.js").SellSimulation;

  const fail = (category: ExecutionRejectCategory, reason: string, extra: Partial<import("./types.js").SellSimulation> = {}) => ({
    ...base, ...extra, executable: false, rejectCategory: category, reason,
  }) satisfies import("./types.js").SellSimulation;

  try {
    const [book, price, info] = await Promise.all([
      getJson(`${config.clobRest}/book?token_id=${encodeURIComponent(tokenId)}`),
      // For a taker SELL, the executable side is the best bid; Polymarket /price BUY is the bid side.
      getJson(`${config.clobRest}/price?token_id=${encodeURIComponent(tokenId)}&side=BUY`),
      getJson(`${config.clobRest}/clob-markets/${encodeURIComponent(market.conditionId)}`),
    ]);
    const bookAssetId = String(book?.asset_id ?? book?.tokenId ?? book?.token_id ?? "") || undefined;
    const bookConditionId = String(book?.market ?? book?.conditionId ?? book?.condition_id ?? "") || undefined;
    if (bookAssetId && bookAssetId !== tokenId) return fail("asset_mismatch", "REST book asset_id mismatch");
    if (bookConditionId && market.conditionId && bookConditionId !== market.conditionId) return fail("condition_mismatch", "REST book condition mismatch");

    const snapTs = timestampMs(book?.timestamp);
    if (snapTs == null) return fail("stale_book", "order book has no usable timestamp");
    const age = Math.max(0, Date.now() - snapTs);
    const tickSize = n(book?.tick_size ?? book?.tickSize) ?? n(info?.mts) ?? market.tickSize;
    const feeRate = n(info?.fd?.r) ?? ((n(info?.tbf) ?? 0) / 10_000);
    const restBidPrice = n(price?.price);
    const bids: BookLevel[] = (Array.isArray(book?.bids) ? book.bids : [])
      .map((x: any) => ({ price: Number(x?.price), size: Number(x?.size) }))
      .filter((x: BookLevel) => Number.isFinite(x.price) && Number.isFinite(x.size) && x.price > 0 && x.price < 1 && x.size > 0)
      .sort((a: BookLevel, b: BookLevel) => b.price - a.price);
    if (age > config.maxBookAgeMs) return fail("stale_book", `order book is stale (${age.toFixed(0)}ms old)`, { bookAgeMs: age, tickSize, feeRate, snapshotTimestampMs: snapTs });
    if (!bids.length) return fail("empty_book", "order book has no bids", { bookAgeMs: age, tickSize, feeRate, snapshotTimestampMs: snapTs });
    if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate > 1) return fail("invalid_fee", `invalid fee rate ${feeRate}`);

    const topBid = bids[0].price;
    if (restBidPrice != null && !opts.skipPriceAgreement) {
      const d = Math.abs(restBidPrice - topBid);
      const tolerance = Math.max(tickSize, 0.001) * config.maxRestPriceDivergenceTicks + 1e-9;
      if (d > tolerance) return fail("rest_price_mismatch", `REST /book bid ${(topBid*100).toFixed(1)}c vs /price BUY ${(restBidPrice*100).toFixed(1)}c diverge by ${(d*100).toFixed(1)}c`, { topBid, restBidPrice, restBookPriceDivergence: d, bookAgeMs: age, tickSize, feeRate, snapshotTimestampMs: snapTs });
    }
    if (wsBid != null && Number.isFinite(wsBid) && !opts.skipPriceAgreement) {
      const d = Math.abs(wsBid - topBid);
      const tolerance = Math.max(tickSize, 0.001) * config.maxWsRestDivergenceTicks + 1e-9;
      if (d > tolerance) return fail("ws_rest_divergence", `WS bid ${(wsBid*100).toFixed(1)}c vs REST bid ${(topBid*100).toFixed(1)}c diverge by ${(d*100).toFixed(1)}c`, { topBid, restBidPrice, wsRestDivergence: d, bookAgeMs: age, tickSize, feeRate, snapshotTimestampMs: snapTs });
    }

    let remaining = shares;
    let sharesSold = 0;
    let grossProceedsUsd = 0;
    let feeUsdEquivalent = 0;
    let lowestBidUsed = topBid;
    let levelsUsed = 0;
    for (const level of bids) {
      if (remaining <= 1e-9) break;
      const takeShares = Math.min(remaining, level.size);
      if (takeShares <= 0) continue;
      const gross = takeShares * level.price;
      const fee = takeShares * feeRate * level.price * (1 - level.price);
      sharesSold += takeShares;
      grossProceedsUsd += gross;
      feeUsdEquivalent += fee;
      remaining -= takeShares;
      lowestBidUsed = level.price;
      levelsUsed += 1;
    }
    const fillRatio = shares > 0 ? sharesSold / shares : 0;
    const netProceedsUsd = Math.max(0, grossProceedsUsd - feeUsdEquivalent);
    const averageFillPrice = sharesSold > 0 ? grossProceedsUsd / sharesSold : 0;
    const detail = {
      executable: fillRatio >= config.minFillRatio,
      tokenId, requestedShares: shares, sharesSold, fillRatio, grossProceedsUsd, feeUsdEquivalent,
      netProceedsUsd, averageFillPrice, topBid, restBidPrice, wsBid, lowestBidUsed, levelsUsed,
      bookAgeMs: age, tickSize, feeRate, snapshotTimestampMs: snapTs,
    } satisfies import("./types.js").SellSimulation;
    if (fillRatio < config.minFillRatio) return { ...detail, executable: false, rejectCategory: "depth", reason: `only ${(fillRatio*100).toFixed(1)}% of shares could sell` };
    return detail;
  } catch (err) {
    return fail("snapshot_failure", `exit snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

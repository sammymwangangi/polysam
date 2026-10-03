import { buildCandles, realizedExpectedMoveUsd, structureLabel, trendFromCandles } from "./candles.js";
import { config } from "./config.js";
import type { ChartBrain, LlmOpinion, MarketQuotes, PriceTick, SammyDecision, SideName } from "./types.js";

function sideSign(side: SideName): number { return side === "Up" ? 1 : -1; }
function opposite(side: SideName): SideName { return side === "Up" ? "Down" : "Up"; }

function scoreCandle(side: SideName, label?: string): { score: number; reason?: string; warning?: string } {
  if (!label) return { score: 0 };
  const bullish = side === "Up";
  if ((bullish && label === "strong_bullish") || (!bullish && label === "strong_bearish")) {
    return { score: 2.2, reason: `strong ${side.toLowerCase()} candle body with limited adverse wick` };
  }
  if ((bullish && label === "bullish_rejection") || (!bullish && label === "bearish_rejection")) {
    return { score: 1.8, reason: `${side.toLowerCase()} rejection wick shows failed push from the other side` };
  }
  if (label === "indecision") return { score: -2.4, warning: "thin indecision candle with meaningful wicks on both sides" };
  if ((bullish && label === "bearish_rejection") || (!bullish && label === "bullish_rejection")) {
    return { score: -2.2, warning: `strong rejection wick against ${side}` };
  }
  if ((bullish && label === "bullish") || (!bullish && label === "bearish")) {
    return { score: 0.8, reason: `current candle still supports ${side}` };
  }
  if ((bullish && label === "bearish") || (!bullish && label === "bullish")) {
    return { score: -0.9, warning: `current candle body is pushing against ${side}` };
  }
  return { score: 0 };
}

function trendScore(side: SideName, trend: SideName | "Flat", weight: number): number {
  if (trend === "Flat") return 0;
  return trend === side ? weight : -weight;
}

function chooseCandidate(quotes: MarketQuotes): { side?: SideName; ask?: number } {
  const candidates = (["Up", "Down"] as const)
    .map((side) => ({ side, ask: quotes[side].ask }))
    .filter((x): x is { side: SideName; ask: number } => x.ask != null && x.ask >= config.entryMinPrice && x.ask <= config.entryMaxPrice)
    .sort((a, b) => b.ask - a.ask);
  return candidates[0] ?? {};
}


function candleSupports(side: SideName, label?: string): boolean {
  if (!label) return false;
  return side === "Up"
    ? ["strong_bullish", "bullish_rejection", "bullish"].includes(label)
    : ["strong_bearish", "bearish_rejection", "bearish"].includes(label);
}

function structureSupports(side: SideName, structure: string): boolean {
  return side === "Up" ? structure.startsWith("HH/HL") : structure.startsWith("LH/LL");
}

function llmAdjustment(side: SideName, opinion?: LlmOpinion): { score: number; reason?: string; warning?: string } {
  if (!opinion || opinion.stale || opinion.error) return { score: 0 };
  if (opinion.bias === side) {
    const add = opinion.quality === "strong" ? 1.0 : opinion.quality === "medium" ? 0.55 : 0.2;
    return { score: add, reason: `LLM cached view agrees: ${opinion.regime}` };
  }
  if (opinion.bias === "Wait") return { score: -0.25, warning: `LLM cached view is WAIT: ${opinion.regime}` };
  const sub = opinion.quality === "strong" ? -1.25 : opinion.quality === "medium" ? -0.65 : -0.25;
  return { score: sub, warning: `LLM cached view opposes ${side}: ${opinion.regime}` };
}

export function buildChartBrain(
  rawTicks: PriceTick[],
  twapNow: number | undefined,
  twapOpen: number | undefined,
  secondsRemaining: number,
  llmOpinion?: LlmOpinion,
): ChartBrain {
  const candles15s = buildCandles(rawTicks, 15_000, 32);
  const current15s = candles15s.at(-1);
  const previous15s = candles15s.at(-2);
  const candles30s = buildCandles(rawTicks, 30_000, 20);
  const candles60s = buildCandles(rawTicks, 60_000, 12);
  const trend30s = trendFromCandles(candles30s, 3);
  const trend60s = trendFromCandles(candles60s, 3);
  const structure15s = structureLabel(candles15s);
  const strikeDistanceUsd = twapNow != null && twapOpen != null ? twapNow - twapOpen : undefined;
  const twapSide: SideName | "Flat" = strikeDistanceUsd == null || Math.abs(strikeDistanceUsd) < 0.01 ? "Flat" : strikeDistanceUsd > 0 ? "Up" : "Down";
  const { expectedMoveUsd, volBps } = realizedExpectedMoveUsd(rawTicks, secondsRemaining);
  const safetyRatio = expectedMoveUsd && strikeDistanceUsd != null ? Math.abs(strikeDistanceUsd) / Math.max(0.01, expectedMoveUsd) : undefined;

  const scoreFor = (side: SideName) => {
    let score = 0;
    const reasons: string[] = [];
    const warnings: string[] = [];

    if (twapSide === side) { score += 2.0; reasons.push(`TWAP is on the ${side} side of the strike`); }
    else if (twapSide !== "Flat") { score -= 2.8; warnings.push(`TWAP currently favors ${opposite(side)}`); }
    else warnings.push("TWAP is effectively flat to the strike");

    const cur = scoreCandle(side, current15s?.label);
    score += cur.score; if (cur.reason) reasons.push(cur.reason); if (cur.warning) warnings.push(cur.warning);
    const prev = scoreCandle(side, previous15s?.label);
    score += prev.score * 0.55; if (prev.reason) reasons.push(`previous: ${prev.reason}`); if (prev.warning) warnings.push(`previous: ${prev.warning}`);

    score += trendScore(side, trend30s, 1.35);
    if (trend30s === side) reasons.push("30s trend agrees"); else if (trend30s !== "Flat") warnings.push("30s trend disagrees");
    score += trendScore(side, trend60s, 1.05);
    if (trend60s === side) reasons.push("60s trend agrees"); else if (trend60s !== "Flat") warnings.push("60s trend disagrees");

    if ((side === "Up" && structure15s.startsWith("HH/HL")) || (side === "Down" && structure15s.startsWith("LH/LL"))) {
      score += 1.25; reasons.push(`15s structure is ${structure15s}`);
    } else if (structure15s === "expanding/choppy" || structure15s === "mixed") {
      score -= 0.35; warnings.push(`structure is ${structure15s}`);
    } else if ((side === "Up" && structure15s.startsWith("LH/LL")) || (side === "Down" && structure15s.startsWith("HH/HL"))) {
      score -= 1.25; warnings.push(`15s structure opposes ${side}: ${structure15s}`);
    }

    const recent = rawTicks.slice(-25).sort((a, b) => a.tsMs - b.tsMs);
    if (recent.length >= 6) {
      const now = recent[recent.length - 1].value;
      const prior5 = recent[Math.max(0, recent.length - 6)].value;
      const move5 = ((now - prior5) / prior5) * 10_000 * sideSign(side);
      if (move5 >= 1.5) { score += 1.0; reasons.push(`fast 5s price impulse supports ${side}`); }
      else if (move5 <= -1.5) { score -= 1.15; warnings.push(`fast 5s price impulse is against ${side}`); }
    }

    if (safetyRatio != null) {
      if (safetyRatio >= 2.0) { score += 1.7; reasons.push(`strike safety ${safetyRatio.toFixed(2)}x is strong`); }
      else if (safetyRatio >= 1.25) { score += 1.0; reasons.push(`strike safety ${safetyRatio.toFixed(2)}x is healthy`); }
      else if (safetyRatio >= config.minStrikeSafety) { score += 0.25; reasons.push(`strike safety ${safetyRatio.toFixed(2)}x is marginal`); }
      else { score -= 1.7; warnings.push(`strike safety ${safetyRatio.toFixed(2)}x is too small for remaining volatility`); }
    }

    const llm = llmAdjustment(side, llmOpinion);
    score += llm.score; if (llm.reason) reasons.push(llm.reason); if (llm.warning) warnings.push(llm.warning);
    return { score, reasons, warnings };
  };

  const up = scoreFor("Up");
  const down = scoreFor("Down");
  const preferredSide: SideName | undefined = up.score === down.score ? undefined : up.score > down.score ? "Up" : "Down";
  const preferred = preferredSide === "Up" ? up : preferredSide === "Down" ? down : { score: 0, reasons: [], warnings: [] };

  return {
    side: twapSide,
    scoreUp: up.score,
    scoreDown: down.score,
    preferredSide,
    preferredScore: preferred.score,
    reasons: preferred.reasons,
    warnings: preferred.warnings,
    structure15s,
    trend30s,
    trend60s,
    safetyRatio,
    expectedMoveUsd,
    strikeDistanceUsd,
    recentVolBps: volBps,
    current15s,
    previous15s,
    candles15s,
  };
}

export function decideSammy(
  brain: ChartBrain | undefined,
  quotes: MarketQuotes,
  secondsRemaining: number,
  feedsReady: boolean,
): SammyDecision {
  if (!feedsReady || !brain) return { action: "WAIT", reason: "market data not ready", gate: "data_not_ready" };
  const earliestAllowed = config.earlyLockEnabled ? config.earlyLockMaxSecondsRemaining : config.maxSecondsRemaining;
  if (secondsRemaining > earliestAllowed) return { action: "WAIT", reason: `Sammy waits until T-${earliestAllowed}s`, gate: "too_early" };
  if (secondsRemaining < config.minSecondsRemaining) return { action: "SKIP", reason: `only ${secondsRemaining.toFixed(0)}s remain`, gate: "too_late" };

  const candidate = chooseCandidate(quotes);
  if (!candidate.side || candidate.ask == null) {
    return { action: "WAIT", reason: `no side is inside ${(config.entryMinPrice * 100).toFixed(0)}-${(config.entryMaxPrice * 100).toFixed(0)}c entry band`, gate: "price_band" };
  }
  const side = candidate.side;
  const other = side === "Up" ? "Down" : "Up";
  const bid = quotes[side].bid;
  if (bid == null) return { action: "WAIT", reason: `${side} bid unavailable`, gate: "book_not_ready" };
  const spread = candidate.ask - bid;
  if (spread > config.maxSpread) return { action: "SKIP", reason: `spread ${(spread * 100).toFixed(1)}c too wide`, gate: "spread" };

  const score = side === "Up" ? brain.scoreUp : brain.scoreDown;
  if (brain.side !== side) return { action: "WAIT", side, ask: candidate.ask, score, reason: `entry requires current TWAP side to agree with ${side}`, gate: "twap_side" };
  if (brain.current15s?.label === "indecision") return { action: "WAIT", side, ask: candidate.ask, score, reason: "thin candle with wicks on both sides: no clear control", gate: "indecision" };

  const isEarlyLockWindow = config.earlyLockEnabled && secondsRemaining > config.maxSecondsRemaining;
  if (isEarlyLockWindow) {
    if (brain.safetyRatio == null || brain.safetyRatio < config.earlyLockMinStrikeSafety) {
      return { action: "WAIT", side, ask: candidate.ask, score, safetyRatio: brain.safetyRatio, reason: `early-lock safety ${brain.safetyRatio?.toFixed(2) ?? "n/a"}x < ${config.earlyLockMinStrikeSafety.toFixed(2)}x`, gate: "early_lock_safety" };
    }
    if (score < config.earlyLockMinScore) {
      return { action: "WAIT", side, ask: candidate.ask, score, safetyRatio: brain.safetyRatio, reason: `early-lock chart score ${score.toFixed(2)} < ${config.earlyLockMinScore.toFixed(2)}`, gate: "early_lock_score" };
    }
    if (brain.trend30s !== side || brain.trend60s !== side) {
      return { action: "WAIT", side, ask: candidate.ask, score, safetyRatio: brain.safetyRatio, reason: `early-lock requires both 30s and 60s trend to agree with ${side}`, gate: "early_lock_trend" };
    }
    if (!structureSupports(side, brain.structure15s) && !candleSupports(side, brain.current15s?.label)) {
      return { action: "WAIT", side, ask: candidate.ask, score, safetyRatio: brain.safetyRatio, reason: `early-lock needs supportive structure or a strong/rejection candle for ${side}`, gate: "early_lock_structure" };
    }
    return {
      action: side === "Up" ? "PAPER_BUY_UP" : "PAPER_BUY_DOWN",
      side, ask: candidate.ask, score, safetyRatio: brain.safetyRatio,
      reason: `${side} EARLY LOCK setup passed stricter dominance rules at T-${secondsRemaining.toFixed(0)}s`,
      gate: "early_lock_candidate",
    };
  }

  if (brain.safetyRatio != null && brain.safetyRatio < config.minStrikeSafety) {
    return { action: "WAIT", side, ask: candidate.ask, score, safetyRatio: brain.safetyRatio, reason: `strike safety ${brain.safetyRatio.toFixed(2)}x too low`, gate: "strike_safety" };
  }
  if (score < config.minSammyScore) {
    return { action: "WAIT", side, ask: candidate.ask, score, safetyRatio: brain.safetyRatio, reason: `chart score ${score.toFixed(2)} < ${config.minSammyScore.toFixed(2)}`, gate: "chart_score" };
  }

  return {
    action: side === "Up" ? "PAPER_BUY_UP" : "PAPER_BUY_DOWN",
    side,
    ask: candidate.ask,
    score,
    safetyRatio: brain.safetyRatio,
    reason: `${side} late-confirmation setup passed Sammy chart rules`,
    gate: "candidate",
  };
}

export interface LateFavouriteDecision {
  side?: SideName;
  ask?: number;
  reason: string;
  gate: string;
}

/**
 * LATE FAVOURITE (paper-only): buy the side priced inside [min, max) in the last
 * lateFavMaxSecondsRemaining..lateFavMinSecondsRemaining seconds, but only when both the
 * TWAP and raw spot are on that side of the strike. Distances are (price - TWAP open) in USD.
 */
export function decideLateFavourite(
  quotes: MarketQuotes,
  secondsRemaining: number,
  twapDistanceUsd: number | undefined,
  rawDistanceUsd: number | undefined,
  feedsReady: boolean,
): LateFavouriteDecision {
  if (!feedsReady || twapDistanceUsd == null || rawDistanceUsd == null) return { reason: "market data not ready", gate: "data_not_ready" };
  if (secondsRemaining > config.lateFavMaxSecondsRemaining) return { reason: `waits until T-${config.lateFavMaxSecondsRemaining}s`, gate: "too_early" };
  if (secondsRemaining < config.lateFavMinSecondsRemaining) return { reason: `entry window closes at T-${config.lateFavMinSecondsRemaining}s`, gate: "too_late" };
  const side = (["Up", "Down"] as const).find((s) => {
    const ask = quotes[s].ask;
    return ask != null && ask >= config.lateFavMinPrice && ask < config.lateFavMaxPrice;
  });
  if (!side) return { reason: `no side priced ${(config.lateFavMinPrice * 100).toFixed(0)}-${(config.lateFavMaxPrice * 100).toFixed(0)}c`, gate: "price_band" };
  const ask = quotes[side].ask!;
  const sign = sideSign(side);
  if (twapDistanceUsd * sign <= 0.01) return { side, ask, reason: `TWAP is not on the ${side} side of the strike`, gate: "twap_side" };
  if (rawDistanceUsd * sign <= 0.01) return { side, ask, reason: `raw spot is not on the ${side} side of the strike`, gate: "raw_side" };
  return { side, ask, reason: `${side} favourite at ${(ask * 100).toFixed(0)}c with TWAP and raw spot both on its side at T-${secondsRemaining.toFixed(0)}s`, gate: "late_fav_entry" };
}

export function exitStructureScore(side: SideName, brain?: ChartBrain): number {
  if (!brain) return 0;
  const own = side === "Up" ? brain.scoreUp : brain.scoreDown;
  const other = side === "Up" ? brain.scoreDown : brain.scoreUp;
  return own - other;
}

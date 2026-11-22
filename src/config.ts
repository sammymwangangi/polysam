import process from "node:process";
import { parseLiveWindows, parseSkipDays } from "./liveWindows.js";
import type { LiveSides } from "./types.js";
import fs from "node:fs";

/** LIVE_SIDES: Both (default), Up or Down. Any other value stops startup instead of trading both by mistake. */
export function parseLiveSides(raw: string | undefined): LiveSides {
  const v = (raw ?? "").trim().toLowerCase();
  if (!v || v === "both") return "Both";
  if (v === "up") return "Up";
  if (v === "down") return "Down";
  throw new Error(`Invalid LIVE_SIDES "${raw}": use Both, Up or Down`);
}

if (fs.existsSync(".env")) process.loadEnvFile(".env");

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid number for ${name}: ${raw}`);
  return parsed;
}
function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}
/** "START-END" whole hours (start inclusive, end exclusive; may wrap midnight). Empty or "off" disables. */
function list(name: string, fallback: string): string[] {
  return (process.env[name] ?? fallback).split(",").map((s) => s.trim()).filter(Boolean);
}
/** POLYMARKET_BUILDER_CODE: 32-byte hex from the builder profile. A malformed code is ignored (warned), never sent. */
function builderCode(): string {
  const raw = (process.env.POLYMARKET_BUILDER_CODE ?? "").trim();
  if (!raw) return "";
  if (/^0x[0-9a-fA-F]{64}$/.test(raw)) return raw;
  console.warn("[builder] POLYMARKET_BUILDER_CODE is not a 0x-prefixed 32-byte hex code; orders are sent WITHOUT a builder code");
  return "";
}
/** An http(s) link, or "" when empty or malformed (warned, never sent: Telegram refuses posts with a bad button link). */
function urlOrEmpty(name: string): string {
  const raw = (process.env[name] ?? "").trim();
  if (!raw || /^https?:\/\/\S+$/.test(raw)) return raw;
  console.warn(`[config] ${name} is not an http(s) link; ignored`);
  return "";
}
/** One of `allowed` (lower case); anything else is warned and replaced by `fallback`. */
function oneOf(name: string, allowed: string[], fallback: string): string {
  const raw = (process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  if (allowed.includes(raw)) return raw;
  console.warn(`[config] ${name}="${raw}" is not one of ${allowed.join(", ")}; using ${fallback}`);
  return fallback;
}
/** "HH:MM" EAT, or "" (off). */
function clockTime(name: string, fallback: string): string {
  const raw = (process.env[name] ?? fallback).trim();
  if (raw && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(raw)) throw new Error(`${name}: invalid time "${raw}" (use HH:MM, e.g. 23:10)`);
  return raw;
}
function hourWindow(name: string, fallback: string): { startHour: number; endHour: number } | undefined {
  const raw = (process.env[name] ?? fallback).trim();
  if (raw === "" || raw.toLowerCase() === "off") return undefined;
  const m = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(raw);
  const startHour = Number(m?.[1]), endHour = Number(m?.[2]);
  if (!m || startHour > 23 || endHour > 24 || startHour === endHour) throw new Error(`Invalid hour window for ${name}: ${raw} (expected e.g. 15-19)`);
  return { startHour, endHour };
}

export const config = {
  mode: process.env.MODE ?? "paper",
  settlementResearchModel: process.env.SETTLEMENT_RESEARCH_MODEL ?? "",
  realAccountMode: (process.env.REAL_ACCOUNT_MODE ?? "off").toLowerCase(),
  /** Paper-only pause (dashboard PAUSE PAPER): no new paper trades, live keeps trading on the same signals. Saved to .env. */
  paperPaused: bool("PAPER_PAUSED", false),
  polymarketWalletAddress: process.env.POLYMARKET_WALLET_ADDRESS ?? "",
  polymarketPrivateKey: process.env.POLYMARKET_PRIVATE_KEY ?? "",
  polymarketBuilderApiKey:process.env.POLYMARKET_BUILDER_API_KEY ?? "",
  polymarketBuilderSecret:process.env.POLYMARKET_BUILDER_SECRET ?? "",
  polymarketBuilderPassphrase:process.env.POLYMARKET_BUILDER_PASSPHRASE ?? "",
  // Builders Program attribution: tags every live order with this builder profile's code (volume, rewards, fees).
  polymarketBuilderCode: builderCode(),
  realAccountPollSeconds: num("REAL_ACCOUNT_POLL_SECONDS", 15),

  // Trading time is calibrated against Polymarket CLOB server time and then
  // advanced with a monotonic clock. Local workstation time is never trusted
  // for market countdowns or entry/expiry gates.
  timeSyncSamples: Math.min(9, Math.max(3, Math.round(num("TIME_SYNC_SAMPLES", 5)))),
  timeSyncIntervalMs: Math.max(5_000, Math.round(num("TIME_SYNC_INTERVAL_MS", 30_000))),
  timeSyncMaxAgeMs: Math.max(10_000, Math.round(num("TIME_SYNC_MAX_AGE_MS", 90_000))),
  timeSyncMaxRttMs: Math.max(100, Math.round(num("TIME_SYNC_MAX_RTT_MS", 2_000))),
  timeSyncRequestTimeoutMs: Math.max(500, Math.round(num("TIME_SYNC_REQUEST_TIMEOUT_MS", 3_000))),
  polygonRpcUrl: process.env.POLYGON_RPC_URL ?? "https://polygon-bor.publicnode.com",
  // Read-only fallbacks for balance queries when the primary RPC is overloaded (HTTP 429/5xx/529).
  polygonRpcFallbackUrls: (process.env.POLYGON_RPC_FALLBACK_URLS ?? "https://polygon.drpc.org,https://polygon.gateway.tenderly.co,https://1rpc.io/matic")
    .split(",").map((u) => u.trim()).filter(Boolean),
  pusdContract: process.env.PUSD_CONTRACT ?? "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB",

  // Real-money pilot. Arming is NEVER persisted across process restarts.
  liveTradingEnabled: bool("LIVE_TRADING_ENABLED", false),
  liveStakeUsd: num("LIVE_STAKE_USD", 5),
  liveMaxDailyLossUsd: num("LIVE_MAX_DAILY_LOSS_USD", 5),
  liveMaxOpenPositions: Math.max(1, Math.round(num("LIVE_MAX_OPEN_POSITIONS", 1))),
  livePilotMaxTrades: Math.max(1, Math.round(num("LIVE_PILOT_MAX_TRADES", 10))),
  liveMinCashBufferUsd: num("LIVE_MIN_CASH_BUFFER_USD", 0.25),
  liveMaxSlippageCents: num("LIVE_MAX_SLIPPAGE_CENTS", 2),
  // Abort a live BUY when the ask has fallen more than this since the signal: a falling price is not a bargain.
  liveMaxEntryDropCents: num("LIVE_MAX_ENTRY_DROP_CENTS", 3),
  // Live may pay up to this many cents above SAMMY_ENTRY_MAX_PRICE when the ask ticks up between signal and order.
  liveMaxPriceToleranceCents: num("LIVE_MAX_PRICE_TOLERANCE_CENTS", 0),
  // Keep the account, open-order and position checks fresh in the background while a live entry is possible,
  // so a signal only waits for the order-book checks. A cached value older than LIVE_PREWARM_MAX_AGE_MS (or
  // fetched before the last order) is never used; the signal then fetches it fresh as before.
  livePrewarm: bool("LIVE_PREWARM", true),
  livePrewarmIntervalMs: Math.max(1_000, num("LIVE_PREWARM_INTERVAL_MS", 2_500)),
  livePrewarmMaxAgeMs: Math.min(10_000, Math.max(1_000, num("LIVE_PREWARM_MAX_AGE_MS", 4_000))),
  liveFokRetryCount: Math.min(5, Math.max(0, Math.round(num("LIVE_FOK_RETRY_COUNT", 0)))),
  liveFokRetryDelayMs: Math.max(0, Math.round(num("LIVE_FOK_RETRY_DELAY_MS", 250))),
  liveFokRetryMaxTotalMs: Math.max(0, Math.round(num("LIVE_FOK_RETRY_MAX_TOTAL_MS", 1_500))),
  liveRequireReadinessGate: bool("LIVE_REQUIRE_READINESS_GATE", false),
  liveDailyTimezone: process.env.LIVE_DAILY_TIMEZONE ?? "Africa/Nairobi",
  // No new live entries in this EAT window (US-session volatility); paper keeps trading to gather evidence.
  livePauseHoursEat: hourWindow("LIVE_PAUSE_HOURS_EAT", "15-19"),
  // Minute-precision schedule for LIVE entries, e.g. "11:00-11:30,13:20-14:00". Empty = no schedule (any time).
  liveWindowsEat: parseLiveWindows(process.env.LIVE_WINDOWS_EAT),
  // Weekdays (EAT) with no new LIVE entries at all, e.g. "Fri". Paper still trades every day.
  liveSkipDaysEat: parseSkipDays(process.env.LIVE_SKIP_DAYS_EAT),
  // Which side LIVE may buy: Both, Up or Down. The other side keeps trading on paper. Dashboard: LIVE SIDE toggle.
  liveSides: parseLiveSides(process.env.LIVE_SIDES),
  liveAutoRedeem: bool("LIVE_AUTO_REDEEM", true),
  liveMinCompletedTrades: Math.max(1, Math.round(num("LIVE_MIN_COMPLETED_TRADES", 50))),
  liveRequirePositivePnl: bool("LIVE_REQUIRE_POSITIVE_PNL", true),
  // Which Up/Down market SAMMY trades: ASSET (ETH, BTC, SOL, XRP) and WINDOW_SECONDS (300 = 5m, 900 = 15m).
  asset: (process.env.ASSET ?? "ETH").toUpperCase(),
  windowSeconds: num("WINDOW_SECONDS", 300),

  bankrollUsd: num("PAPER_BANKROLL_USD", 100),
  stakeUsd: num("PAPER_STAKE_USD", 10),
  maxDailyLossUsd: num("MAX_DAILY_LOSS_USD", 25),
  maxOpenPositions: Math.max(1, Math.round(num("MAX_OPEN_POSITIONS", 1))),

  entryMinPrice: num("SAMMY_ENTRY_MIN_PRICE", 0.85),
  entryMaxPrice: num("SAMMY_ENTRY_MAX_PRICE", 0.95),
  // Opt-in paper-only research. Zero leaves the existing SAMMY strategy unchanged.
  researchMinEffectiveEntryPrice: num("RESEARCH_MIN_EFFECTIVE_ENTRY_PRICE", 0),
  maxSecondsRemaining: num("SAMMY_MAX_SECONDS_REMAINING", 110),
  minSecondsRemaining: num("SAMMY_MIN_SECONDS_REMAINING", 12),
  confirmTicks: Math.max(1, Math.round(num("SAMMY_CONFIRM_TICKS", 2))),
  // Re-check the entry decision the moment a quote moves into/near the entry band instead of waiting for the
  // next 1s tick. Confirmation becomes time-based ((ticks - 1) seconds) so the strategy itself is unchanged.
  eventDrivenEntry: bool("EVENT_DRIVEN_ENTRY", true),
  // Once SAMMY has exited a position in a market, take no new entry in that same market.
  noReentryAfterExit: bool("SAMMY_NO_REENTRY_AFTER_EXIT", true),

  // Optional earlier entry when one side already looks firmly dominant.
  // This is NOT treated as a resolved market; it is a stricter momentum exception.
  earlyLockEnabled: bool("SAMMY_EARLY_LOCK_ENABLED", true),
  earlyLockMaxSecondsRemaining: num("SAMMY_EARLY_LOCK_MAX_SECONDS_REMAINING", 165),
  earlyLockMinScore: num("SAMMY_EARLY_LOCK_MIN_SCORE", 7.0),
  earlyLockMinStrikeSafety: num("SAMMY_EARLY_LOCK_MIN_STRIKE_SAFETY", 1.5),
  earlyLockConfirmTicks: Math.max(1, Math.round(num("SAMMY_EARLY_LOCK_CONFIRM_TICKS", 3))),
  // LOG-ONLY volatility guard: tags every entry with the ETH TWAP move over the previous 60 minutes and whether
  // it exceeds this % of price. It never blocks a trade; `npm run report:experiments` measures whether it should.
  volGuardMaxMove60mPct: num("VOL_GUARD_MAX_MOVE_60M_PCT", 0.36),
  minSammyScore: num("SAMMY_MIN_SCORE", 5.5),
  maxSpread: num("SAMMY_MAX_SPREAD", 0.05),
  minStrikeSafety: num("SAMMY_MIN_STRIKE_SAFETY", 0.55),

  stopPositionValueRatio: num("STOP_POSITION_VALUE_RATIO", 0.70),
  emergencyStopValueRatio: num("EMERGENCY_STOP_VALUE_RATIO", 0.40),
  // Fixed-dollar stop, 0 = off. Fires on the first tick below (stake - N), ignoring grace/confirm ticks.
  liveStopLossUsd: num("LIVE_STOP_LOSS_USD", 0),
  paperStopLossUsd: num("PAPER_STOP_LOSS_USD", 0),
  // Ride every paper and live position to the official result: disables all stops and chart/TWAP exits.
  holdToSettlement: bool("HOLD_TO_SETTLEMENT", false),
  // Check the dollar/emergency stops on every websocket bid update, not only once per loop tick.
  fastStopCheck: bool("FAST_STOP_CHECK", true),
  // LIVE only: on a dollar/emergency stop, send the FOK sell straight away (no REST pre-checks).
  liveFastStopExit: bool("LIVE_FAST_STOP_EXIT", false),
  liveStopMaxSlippageCents: num("LIVE_STOP_MAX_SLIPPAGE_CENTS", 5),
  exitGraceSeconds: num("EXIT_GRACE_SECONDS", 8),
  structureExitScore: num("STRUCTURE_EXIT_SCORE", -6.0),
  structureExitConfirmTicks: Math.max(1, Math.round(num("STRUCTURE_EXIT_CONFIRM_TICKS", 3))),
  twapExitMaxStructureScore: num("TWAP_EXIT_MAX_STRUCTURE_SCORE", 0.0),
  twapExitConfirmTicks: Math.max(1, Math.round(num("TWAP_EXIT_CONFIRM_TICKS", 3))),
  hardStopConfirmTicks: Math.max(1, Math.round(num("HARD_STOP_CONFIRM_TICKS", 2))),
  minExitSecondsRemaining: num("MIN_EXIT_SECONDS_REMAINING", 2),

  referenceToleranceMs: num("REFERENCE_TOLERANCE_MS", 4_000),
  referenceAcquireDeadlineSeconds: num("REFERENCE_ACQUIRE_DEADLINE_SECONDS", 15),
  rawOpenToleranceMs: num("RAW_OPEN_TOLERANCE_MS", 5_000),
  requireRawSpot: true,
  maxTwapAgeMs: num("MAX_TWAP_AGE_MS", 5_000),
  maxRawSpotAgeMs: num("MAX_RAW_SPOT_AGE_MS", 3_000),
  maxWsQuoteAgeMs: num("MAX_WS_QUOTE_AGE_MS", 2_500),
  rtdsWatchdogIntervalMs: num("RTDS_WATCHDOG_INTERVAL_MS", 1_000),
  rtdsStartupGraceMs: num("RTDS_STARTUP_GRACE_MS", 8_000),
  rtdsReconnectBaseMs: num("RTDS_RECONNECT_BASE_MS", 750),
  rtdsReconnectMaxMs: num("RTDS_RECONNECT_MAX_MS", 5_000),
  // The order-book websocket can deliver messages that are tens of seconds old while still arriving steadily.
  // Past this lag (Polymarket's own message timestamp vs server time) quotes are not trusted and the feed reconnects.
  maxWsStreamLagMs: num("MAX_WS_STREAM_LAG_MS", 4_000),
  wsLagReconnectCooldownMs: num("WS_LAG_RECONNECT_COOLDOWN_MS", 10_000),
  clobReconnectBaseMs: num("CLOB_RECONNECT_BASE_MS", 750),
  clobReconnectMaxMs: num("CLOB_RECONNECT_MAX_MS", 5_000),
  maxBookAgeMs: num("MAX_BOOK_AGE_MS", 2_500),
  executionTimeoutMs: num("EXECUTION_TIMEOUT_MS", 2_500),
  maxWsRestDivergenceTicks: num("MAX_WS_REST_DIVERGENCE_TICKS", 3),
  maxRestPriceDivergenceTicks: num("MAX_REST_PRICE_DIVERGENCE_TICKS", 3),
  minFillRatio: num("MIN_FILL_RATIO", 0.995),
  // retained for the CLOB feed's adverse quote-shock detector
  adverseAskWindowMs: 5_000,
  adverseAskDrop: 0.08,
  quoteShockCooldownMs: 5_000,

  // News blackout: no new LIVE entries around high-impact releases (CPI, Fed, jobs) from the public weekly
  // economic calendar. Paper keeps trading and tags those entries so the rule can be measured.
  newsBlackoutEnabled: bool("NEWS_BLACKOUT_ENABLED", true),
  newsCalendarUrl: process.env.NEWS_CALENDAR_URL ?? "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
  newsCountries: list("NEWS_COUNTRIES", "USD"),
  newsMinImpact: process.env.NEWS_MIN_IMPACT ?? "High",
  // Always blacked out for the listed countries, whatever impact the calendar gives them.
  newsKeywords: list("NEWS_KEYWORDS", "CPI,FOMC,Federal Funds Rate,Non-Farm,Fed Chair,PCE Price,Unemployment Rate"),
  newsBlackoutBeforeMin: num("NEWS_BLACKOUT_BEFORE_MIN", 15),
  newsBlackoutAfterMin: num("NEWS_BLACKOUT_AFTER_MIN", 30),
  newsRefreshMinutes: Math.max(30, num("NEWS_REFRESH_MINUTES", 120)),
  // Extra blackouts in EAT, e.g. "2026-10-28 20:45-22:15 FOMC; 2026-11-04 15:15-16:30 jobs".
  newsExtraBlackoutsEat: process.env.NEWS_EXTRA_BLACKOUTS_EAT ?? "",
  newsBlockIfUnavailable: bool("NEWS_BLOCK_IF_UNAVAILABLE", false),

  // MARKET WATCH: warns the owner (dashboard banner + popup, Telegram) when markets, events or news look dangerous.
  // It never trades, blocks or changes anything by itself; the owner decides (buttons: side only / disarm).
  marketWatchEnabled: bool("MARKET_WATCH_ENABLED", true),
  // Telegram briefs (EAT): a full report at these times every day.
  marketWatchBriefEat: list("MARKET_WATCH_BRIEF_EAT", "07:30,20:00"),
  // No Telegram warnings in these hours (EAT); the morning brief covers them. The dashboard always updates.
  marketWatchQuietEat: process.env.MARKET_WATCH_QUIET_EAT ?? "23:00-07:00",
  // Lower the warning level only after it has stayed calmer this long (stops flickering).
  marketWatchCooldownMin: Math.max(5, num("MARKET_WATCH_COOLDOWN_MIN", 30)),
  // Thresholds, calibrated on Oct 7 - Nov 4 2026 (AMBER ~20% of daytime, RED ~5%):
  // jumpiness = average 5-minute ETH swing over the last hour / normal daytime swing over the last 7 days.
  marketWatchJumpyAmber: num("MARKET_WATCH_JUMPY_AMBER", 1.6),
  marketWatchJumpyRed: num("MARKET_WATCH_JUMPY_RED", 2.5),
  marketWatchMove1hAmberPct: num("MARKET_WATCH_MOVE1H_AMBER_PCT", 1.2),
  marketWatchMove1hRedPct: num("MARKET_WATCH_MOVE1H_RED_PCT", 2.5),
  marketWatchBtcMove1hAmberPct: num("MARKET_WATCH_BTC_MOVE1H_AMBER_PCT", 1.5),
  marketWatchBtcMove1hRedPct: num("MARKET_WATCH_BTC_MOVE1H_RED_PCT", 2.5),
  // News headlines (RSS) read every 10 minutes.
  marketWatchFeeds: list("MARKET_WATCH_FEEDS", [
    "https://www.coindesk.com/arc/outboundfeeds/rss",
    "https://cointelegraph.com/rss",
    "https://www.theblock.co/rss.xml",
    "https://decrypt.co/feed",
    "https://www.cnbc.com/id/100003114/device/rss/rss.html",
    "https://feeds.bbci.co.uk/news/world/rss.xml",
  ].join(",")),
  // AI news reader (OpenAI, uses OPENAI_API_KEY). Separate from LLM_ENABLED, which is the old per-trade nudge.
  marketWatchLlm: bool("MARKET_WATCH_LLM", true),
  marketWatchLlmModel: process.env.MARKET_WATCH_LLM_MODEL || process.env.LLM_MODEL || "gpt-5.6-luna",
  // Let the AI search the web for upcoming events (falls back to headlines only if the model refuses the tool).
  marketWatchWebSearch: bool("MARKET_WATCH_WEB_SEARCH", true),
  marketWatchLlmEveryHours: Math.max(1, num("MARKET_WATCH_LLM_EVERY_HOURS", 3)),
  marketWatchLlmMaxPerDay: Math.max(1, Math.round(num("MARKET_WATCH_LLM_MAX_PER_DAY", 20))),
  marketWatchLlmTimeoutMs: Math.max(10_000, num("MARKET_WATCH_LLM_TIMEOUT_MS", 120_000)),

  // Phone alerts via a Telegram bot: token from @BotFather, chat id from `npm run alerts:setup`.
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN ?? "",
  telegramChatId: process.env.TELEGRAM_CHAT_ID ?? "",
  alertBotName: process.env.ALERT_BOT_NAME ?? "",
  // Phone commands (/status, /pnl, /arm ...) from TELEGRAM_CHAT_ID only. Only one bot per Telegram token may have this on.
  telegramCommands: bool("TELEGRAM_COMMANDS", true),
  alertLiveEntries: bool("ALERT_LIVE_ENTRIES", false),
  alertLiveWins: bool("ALERT_LIVE_WINS", false),
  alertPaperLosses: bool("ALERT_PAPER_LOSSES", false),
  // Alert when a live window has been open this long while LIVE is still DISARMED (0 = off).
  alertDisarmedInWindowMin: num("ALERT_DISARMED_IN_WINDOW_MIN", 5),
  // Daily summary time in EAT ("" = off).
  alertDailySummaryEat: process.env.ALERT_DAILY_SUMMARY_EAT ?? "23:05",

  // PUBLIC RESULTS CHANNEL: posts every settled LIVE trade of this bot's wallet (wins and losses, never entries)
  // and a daily summary to a public Telegram channel. Off while PUBLIC_CHANNEL_CHAT_ID is empty.
  // The TELEGRAM_BOT_TOKEN bot must be an admin of the channel.
  publicChannelChatId: (process.env.PUBLIC_CHANNEL_CHAT_ID ?? "").trim(),
  // Season start (EAT): "2026-11-06" or "2026-11-06 10:30". Empty = the moment the channel is first switched on.
  publicSeasonStart: (process.env.PUBLIC_SEASON_START ?? "").trim(),
  publicSeasonName: process.env.PUBLIC_SEASON_NAME || "Season 1",
  publicBrand: process.env.PUBLIC_BRAND || "SAMMY ETH 5M",
  // "units" (no dollar amounts shown) or "usd". 1 unit = PUBLIC_UNIT_USD dollars (default LIVE_STAKE_USD), so the
  // unit result always has the same sign and shape as the dollar result, even when window stakes differ.
  publicUnits: (process.env.PUBLIC_UNITS || "units").toLowerCase(),
  publicUnitUsd: num("PUBLIC_UNIT_USD", num("LIVE_STAKE_USD", 5)),
  publicDailyAtEat: clockTime("PUBLIC_DAILY_AT_EAT", "23:10"),
  // Optional link printed under the daily summary (full record, sign-up page ...).
  publicLink: (process.env.PUBLIC_LINK ?? "").trim(),
  // Show the wallet's Polymarket profile so anyone can verify the trades on-chain.
  publicShowWallet: bool("PUBLIC_SHOW_WALLET", false),
  publicFooter: process.env.PUBLIC_FOOTER ?? "Trading involves risk. Past results don't guarantee future returns. Not financial advice.",
  // Pinned scoreboard: one channel message, pinned once, edited after every trade (record, result, streak, today).
  publicPinScoreboard: bool("PUBLIC_PIN_SCOREBOARD", true),
  // Result images (1080x1920) for TikTok / WhatsApp status. "owner": each win and each daily summary are sent to
  // your private TELEGRAM_CHAT_ID as files ready to post. "both": also post the daily summary in the channel as an
  // image. "off": no images.
  publicCards: oneOf("PUBLIC_CARDS", ["owner", "both", "off"], "owner"),
  // Name printed at the bottom of the images, e.g. t.me/eth5m_official. Empty = the channel's own @username.
  publicHandle: (process.env.PUBLIC_HANDLE ?? "").trim(),
  // Button under the scoreboard and the daily summary, e.g. a VIP channel invite link with "Request admin approval"
  // turned on, so every tap lands in that channel's join requests (your waitlist). Empty = no button.
  publicWaitlistUrl: urlOrEmpty("PUBLIC_WAITLIST_URL"),
  publicWaitlistText: process.env.PUBLIC_WAITLIST_TEXT || "⭐ Join the VIP waitlist",
  // Website snapshots: the bot writes data/site/results.json (season record, same facts as the channel) and
  // data/site/watch.json (Market Watch light, events, AI brief) for `npm run site`. Small files, only on change.
  publicSiteExport: bool("PUBLIC_SITE_EXPORT", true),

  // WEBSITE (`npm run site`, a separate process from the bot): landing page + SAMMY Terminal. Listens on
  // SITE_HOST:SITE_PORT (127.0.0.1 by default: put Caddy or a Cloudflare tunnel in front to make it public).
  siteHost: (process.env.SITE_HOST ?? "127.0.0.1").trim(),
  sitePort: num("SITE_PORT", 8090),
  // Up/Down markets shown in the terminal (Polymarket has btc, eth, sol, xrp, doge, bnb at 5 and 15 minutes).
  siteCoins: list("SITE_COINS", "btc,eth,sol,xrp,doge,bnb").map((c) => c.toLowerCase()),
  siteWindows: list("SITE_WINDOWS", "5,15").map(Number).filter((m) => m === 5 || m === 15),

  // Journal housekeeping: gzip shadow-*.ndjson older than N days (about 10x smaller, nothing is lost);
  // optionally delete compressed logs older than M days (0 = keep forever).
  logCompressAfterDays: Math.max(1, num("LOG_COMPRESS_AFTER_DAYS", 2)),
  logDeleteAfterDays: Math.max(0, num("LOG_DELETE_AFTER_DAYS", 0)),

  llmEnabled: bool("LLM_ENABLED", false),
  openAiApiKey: process.env.OPENAI_API_KEY ?? "",
  llmModel: process.env.LLM_MODEL ?? "gpt-5.6-luna",
  llmIntervalSeconds: num("LLM_INTERVAL_SECONDS", 12),
  llmMaxAgeSeconds: num("LLM_MAX_AGE_SECONDS", 20),
  llmTimeoutMs: num("LLM_TIMEOUT_MS", 4_500),

  dashboardHost: process.env.DASHBOARD_HOST ?? "127.0.0.1",
  dashboardPort: num("DASHBOARD_PORT", 8787),

  gammaBase: process.env.GAMMA_BASE ?? "https://gamma-api.polymarket.com",
  clobRest: process.env.CLOB_REST ?? "https://clob.polymarket.com",
  clobWs: process.env.CLOB_WS ?? "wss://ws-subscriptions-clob.polymarket.com/ws/market",
  rtdsWs: process.env.RTDS_WS ?? "wss://ws-live-data.polymarket.com",
  geoUrl: process.env.GEO_URL ?? "https://polymarket.com/api/geoblock",
};

if (config.mode !== "paper") throw new Error("MODE remains paper: SAMMY keeps a parallel paper ledger even when REAL_ACCOUNT_MODE=live.");
if (!["off", "readonly", "shadow", "live"].includes(config.realAccountMode)) throw new Error("REAL_ACCOUNT_MODE must be off, readonly, shadow, or live");
if (config.settlementResearchModel && (config.realAccountMode !== "off" || config.asset !== "ETH" || config.windowSeconds !== 300 || !config.holdToSettlement || config.researchMinEffectiveEntryPrice !== 0)) {
  throw new Error("Settlement research requires paper-only ETH 5m, hold to settlement, and no separate price-floor filter");
}
if (config.realAccountMode === "live" && !config.liveTradingEnabled) {
  throw new Error("REAL_ACCOUNT_MODE=live requires LIVE_TRADING_ENABLED=true. Runtime still starts DISARMED and requires operator arming in the dashboard.");
}
if (config.realAccountMode === "live" && !/^0x[a-fA-F0-9]{64}$/.test(config.polymarketPrivateKey)) {
  throw new Error("POLYMARKET_PRIVATE_KEY must be a local 0x-prefixed 32-byte private key when REAL_ACCOUNT_MODE=live. Never paste it into chat or commit .env.");
}
if (config.realAccountMode !== "off" && !/^0x[a-fA-F0-9]{40}$/.test(config.polymarketWalletAddress)) {
  throw new Error("POLYMARKET_WALLET_ADDRESS must be a 0x-prefixed 40-byte address when REAL_ACCOUNT_MODE is enabled");
}
if (config.entryMinPrice <= 0 || config.entryMaxPrice >= 1 || config.entryMinPrice >= config.entryMaxPrice) {
  throw new Error("Invalid Sammy entry price band");
}
if (config.researchMinEffectiveEntryPrice < 0 || config.researchMinEffectiveEntryPrice >= 1) throw new Error("Invalid RESEARCH_MIN_EFFECTIVE_ENTRY_PRICE");
if (config.researchMinEffectiveEntryPrice > 0 && config.realAccountMode !== "off") throw new Error("Research entry floor is paper-only: REAL_ACCOUNT_MODE must be off");

if (!["ETH", "BTC", "SOL", "XRP"].includes(config.asset)) throw new Error("ASSET must be ETH, BTC, SOL or XRP");
if (![300, 900].includes(config.windowSeconds)) throw new Error("WINDOW_SECONDS must be 300 (5m) or 900 (15m)");
if (config.realAccountMode !== "off" && (config.asset !== "ETH" || config.windowSeconds !== 300)) {
  throw new Error("Only ETH 5m may use a real account; run other markets with REAL_ACCOUNT_MODE=off (paper only).");
}
if (config.liveStakeUsd <= 0) throw new Error("LIVE_STAKE_USD must be > 0");
if (config.liveMaxDailyLossUsd <= 0) throw new Error("LIVE_MAX_DAILY_LOSS_USD must be > 0");
if (config.liveStopLossUsd < 0 || config.liveStopLossUsd >= config.liveStakeUsd) throw new Error("LIVE_STOP_LOSS_USD must be >= 0 and below LIVE_STAKE_USD");
if (config.paperStopLossUsd < 0 || config.paperStopLossUsd >= config.stakeUsd) throw new Error("PAPER_STOP_LOSS_USD must be >= 0 and below PAPER_STAKE_USD");
if (config.liveStopMaxSlippageCents < 0 || config.liveStopMaxSlippageCents > 50) throw new Error("LIVE_STOP_MAX_SLIPPAGE_CENTS must be between 0 and 50");
if (!["Low", "Medium", "High"].includes(config.newsMinImpact)) throw new Error("NEWS_MIN_IMPACT must be Low, Medium or High");
for (const t of config.marketWatchBriefEat) if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(t)) throw new Error(`MARKET_WATCH_BRIEF_EAT: invalid time "${t}" (use e.g. 07:30,20:00)`);
if (!(config.marketWatchJumpyAmber > 1 && config.marketWatchJumpyRed > config.marketWatchJumpyAmber)) throw new Error("MARKET_WATCH_JUMPY_RED must be above MARKET_WATCH_JUMPY_AMBER, both above 1");
if (!(config.marketWatchMove1hAmberPct > 0 && config.marketWatchMove1hRedPct > config.marketWatchMove1hAmberPct)) throw new Error("MARKET_WATCH_MOVE1H_RED_PCT must be above MARKET_WATCH_MOVE1H_AMBER_PCT");
if (config.logDeleteAfterDays > 0 && config.logDeleteAfterDays <= config.logCompressAfterDays) throw new Error("LOG_DELETE_AFTER_DAYS must be 0 (keep) or greater than LOG_COMPRESS_AFTER_DAYS");
if (config.liveMaxPriceToleranceCents < 0 || config.liveMaxPriceToleranceCents > 3) throw new Error("LIVE_MAX_PRICE_TOLERANCE_CENTS must be between 0 and 3");
if (config.liveMaxSlippageCents < 0 || config.liveMaxSlippageCents > 20) throw new Error("LIVE_MAX_SLIPPAGE_CENTS must be between 0 and 20");
if (!["units", "usd"].includes(config.publicUnits)) throw new Error('PUBLIC_UNITS must be "units" or "usd"');
if (config.publicSeasonStart && !/^\d{4}-\d{2}-\d{2}( \d{1,2}:\d{2})?$/.test(config.publicSeasonStart)) throw new Error('PUBLIC_SEASON_START must look like 2026-11-06 or "2026-11-06 10:30" (EAT)');
if (config.liveFokRetryDelayMs > config.liveFokRetryMaxTotalMs && config.liveFokRetryCount > 0) throw new Error("LIVE_FOK_RETRY_DELAY_MS cannot exceed LIVE_FOK_RETRY_MAX_TOTAL_MS when retries are enabled");

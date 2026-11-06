import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { config } from "./config.js";
import { dailyCardSvg, renderPng, winCardSvg, type CardRecord, type DailyCardInput, type WinCardInput } from "./resultCards.js";
import type { MarketWatchStatus } from "./marketWatch.js";
import type { LivePilotPosition } from "./types.js";

/**
 * PUBLIC RESULTS CHANNEL. Posts every settled LIVE trade of this bot's wallet to a public Telegram channel,
 * wins and losses alike, plus a daily summary (with a weekly line on Sundays). It never posts entries, so the
 * channel is a track record, not a signal feed.
 *
 * Extras: a pinned scoreboard message that is edited after every trade, an optional waitlist button under the
 * scoreboard and the daily summary, and shareable result images (each win and each day) sent to the owner's
 * private chat, ready for TikTok / WhatsApp status.
 *
 * It only READS the live ledger every 20 s and runs on its own timer, so it can never delay or block an order.
 * A trade is marked as posted only after Telegram accepts the message, so a restart or an outage never loses or
 * repeats a post. Trades that had already settled when the channel (or a new season) was switched on count in
 * the season totals but are not posted one by one, so turning it on never floods the channel.
 */

const EAT_MS = 3 * 3600_000; // Kenya: UTC+3 all year
const STATE_FILE = path.resolve("data", "public-channel-state.json");
const POLL_MS = 20_000;
const MAX_POSTS_PER_TICK = 5;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const CARD_FOOTER = "Real money · every trade posted · not financial advice";

type State = {
  version: 1; seasonKey: string; seasonStartMs: number; postedIds: string[]; lastDailyKey?: string;
  /** The pinned scoreboard message and a hash of what it shows (edited only when that changes). */
  scoreboard?: { messageId: number; key: string; pinned?: boolean };
};

export type SeasonTrade = {
  id: string; market: string; side: string; openedMs: number; closedMs: number;
  spend: number; pnl: number; entryPrice: number; early: boolean;
};

export type Stats = { n: number; wins: number; losses: number; units: number; usd: number; staked: number };

// ---------- pure helpers (also used by `npm run channel`) ----------

export const eatDay = (ms: number) => new Date(ms + EAT_MS).toISOString().slice(0, 10);
const eatClock = (ms: number) => new Date(ms + EAT_MS).toISOString().slice(11, 16);
function dayLabel(dayKey: string, withYear = false): string {
  const d = new Date(`${dayKey}T00:00:00Z`);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${withYear ? ` ${d.getUTCFullYear()}` : ""}`;
}
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** PUBLIC_SEASON_START ("2026-11-06" or "2026-11-06 10:30", EAT) as epoch ms; undefined when empty. */
export function parseSeasonStart(raw: string): number | undefined {
  const m = /^(\d{4}-\d{2}-\d{2})(?: (\d{1,2}):(\d{2}))?$/.exec(raw.trim());
  if (!m) return undefined;
  const t = Date.parse(`${m[1]}T${(m[2] ?? "0").padStart(2, "0")}:${m[3] ?? "00"}:00+03:00`);
  return Number.isFinite(t) ? t : undefined;
}

/** "eth-updown-5m-1793520000" -> "10:40–10:45 EAT". */
function marketWindow(slug: string): string {
  const m = /-(\d+)m-(\d{9,})$/.exec(slug);
  if (!m) return slug;
  const start = Number(m[2]) * 1000;
  return `${eatClock(start)}–${eatClock(start + Number(m[1]) * 60_000)} EAT`;
}

/** Settled LIVE trades opened at or after the season start, oldest settlement first. */
export function seasonTrades(positions: LivePilotPosition[], seasonStartMs: number): SeasonTrade[] {
  const out: SeasonTrade[] = [];
  for (const p of positions) {
    if (p.status !== "CLOSED" || !Number.isFinite(p.realizedPnlUsd)) continue;
    const openedMs = Date.parse(p.openedAt);
    if (!(openedMs >= seasonStartMs)) continue;
    const spend = p.actualSpendUsd ?? p.requestedStakeUsd;
    if (!(spend > 0)) continue;
    out.push({
      id: p.id, market: p.market, side: p.side, openedMs, closedMs: Date.parse(p.closedAt ?? p.openedAt),
      spend, pnl: p.realizedPnlUsd!, entryPrice: p.entryPriceEstimate, early: p.exitReason !== "official_resolution",
    });
  }
  return out.sort((a, b) => a.closedMs - b.closedMs);
}

export function stats(trades: SeasonTrade[]): Stats {
  const wins = trades.filter((t) => t.pnl > 0).length;
  return {
    n: trades.length, wins, losses: trades.length - wins,
    units: trades.reduce((s, t) => s + t.pnl, 0) / config.publicUnitUsd,
    usd: trades.reduce((s, t) => s + t.pnl, 0),
    staked: trades.reduce((s, t) => s + t.spend, 0),
  };
}

const signed = (v: number, digits: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(digits)}`;
const winRate = (st: Stats) => (st.n ? (st.wins / st.n) * 100 : 0);
/** "+1.24u" or "+$37.20" (plain text, no HTML). */
function money(st: Pick<Stats, "units" | "usd">): string {
  return config.publicUnits === "usd" ? `${signed(st.usd, 2).replace(/^([+−])/, "$1$")}` : `${signed(st.units, 2)}u`;
}
function record(st: Stats): string {
  return st.n ? `${st.n} trade${st.n === 1 ? "" : "s"} · ${st.wins}W ${st.losses}L · ${winRate(st).toFixed(1)}% · <b>${money(st)}</b>` : "no trades yet";
}
function restDays(): string {
  return config.liveSkipDaysEat.map((d) => DAYS[d]).join(", ");
}

/** One settled trade, e.g. "✅ WIN · ETH Up · 10:40–10:45 EAT / Bought at 92¢ · +0.08u (+8.4%)". */
export function tradePost(t: SeasonTrade, season: Stats): string {
  const won = t.pnl > 0, ret = t.pnl / t.spend;
  const amount = config.publicUnits === "usd" ? `${signed(t.pnl, 2).replace(/^([+−])/, "$1$")} on $${t.spend.toFixed(2)}` : `${signed(t.pnl / config.publicUnitUsd, 2)}u`;
  return [
    `${won ? "✅ <b>WIN</b>" : "❌ <b>LOSS</b>"} · ${esc(config.asset)} ${esc(t.side)} · ${marketWindow(t.market)}`,
    `Bought at ${(t.entryPrice * 100).toFixed(0)}¢ · <b>${amount}</b> (${signed(ret * 100, 1)}%)${t.early ? " · closed early" : ""}`,
    `<i>${esc(config.publicSeasonName)}: ${season.wins}W ${season.losses}L · ${winRate(season).toFixed(1)}% · ${money(season)}</i>`,
  ].join("\n");
}

/** Season curve: cumulative result at the end of each of the last `days` trading days, as ▁▂▃▄▅▆▇█. */
function sparkline(trades: SeasonTrade[], days = 14): string {
  const byDay = new Map<string, number>();
  for (const t of trades) byDay.set(eatDay(t.openedMs), (byDay.get(eatDay(t.openedMs)) ?? 0) + t.pnl);
  const keys = [...byDay.keys()].sort();
  let cum = 0;
  const curve = keys.map((k) => (cum += byDay.get(k)!)).slice(-days);
  if (curve.length < 2) return "";
  const lo = Math.min(...curve), hi = Math.max(...curve), bars = "▁▂▃▄▅▆▇█";
  return curve.map((v) => bars[hi === lo ? 3 : Math.round(((v - lo) / (hi - lo)) * 7)]).join("");
}

/** Daily summary; on Sundays it adds the Monday–Sunday week. */
export function dailyPost(dayKey: string, all: SeasonTrade[], seasonStartMs: number, wallet?: string): string {
  const today = all.filter((t) => eatDay(t.openedMs) === dayKey);
  const dow = new Date(`${dayKey}T00:00:00Z`).getUTCDay();
  const lines = [`📊 <b>${esc(config.publicBrand)} · ${dayLabel(dayKey)}</b>`, ""];
  if (today.length) lines.push(`Today: ${record(stats(today))}`);
  else lines.push(config.liveSkipDaysEat.includes(dow) ? `No trades today: ${DAYS[dow]} is a rest day.` : "No trades today: no setup passed the rules.");
  if (dow === 0) {
    const weekStart = Date.parse(`${dayKey}T00:00:00+03:00`) - 6 * 86400_000;
    lines.push(`This week: ${record(stats(all.filter((t) => t.openedMs >= weekStart && eatDay(t.openedMs) <= dayKey)))}`);
  }
  const upToToday = all.filter((t) => eatDay(t.openedMs) <= dayKey);
  lines.push(`${esc(config.publicSeasonName)} (since ${dayLabel(eatDay(seasonStartMs))}): ${record(stats(upToToday))}`);
  const curve = sparkline(upToToday);
  if (curve) lines.push(`Curve: ${curve}`);
  if (wallet) lines.push("", `Verify every trade on-chain: https://polymarket.com/profile/${wallet}`);
  if (config.publicLink) lines.push(config.publicLink.startsWith("http") ? `Full record: ${esc(config.publicLink)}` : esc(config.publicLink));
  if (config.publicFooter) lines.push("", `<i>${esc(config.publicFooter)}</i>`);
  return lines.join("\n");
}

/** "3 wins in a row · best 27 wins" (trades in settlement order, at least one). */
function streakText(trades: SeasonTrade[]): string {
  let cur = 0, best = 0, run = 0;
  const lastWon = trades.at(-1)!.pnl > 0;
  for (let i = trades.length - 1; i >= 0 && trades[i].pnl > 0 === lastWon; i--) cur++;
  for (const t of trades) { run = t.pnl > 0 ? run + 1 : 0; best = Math.max(best, run); }
  const kind = lastWon ? "win" : "loss";
  return `${cur} ${cur === 1 ? kind : `${kind === "win" ? "wins" : "losses"} in a row`}${best >= 2 ? ` · best ${best} wins` : ""}`;
}

/** The pinned scoreboard: season record, result, streaks, today and the last trade. No clock time in it, so it
 *  only changes (and is only edited) when a trade settles or the day turns. */
export function scoreboardPost(trades: SeasonTrade[], seasonStartMs: number, now: number): string {
  const st = stats(trades);
  const lines = [
    `📌 <b>${esc(config.publicBrand)} · ${esc(config.publicSeasonName)}</b>`,
    "<i>Real-money trades only. Every win and every loss is posted here.</i>",
    "",
  ];
  if (!st.n) {
    lines.push(now < seasonStartMs
      ? `${esc(config.publicSeasonName)} starts ${dayLabel(eatDay(seasonStartMs))}, ${eatClock(seasonStartMs)} EAT.`
      : "No settled trades yet. Results land here after the next live window.");
  } else {
    lines.push(`Record: <b>${st.wins}W ${st.losses}L</b> · ${winRate(st).toFixed(1)}% win rate`);
    lines.push(`Result: <b>${money(st)}</b>${config.publicUnits === "usd" ? "" : " (1u = one standard stake)"}`);
    lines.push(`Streak: ${streakText(trades)}`);
    const todayKey = eatDay(now), dow = new Date(`${todayKey}T00:00:00Z`).getUTCDay();
    const today = trades.filter((t) => eatDay(t.openedMs) === todayKey);
    if (today.length) { const ts = stats(today); lines.push(`Today: ${ts.wins}W ${ts.losses}L · ${money(ts)}`); }
    else lines.push(config.liveSkipDaysEat.includes(dow) ? "Today: rest day" : "Today: no trades yet");
    const last = trades.at(-1)!;
    const lastDay = eatDay(last.openedMs) === todayKey ? "" : ` · ${dayLabel(eatDay(last.openedMs))}`;
    lines.push(`Last: ${last.pnl > 0 ? "✅ WIN" : "❌ LOSS"} · ${esc(config.asset)} ${esc(last.side)} · ${marketWindow(last.market)}${lastDay}`);
    const curve = sparkline(trades);
    if (curve) lines.push(`Curve: ${curve}`);
  }
  const rest = restDays();
  lines.push("", `<i>Since ${dayLabel(eatDay(seasonStartMs))}${rest ? ` · rest day ${rest}` : ""} · updated after every trade</i>`);
  return lines.join("\n");
}

// ---------- result images ----------

function cardRecord(st: Stats): CardRecord {
  return { trades: st.n, wins: st.wins, losses: st.losses, winRatePct: winRate(st), result: money(st) };
}

/** Image input for one winning trade, with the season record as of that trade. */
export function winCardInput(t: SeasonTrade, season: Stats, handle: string): WinCardInput {
  const ret = t.pnl / t.spend;
  return {
    brand: config.publicBrand, season: config.publicSeasonName, handle, footer: CARD_FOOTER,
    asset: config.asset, side: t.side, window: marketWindow(t.market), day: dayLabel(eatDay(t.openedMs), true),
    entryCents: Math.round(t.entryPrice * 100), returnPct: ret * 100,
    exitCents: t.early ? Math.round(t.entryPrice * (1 + ret) * 100) : undefined,
    record: cardRecord(season),
  };
}

/** Image input for one day; undefined when there were no trades that day (nothing worth sharing). */
export function dailyCardInput(dayKey: string, all: SeasonTrade[], handle: string): DailyCardInput | undefined {
  const today = all.filter((t) => eatDay(t.openedMs) === dayKey);
  if (!today.length) return undefined;
  const upToToday = all.filter((t) => eatDay(t.openedMs) <= dayKey);
  const ts = stats(today);
  const unit = config.publicUnits === "usd" ? 1 : config.publicUnitUsd;
  let cum = 0;
  return {
    brand: config.publicBrand, season: config.publicSeasonName, handle, footer: CARD_FOOTER,
    day: dayLabel(dayKey, true),
    today: { wins: ts.wins, losses: ts.losses, result: money(ts), sign: Math.sign(ts.usd), outcomes: today.map((t) => t.pnl > 0) },
    record: cardRecord(stats(upToToday)),
    curve: [0, ...upToToday.map((t) => (cum += t.pnl / unit))],
  };
}

// ---------- website snapshots (served by `npm run site`) ----------

const SITE_DIR = path.resolve("data", "site");

/** The season as the website shows it: the same public facts as the channel (no wallet unless PUBLIC_SHOW_WALLET). */
export function siteResults(trades: SeasonTrade[], seasonStartMs: number, now: number, links: { channelUrl?: string; wallet?: string }) {
  const st = stats(trades);
  const unit = config.publicUnits === "usd" ? 1 : config.publicUnitUsd;
  const todayKey = eatDay(now);
  const today = stats(trades.filter((t) => eatDay(t.openedMs) === todayKey));
  let cum = 0;
  return {
    brand: config.publicBrand, season: config.publicSeasonName,
    seasonStart: new Date(seasonStartMs).toISOString(), seasonStartLabel: `${dayLabel(eatDay(seasonStartMs), true)}, ${eatClock(seasonStartMs)} EAT`,
    units: config.publicUnits, restDays: restDays(),
    channelUrl: links.channelUrl ?? "", waitlistUrl: config.publicWaitlistUrl, waitlistText: config.publicWaitlistText,
    wallet: links.wallet ?? "",
    stats: {
      trades: st.n, wins: st.wins, losses: st.losses, winRatePct: Number(winRate(st).toFixed(1)),
      result: st.n ? money(st) : "", resultValue: Number((st.usd / unit).toFixed(4)),
      streak: st.n ? streakText(trades) : "",
      today: { trades: today.n, wins: today.wins, losses: today.losses, result: today.n ? money(today) : "" },
    },
    curve: [0, ...trades.map((t) => Number((cum += t.pnl / unit).toFixed(4)))],
    trades: trades.slice(-100).reverse().map((t) => ({
      at: new Date(t.closedMs).toISOString(), day: dayLabel(eatDay(t.openedMs)), window: marketWindow(t.market),
      asset: config.asset, side: t.side, entryCents: Math.round(t.entryPrice * 100),
      returnPct: Number(((t.pnl / t.spend) * 100).toFixed(1)), won: t.pnl > 0, early: t.early,
      result: money({ units: t.pnl / config.publicUnitUsd, usd: t.pnl }),
    })),
  };
}

/** Market Watch for the website: level, market/event/news reasons (not the bot's own form or live losses),
 *  upcoming events and the AI brief. */
export function siteWatch(s: MarketWatchStatus | undefined) {
  if (!s?.enabled) return { enabled: false };
  return {
    enabled: true, level: s.level, since: s.since,
    reasons: s.reasons.filter((r) => r.kind === "market" || r.kind === "event" || r.kind === "news").map((r) => ({ level: r.level, kind: r.kind, text: r.text })),
    events: s.events.slice(0, 8).map((e) => ({ when: e.when, title: e.title, impact: e.impact, at: new Date(e.atMs).toISOString(), active: Boolean(e.active) })),
    brief: s.brief ? { at: s.brief.at, risk: s.brief.risk, title: s.brief.title, summary: s.brief.summary, watch: s.brief.watch } : undefined,
  };
}

const siteHashes = new Map<string, string>();
/** Writes data/site/<name> atomically, only when its content (ignoring updatedAt) changed. */
export function writeSiteFile(name: string, data: object): void {
  const body = JSON.stringify(data);
  const hash = createHash("sha1").update(body).digest("hex");
  if (siteHashes.get(name) === hash) return;
  fs.mkdirSync(SITE_DIR, { recursive: true });
  const file = path.join(SITE_DIR, name);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ updatedAt: new Date().toISOString(), ...data }));
  fs.renameSync(`${file}.tmp`, file);
  siteHashes.set(name, hash);
}

// ---------- Telegram ----------

type TgResult = { ok: boolean; status: number; description: string; result?: any };
const scrub = (s: string) => (config.telegramBotToken ? s.split(config.telegramBotToken).join("***") : s);

async function tg(method: string, body: Record<string, unknown> | FormData): Promise<TgResult> {
  try {
    const form = body instanceof FormData;
    const r = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/${method}`, {
      method: "POST",
      ...(form ? { body } : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(form ? 30_000 : 10_000),
    });
    const j = await r.json().catch(() => ({})) as { ok?: boolean; description?: string; result?: unknown };
    return { ok: r.ok && j.ok !== false, status: r.status, description: j.description ?? "", result: j.result };
  } catch (err) {
    return { ok: false, status: 0, description: scrub(err instanceof Error ? err.message : String(err)) };
  }
}

const lastWarn = new Map<string, number>();
function warn(key: string, msg: string): void {
  if (Date.now() - (lastWarn.get(key) ?? 0) < 10 * 60_000) return;
  lastWarn.set(key, Date.now());
  console.warn(`[public] ${msg}`);
}

/** The waitlist button (PUBLIC_WAITLIST_URL), or undefined. */
function waitlistMarkup(): { inline_keyboard: { text: string; url: string }[][] } | undefined {
  return config.publicWaitlistUrl ? { inline_keyboard: [[{ text: config.publicWaitlistText, url: config.publicWaitlistUrl }]] } : undefined;
}

/** Sends with the button; if Telegram refuses the button itself, sends again without it so the post still goes out. */
async function tgWithMarkup(method: string, body: Record<string, unknown>, markup?: object): Promise<TgResult> {
  const r = await tg(method, markup ? { ...body, reply_markup: markup } : body);
  if (r.ok || !markup || r.status !== 400 || !/button|markup|url/i.test(r.description)) return r;
  warn("button", `Telegram refused the waitlist button (${r.description}); posting without it. Check PUBLIC_WAITLIST_URL.`);
  return tg(method, body);
}

async function postToChannel(html: string, markup?: object): Promise<boolean> {
  const r = await tgWithMarkup("sendMessage", { chat_id: config.publicChannelChatId, text: html.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true }, markup);
  if (!r.ok) warn("post", `Telegram refused the channel post (HTTP ${r.status}: ${r.description || "?"}). Is the bot an admin of ${config.publicChannelChatId}? Retrying quietly.`);
  return r.ok;
}

/** Sends a one-off message to the channel (setup check). */
export function sendChannelMessage(html: string): Promise<boolean> { return postToChannel(html); }

/** A PNG as a file (full quality, nothing recompressed) or as a photo, with an optional caption and button. */
async function sendImage(method: "sendDocument" | "sendPhoto", chatId: string, png: Buffer, fileName: string, caption?: string, markup?: object): Promise<TgResult> {
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append(method === "sendDocument" ? "document" : "photo", new Blob([new Uint8Array(png)], { type: "image/png" }), fileName);
  if (caption) { form.append("caption", caption); form.append("parse_mode", "HTML"); }
  if (markup) form.append("reply_markup", JSON.stringify(markup));
  return tg(method, form);
}

// ---------- runner ----------

export class PublicChannel {
  private state?: State;
  private busy = false;
  private timer?: ReturnType<typeof setInterval>;
  private lastPostAt?: string;
  private handle = config.publicHandle;
  /** Images go out one after another, off the posting loop, so a slow upload never holds up a result post. */
  private cardChain: Promise<void> = Promise.resolve();
  private cardsSent = 0;
  private lastPinTry = 0;

  constructor(private positions: () => LivePilotPosition[], private wallet?: string, private watch?: () => MarketWatchStatus | undefined) {}

  get enabled(): boolean { return Boolean(config.publicChannelChatId && config.telegramBotToken); }
  private get ownerCards(): boolean { return config.publicCards !== "off" && Boolean(config.telegramChatId); }

  start(): void {
    if (!this.enabled) return;
    try {
      this.state = this.loadOrInit();
    } catch (err) {
      console.warn(`[public] channel not started: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    console.log(`[public] results channel ON → ${config.publicChannelChatId} · ${config.publicSeasonName} since ${eatDay(this.state.seasonStartMs)} ${eatClock(this.state.seasonStartMs)} EAT · ${config.publicUnits === "usd" ? "dollar" : "unit"} results · scoreboard ${config.publicPinScoreboard ? "on" : "off"} · images ${config.publicCards} · waitlist button ${config.publicWaitlistUrl ? "on" : "off"}`);
    if (!this.handle) void this.resolveHandle();
    this.timer = setInterval(() => void this.tick(), POLL_MS);
    void this.tick();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); }

  /** /channel command: season so far and what the channel is doing. */
  status(): string {
    if (!this.enabled) return "Public results channel is off (set PUBLIC_CHANNEL_CHAT_ID).";
    if (!this.state) return "Public results channel failed to start; see the bot log.";
    const all = seasonTrades(this.positions(), this.state.seasonStartMs);
    const st = stats(all);
    const pending = all.filter((t) => !this.state!.postedIds.includes(t.id)).length;
    return [
      `📣 Channel ${this.handle || config.publicChannelChatId} · ${config.publicSeasonName} since ${eatDay(this.state.seasonStartMs)}`,
      `Season: ${st.n} trades · ${st.wins}W ${st.losses}L · ${winRate(st).toFixed(1)}% · ${signed(st.units, 2)}u · ${signed(st.usd, 2)} USD`,
      `Posts waiting: ${pending} · last post ${this.lastPostAt ? `${eatClock(Date.parse(this.lastPostAt))} EAT` : "none since restart"} · daily summary ${config.publicDailyAtEat || "off"}`,
      `Scoreboard: ${!config.publicPinScoreboard ? "off" : this.state.scoreboard ? `message ${this.state.scoreboard.messageId}, ${this.state.scoreboard.pinned === false ? "NOT pinned yet (retrying)" : "pinned"}` : "not posted yet"} · images: ${config.publicCards}${this.ownerCards ? ` (${this.cardsSent} sent since restart)` : ""} · waitlist button: ${config.publicWaitlistUrl ? "on" : "off"}`,
    ].join("\n");
  }

  /** The channel's public @username, printed on the images when PUBLIC_HANDLE is empty. */
  private async resolveHandle(): Promise<void> {
    const r = await tg("getChat", { chat_id: config.publicChannelChatId });
    const username = r.ok ? (r.result?.username as string | undefined) : undefined;
    if (username) this.handle = `t.me/${username}`;
  }

  private loadOrInit(): State {
    const seasonKey = config.publicSeasonStart || "auto";
    let saved: State | undefined;
    if (fs.existsSync(STATE_FILE)) saved = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as State;
    if (saved?.version === 1 && saved.seasonKey === seasonKey) return saved;
    // New channel or new season: count trades that already settled, but do not post them one by one.
    const now = Date.now();
    const seasonStartMs = parseSeasonStart(config.publicSeasonStart) ?? now;
    const state: State = {
      version: 1, seasonKey, seasonStartMs,
      postedIds: seasonTrades(this.positions(), seasonStartMs).map((t) => t.id),
      lastDailyKey: config.publicDailyAtEat && eatClock(now) >= config.publicDailyAtEat.padStart(5, "0") ? eatDay(now) : undefined,
      scoreboard: saved?.scoreboard, // keep editing the same pinned message across seasons
    };
    this.save(state);
    if (state.postedIds.length) console.log(`[public] ${state.postedIds.length} trade(s) already settled this season: counted in totals, not posted individually`);
    return state;
  }

  private save(state: State): void {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state, null, 2));
    fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
  }

  private async tick(): Promise<void> {
    if (this.busy || !this.state) return;
    this.busy = true;
    try {
      const state = this.state;
      const positions = this.positions();
      const all = seasonTrades(positions, state.seasonStartMs);
      const posted = new Set(state.postedIds);
      let sent = 0;
      for (let i = 0; i < all.length && sent < MAX_POSTS_PER_TICK; i++) {
        const t = all[i];
        if (posted.has(t.id)) continue;
        // Season totals as of this trade (settlement order), so each post shows the record it produced.
        const season = stats(all.slice(0, i + 1));
        if (!(await postToChannel(tradePost(t, season)))) return;
        state.postedIds.push(t.id);
        posted.add(t.id);
        this.save(state);
        this.lastPostAt = new Date().toISOString();
        sent++;
        if (t.pnl > 0 && this.ownerCards) {
          const input = winCardInput(t, season, this.handle);
          const stamp = `${eatDay(t.openedMs)}-${marketWindow(t.market).slice(0, 5).replace(":", "")}`;
          this.queueOwnerCard(() => winCardSvg(input), `sammy-win-${stamp}.png`, `📸 Ready to post · ✅ WIN · ${esc(config.asset)} ${esc(t.side)} · ${marketWindow(t.market)}`);
        }
        await new Promise((r) => setTimeout(r, 1_100));
      }
      const now = Date.now(), today = eatDay(now), dailyAt = config.publicDailyAtEat.padStart(5, "0");
      // Hold the summary (at most an hour) while one of today's live trades is still waiting to settle.
      const unsettledToday = positions.some((p) => p.status !== "CLOSED" && eatDay(Date.parse(p.openedAt)) === today);
      const minutesLate = (Date.parse(`${today}T${eatClock(now)}:00Z`) - Date.parse(`${today}T${dailyAt}:00Z`)) / 60_000;
      if (config.publicDailyAtEat && state.lastDailyKey !== today && minutesLate >= 0 && sent === 0 && (!unsettledToday || minutesLate >= 60)) {
        if (await this.postDaily(today, all)) {
          state.lastDailyKey = today;
          this.save(state);
          this.lastPostAt = new Date().toISOString();
        }
      }
      const shown = all.filter((t) => posted.has(t.id));
      if (config.publicPinScoreboard) await this.updateScoreboard(shown, now);
      if (config.publicSiteExport) {
        const handle = this.handle;
        writeSiteFile("results.json", siteResults(shown, state.seasonStartMs, now, {
          channelUrl: handle ? `https://${handle.replace(/^https?:\/\//, "")}` : undefined,
          wallet: config.publicShowWallet ? this.wallet : undefined,
        }));
        writeSiteFile("watch.json", siteWatch(this.watch?.()));
      }
    } catch (err) {
      console.warn(`[public] tick failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.busy = false;
    }
  }

  /** The daily summary: text with the waitlist button, or (PUBLIC_CARDS=both, a day with trades) the image with
   *  the summary as its caption. The owner also gets the image as a file. */
  private async postDaily(dayKey: string, all: SeasonTrade[]): Promise<boolean> {
    const html = dailyPost(dayKey, all, this.state!.seasonStartMs, config.publicShowWallet ? this.wallet : undefined);
    const card = dailyCardInput(dayKey, all, this.handle);
    const markup = waitlistMarkup();
    let ok = false;
    if (card && config.publicCards === "both") {
      const png = await renderPng(dailyCardSvg(card));
      if (png) {
        const fits = html.length <= 1000; // Telegram captions stop at 1024 characters
        let r = await sendImage("sendPhoto", config.publicChannelChatId, png, `sammy-daily-${dayKey}.png`, fits ? html : undefined, fits ? markup : undefined);
        if (!r.ok && fits && markup) r = await sendImage("sendPhoto", config.publicChannelChatId, png, `sammy-daily-${dayKey}.png`, html);
        if (r.ok) ok = fits || (await postToChannel(html, markup));
        else warn("photo", `Telegram refused the daily image (${r.description || r.status}); posting the summary as text.`);
      }
    }
    if (!ok) ok = await postToChannel(html, markup);
    if (ok && card && this.ownerCards) this.queueOwnerCard(() => dailyCardSvg(card), `sammy-daily-${dayKey}.png`, `📸 Ready to post · daily results ${dayLabel(dayKey)}`);
    return ok;
  }

  /** Creates and pins the scoreboard once, then edits it whenever what it shows changes. */
  private async updateScoreboard(trades: SeasonTrade[], now: number): Promise<void> {
    const state = this.state!;
    const html = scoreboardPost(trades, state.seasonStartMs, now);
    const markup = waitlistMarkup();
    const key = createHash("sha1").update(html).update(JSON.stringify(markup ?? null)).digest("hex").slice(0, 16);
    const sb = state.scoreboard;
    // A pin that failed (network blip, missing right) is retried every 5 minutes until it sticks.
    if (sb?.pinned === false && now - this.lastPinTry >= 5 * 60_000) {
      this.lastPinTry = now;
      if (await this.pin(sb.messageId)) { sb.pinned = true; this.save(state); }
    }
    if (sb?.key === key) return;
    const body = { chat_id: config.publicChannelChatId, text: html, parse_mode: "HTML", disable_web_page_preview: true };
    if (sb) {
      const r = await tgWithMarkup("editMessageText", { ...body, message_id: sb.messageId }, markup ?? { inline_keyboard: [] });
      if (r.ok || /not modified/i.test(r.description)) { sb.key = key; this.save(state); return; }
      if (/not found|message_id_invalid|can't be edited/i.test(r.description)) {
        // Deleted by hand (or too old to edit): post a fresh one next tick.
        state.scoreboard = undefined;
        this.save(state);
        return;
      }
      warn("scoreboard", `could not update the pinned scoreboard (${r.description || r.status}); retrying quietly`);
      return;
    }
    const r = await tgWithMarkup("sendMessage", { ...body, disable_notification: true }, markup);
    const messageId = r.ok ? Number(r.result?.message_id) : NaN;
    if (!Number.isFinite(messageId)) { warn("scoreboard", `could not post the scoreboard (${r.description || r.status}); retrying quietly`); return; }
    state.scoreboard = { messageId, key, pinned: false };
    this.save(state);
    this.lastPinTry = now;
    if (await this.pin(messageId)) { state.scoreboard.pinned = true; this.save(state); }
  }

  private async pin(messageId: number): Promise<boolean> {
    const r = await tg("pinChatMessage", { chat_id: config.publicChannelChatId, message_id: messageId, disable_notification: true });
    if (r.ok) return true;
    warn("pin", r.status === 0
      ? `could not pin the scoreboard yet (network: ${r.description}); retrying every 5 minutes`
      : `could not pin the scoreboard (${r.description}); give the bot the "Edit messages" admin right, or pin it by hand. Retrying every 5 minutes`);
    return false;
  }

  private queueOwnerCard(svg: () => string, fileName: string, caption: string): void {
    this.cardChain = this.cardChain.then(async () => {
      const png = await renderPng(svg());
      if (!png) return;
      const r = await sendImage("sendDocument", config.telegramChatId, png, fileName, caption);
      if (r.ok) this.cardsSent++;
      else warn("card", `could not send a result image to TELEGRAM_CHAT_ID (${r.description || r.status})`);
    }).catch((err) => warn("card", `result image failed: ${err instanceof Error ? err.message : String(err)}`));
  }
}

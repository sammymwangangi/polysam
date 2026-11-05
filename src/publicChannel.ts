import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import type { LivePilotPosition } from "./types.js";

/**
 * PUBLIC RESULTS CHANNEL. Posts every settled LIVE trade of this bot's wallet to a public Telegram channel,
 * wins and losses alike, plus a daily summary (with a weekly line on Sundays). It never posts entries, so the
 * channel is a track record, not a signal feed.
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

type State = { version: 1; seasonKey: string; seasonStartMs: number; postedIds: string[]; lastDailyKey?: string };

export type SeasonTrade = {
  id: string; market: string; side: string; openedMs: number; closedMs: number;
  spend: number; pnl: number; entryPrice: number; early: boolean;
};

export type Stats = { n: number; wins: number; losses: number; units: number; usd: number; staked: number };

// ---------- pure helpers (also used by `npm run channel`) ----------

export const eatDay = (ms: number) => new Date(ms + EAT_MS).toISOString().slice(0, 10);
const eatClock = (ms: number) => new Date(ms + EAT_MS).toISOString().slice(11, 16);
function dayLabel(dayKey: string): string {
  const d = new Date(`${dayKey}T00:00:00Z`);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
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
function money(st: Pick<Stats, "units" | "usd">): string {
  return config.publicUnits === "usd" ? `${signed(st.usd, 2).replace(/^([+−])/, "$1$")}` : `${signed(st.units, 2)}u`;
}
function record(st: Stats): string {
  return st.n ? `${st.n} trade${st.n === 1 ? "" : "s"} · ${st.wins}W ${st.losses}L · ${((st.wins / st.n) * 100).toFixed(1)}% · <b>${money(st)}</b>` : "no trades yet";
}

/** One settled trade, e.g. "✅ WIN · ETH Up · 10:40–10:45 EAT / Bought at 92¢ · +0.08u (+8.4%)". */
export function tradePost(t: SeasonTrade, season: Stats): string {
  const won = t.pnl > 0, ret = t.pnl / t.spend;
  const amount = config.publicUnits === "usd" ? `${signed(t.pnl, 2).replace(/^([+−])/, "$1$")} on $${t.spend.toFixed(2)}` : `${signed(t.pnl / config.publicUnitUsd, 2)}u`;
  return [
    `${won ? "✅ <b>WIN</b>" : "❌ <b>LOSS</b>"} · ${esc(config.asset)} ${esc(t.side)} · ${marketWindow(t.market)}`,
    `Bought at ${(t.entryPrice * 100).toFixed(0)}¢ · <b>${amount}</b> (${signed(ret * 100, 1)}%)${t.early ? " · closed early" : ""}`,
    `<i>${esc(config.publicSeasonName)}: ${season.wins}W ${season.losses}L · ${season.n ? ((season.wins / season.n) * 100).toFixed(1) : "0"}% · ${money(season)}</i>`,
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

// ---------- Telegram ----------

let lastWarnAt = 0;
async function postToChannel(html: string): Promise<boolean> {
  try {
    const r = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: config.publicChannelChatId, text: html.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    });
    if (r.ok) return true;
    const body = await r.json().catch(() => ({})) as { description?: string };
    if (Date.now() - lastWarnAt > 10 * 60_000) {
      lastWarnAt = Date.now();
      console.warn(`[public] Telegram refused the channel post (HTTP ${r.status}: ${body.description ?? "?"}). Is the bot an admin of ${config.publicChannelChatId}? Retrying quietly.`);
    }
  } catch (err) {
    if (Date.now() - lastWarnAt > 10 * 60_000) {
      lastWarnAt = Date.now();
      const msg = (err instanceof Error ? err.message : String(err)).split(config.telegramBotToken).join("***");
      console.warn(`[public] channel post failed: ${msg}. Retrying quietly.`);
    }
  }
  return false;
}

/** Sends a one-off message to the channel (setup check). */
export function sendChannelMessage(html: string): Promise<boolean> { return postToChannel(html); }

// ---------- runner ----------

export class PublicChannel {
  private state?: State;
  private busy = false;
  private timer?: ReturnType<typeof setInterval>;
  private lastPostAt?: string;

  constructor(private positions: () => LivePilotPosition[], private wallet?: string) {}

  get enabled(): boolean { return Boolean(config.publicChannelChatId && config.telegramBotToken); }

  start(): void {
    if (!this.enabled) return;
    try {
      this.state = this.loadOrInit();
    } catch (err) {
      console.warn(`[public] channel not started: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    console.log(`[public] results channel ON → ${config.publicChannelChatId} · ${config.publicSeasonName} since ${eatDay(this.state.seasonStartMs)} ${eatClock(this.state.seasonStartMs)} EAT · ${config.publicUnits === "usd" ? "dollar" : "unit"} results`);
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
      `📣 Channel ${config.publicChannelChatId} · ${config.publicSeasonName} since ${eatDay(this.state.seasonStartMs)}`,
      `Season: ${st.n} trades · ${st.wins}W ${st.losses}L · ${st.n ? ((st.wins / st.n) * 100).toFixed(1) : "0"}% · ${signed(st.units, 2)}u · ${signed(st.usd, 2)} USD`,
      `Posts waiting: ${pending} · last post ${this.lastPostAt ? `${eatClock(Date.parse(this.lastPostAt))} EAT` : "none since restart"} · daily summary ${config.publicDailyAtEat || "off"}`,
    ].join("\n");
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
        if (!(await postToChannel(tradePost(t, stats(all.slice(0, i + 1)))))) return;
        state.postedIds.push(t.id);
        this.save(state);
        this.lastPostAt = new Date().toISOString();
        sent++;
        await new Promise((r) => setTimeout(r, 1_100));
      }
      const now = Date.now(), today = eatDay(now), dailyAt = config.publicDailyAtEat.padStart(5, "0");
      // Hold the summary (at most an hour) while one of today's live trades is still waiting to settle.
      const unsettledToday = positions.some((p) => p.status !== "CLOSED" && eatDay(Date.parse(p.openedAt)) === today);
      const minutesLate = (Date.parse(`${today}T${eatClock(now)}:00Z`) - Date.parse(`${today}T${dailyAt}:00Z`)) / 60_000;
      if (config.publicDailyAtEat && state.lastDailyKey !== today && minutesLate >= 0 && sent === 0 && (!unsettledToday || minutesLate >= 60)) {
        if (await postToChannel(dailyPost(today, all, state.seasonStartMs, config.publicShowWallet ? this.wallet : undefined))) {
          state.lastDailyKey = today;
          this.save(state);
          this.lastPostAt = new Date().toISOString();
        }
      }
    } catch (err) {
      console.warn(`[public] tick failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.busy = false;
    }
  }
}

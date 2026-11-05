import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { alerts, type AlertButton } from "./alerts.js";
import { DAY_NAMES, liveWindowStatus, parseLiveWindows } from "./liveWindows.js";
import type { NewsCalendar, NewsEvent } from "./newsCalendar.js";
import type { LivePilotPosition, LiveSides, PaperPosition, SideName } from "./types.js";

/**
 * MARKET WATCH: tells the owner when the outside world looks dangerous for 5-minute ETH trading.
 * Four sources: ETH/BTC price action (Binance), the economic calendar, news headlines (RSS, read by an AI a few
 * times a day) and the bot's own recent results per side. It sets a GREEN / AMBER / RED level, shows it on the
 * dashboard and sends Telegram warnings with buttons. It NEVER trades, blocks or changes a setting by itself.
 */
export type WatchLevel = "GREEN" | "AMBER" | "RED";
export interface WatchReason { level: "AMBER" | "RED"; kind: "market" | "event" | "news" | "form" | "live"; text: string }
export interface WatchEventRow { when: string; title: string; impact: string; atMs: number; inWindow?: string; active?: boolean }
export interface WatchHeadline { title: string; source: string; url?: string; atMs: number; flagged?: boolean }
export interface WatchBrief { at: string; risk: "low" | "medium" | "high"; title: string; summary: string; watch: string[]; model: string; webSearch: boolean; trigger: string }
export interface SideCount { lost: number; n: number }
export interface WatchMood {
  ethPrice?: number; swingPct?: number; normalSwingPct?: number; jumpiness?: number;
  move1hPct?: number; move4hPct?: number; btcMove1hPct?: number;
  /** Markets in the last 6 hours where one side led 2 minutes before the end, and how often that leader lost. */
  snapUp?: SideCount; snapDown?: SideCount;
  updatedAt?: string; error?: string;
}
export interface WatchForm { Up: SideCount; Down: SideCount; liveTradesToday: number; liveLossesToday: number; liveLossSides: SideName[] }
export interface MarketWatchStatus {
  enabled: boolean;
  level: WatchLevel;
  /** What the checks say right now; the shown level only drops after MARKET_WATCH_COOLDOWN_MIN of calm. */
  rawLevel: WatchLevel;
  since: string;
  /** Changes when the level or the kind of reasons change; the dashboard re-shows its popup on a new key. */
  key: string;
  reasons: WatchReason[];
  calmingUntil?: string;
  suggestion?: string;
  suggestSide?: SideName;
  /** Sides whose recent results are poor; the Telegram buttons never offer to trade only those. */
  badSides?: SideName[];
  mood: WatchMood;
  form?: WatchForm;
  events: WatchEventRow[];
  headlines: WatchHeadline[];
  brief?: WatchBrief;
  llm: { enabled: boolean; model: string; webSearch: boolean; callsToday: number; maxPerDay: number; inFlight: boolean; lastError?: string; lastRunAt?: string };
  /** AMBER / RED thresholds, so the dashboard colours numbers the same way. */
  limits: { jumpy: [number, number]; move1h: [number, number]; btc1h: [number, number] };
  updatedAt: string;
}
export interface WatchDeps {
  news: NewsCalendar;
  nowMs: () => number;
  paper: () => PaperPosition[];
  live: () => LivePilotPosition[];
  liveState: () => { armed: boolean; sides: LiveSides; line: string };
  publish: (status: MarketWatchStatus) => void;
  journal: (kind: string, payload: Record<string, unknown>) => void;
  log: (reason: string) => void;
}

type K = [number, number, number, number, number]; // open time, open, high, low, close
const EAT = 3 * 3600e3, MIN = 60e3, HOUR = 3600e3;
const FILE = path.join("data", "market-watch.json");
const UA = "sammy-trader/0.9.1 (market watch)";
const BINANCE = ["https://api.binance.com", "https://data-api.binance.vision"];
const RANK: Record<WatchLevel, number> = { GREEN: 0, AMBER: 1, RED: 2 };
const ICON: Record<WatchLevel, string> = { GREEN: "🟢", AMBER: "🟠", RED: "🔴" };
// Headlines that may move crypto fast; a new one asks the AI for a fresh brief (at most every 45 minutes).
const BREAKING = /\b(hack(ed|s)?|exploit(ed)?|drain(ed)?|halt(s|ed)?|outage|bankrupt\w*|insolven\w*|SEC|ETFs?|Fed|FOMC|Powell|rate (cut|hike)s?|elections?|midterms?|war|missiles?|airstrikes?|invasion|tariffs?|sanctions?|liquidat\w*|crash(es|ed)?|plunge[sd]?|surge[sd]?|soar(s|ed)?|emergency|default|shutdown)\b/i;
// Calendar events that move markets for a whole day rather than one minute (results arrive over many hours).
const DAY_EVENT = /election|referendum|shutdown|debt ceiling|inauguration/i;
const CRYPTO_SOURCES = new Set(["CoinDesk", "Cointelegraph", "The Block", "Decrypt"]);
/** AI text without web citations: "([coindesk.com](https://…))" and bare links are dropped, "[text](url)" keeps text. */
const plain = (s: string) => s.replace(/\s*\(\[[^\]]*\]\([^)]*\)?\)?/g, "").replace(/\[([^\]]+)\]\([^)]*\)?/g, "$1")
  .replace(/\(?https?:\/\/\S+/g, "").replace(/\s+([.,;])/g, "$1").replace(/\s+/g, " ").trim();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const eatIso = (ms: number) => new Date(ms + EAT).toISOString();
const hm = (ms: number) => eatIso(ms).slice(11, 16);
const dayName = (ms: number) => DAY_NAMES[new Date(ms + EAT).getUTCDay()];
const when = (ms: number, nowMs: number) => (eatIso(ms).slice(0, 10) === eatIso(nowMs).slice(0, 10) ? hm(ms) : `${dayName(ms)} ${hm(ms)}`);
const eatMinute = (ms: number) => { const d = new Date(ms + EAT); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const daytime = (ms: number) => { const h = new Date(ms + EAT).getUTCHours(); return h >= 7 && h < 23; };
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const signed = (v: number, d = 2) => `${v >= 0 ? "+" : ""}${v.toFixed(d)}%`;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 200);
const toMinutes = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };

async function binance(symbol: string, interval: "1m" | "5m", startTime: number): Promise<K[]> {
  let last: unknown;
  // The engine clock can return fractional ms (it is offset-corrected); Binance answers HTTP 400 to "123.5".
  const start = Math.floor(startTime);
  for (const host of BINANCE) {
    try {
      const r = await fetch(`${host}/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=1000&startTime=${start}`,
        { signal: AbortSignal.timeout(10_000), headers: { "user-agent": UA } });
      if (!r.ok) throw new Error(`Binance HTTP ${r.status}`);
      const rows = await r.json() as unknown[][];
      return rows.map((x) => [Number(x[0]), Number(x[1]), Number(x[2]), Number(x[3]), Number(x[4])] as K);
    } catch (err) { last = err; }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** Candles for one symbol, topped up every minute from the last stored candle. */
class Series {
  private rows = new Map<number, K>();
  private lastKey = 0;
  constructor(private symbol: string, private interval: "1m" | "5m", private keepMs: number) {}
  private get step() { return this.interval === "1m" ? MIN : 5 * MIN; }
  async refresh(nowMs: number): Promise<void> {
    let start = this.lastKey || nowMs - this.keepMs;
    for (let page = 0; page < 6; page++) {
      const rows = await binance(this.symbol, this.interval, start);
      for (const k of rows) { this.rows.set(k[0], k); this.lastKey = Math.max(this.lastKey, k[0]); }
      if (rows.length < 1000) break;
      start = rows[rows.length - 1][0] + this.step;
    }
    for (const t of this.rows.keys()) if (t < nowMs - this.keepMs) this.rows.delete(t);
  }
  closed(nowMs: number): K[] {
    return [...this.rows.values()].filter((k) => k[0] + this.step <= nowMs).sort((a, b) => a[0] - b[0]);
  }
  get(t: number): K | undefined { return this.rows.get(t); }
}

// ---- RSS headlines -------------------------------------------------------------------------------------------
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1)); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
const clean = (s: string) => decode(s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const tag = (s: string, name: string) => { const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i").exec(s); return m ? clean(m[1]) : ""; };
function sourceName(url: string): string {
  const host = new URL(url).hostname.replace(/^www\.|^feeds\./, "");
  const known: Record<string, string> = { "coindesk.com": "CoinDesk", "cointelegraph.com": "Cointelegraph", "theblock.co": "The Block", "decrypt.co": "Decrypt", "cnbc.com": "CNBC", "bbci.co.uk": "BBC" };
  return known[host] ?? host;
}
async function fetchFeed(url: string): Promise<WatchHeadline[]> {
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { "user-agent": UA, accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*" } });
  if (!r.ok) throw new Error(`${sourceName(url)} HTTP ${r.status}`);
  const xml = await r.text();
  const source = sourceName(url);
  const parts = xml.split(/<item[\s>]/i).length > 1 ? xml.split(/<item[\s>]/i).slice(1) : xml.split(/<entry[\s>]/i).slice(1);
  const out: WatchHeadline[] = [];
  for (const item of parts.slice(0, 60)) {
    const title = tag(item, "title");
    const atMs = Date.parse(tag(item, "pubDate") || tag(item, "published") || tag(item, "updated") || tag(item, "dc:date"));
    if (!title || !Number.isFinite(atMs)) continue;
    const link = tag(item, "link") || /<link[^>]*href="([^"]+)"/i.exec(item)?.[1];
    out.push({ title: title.slice(0, 220), source, url: link && /^https?:\/\//.test(link) ? link : undefined, atMs, flagged: BREAKING.test(title) });
  }
  return out;
}

// ---- AI news brief ---------------------------------------------------------------------------------------------
const BRIEF_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: {
    risk: { type: "string", enum: ["low", "medium", "high"] },
    title: { type: "string" },
    summary: { type: "string" },
    watch: { type: "array", items: { type: "string" } },
  },
  required: ["risk", "title", "summary", "watch"],
} as const;

function responseText(json: any): string {
  if (typeof json?.output_text === "string" && json.output_text.trim()) return json.output_text.trim();
  for (const item of Array.isArray(json?.output) ? json.output : []) {
    for (const part of Array.isArray(item?.content) ? item.content : []) {
      if ((part?.type === "output_text" || part?.type === "text") && typeof part?.text === "string" && part.text.trim()) return part.text.trim();
    }
  }
  return "";
}

interface Saved { brief?: WatchBrief; llmDay?: string; llmCount?: number; lastLlmAt?: number; sentBriefs?: string[]; webSearchOff?: boolean }

export class MarketWatch {
  private eth5 = new Series("ETHUSDT", "5m", 8 * 24 * HOUR);
  private btc5 = new Series("BTCUSDT", "5m", 6 * HOUR);
  private eth1 = new Series("ETHUSDT", "1m", 7 * HOUR);
  private marketError?: string;
  private normalCache?: { hour: number; value?: number };
  private headlines: WatchHeadline[] = [];
  private seenTitles = new Set<string>();
  private headlinesLoaded = false;
  private breakingPending = false;
  private brief?: WatchBrief;
  private llmDay = "";
  private llmCount = 0;
  private lastLlmAt = 0;
  private llmInFlight = false;
  private lastLlmError?: string;
  private webSearchOk = config.marketWatchWebSearch;
  private sentBriefs: string[] = [];
  private shown: WatchLevel = "GREEN";
  private shownSince = Date.now();
  private lowerSince = 0;
  private heldReasons: WatchReason[] = [];
  private pushedThisEpisode = false;
  private status: MarketWatchStatus;
  private quiet = parseLiveWindows(config.marketWatchQuietEat, "MARKET_WATCH_QUIET_EAT");

  constructor(private deps: WatchDeps) {
    try {
      const s = JSON.parse(fs.readFileSync(FILE, "utf8")) as Saved;
      this.brief = s.brief; this.llmDay = s.llmDay ?? ""; this.llmCount = s.llmCount ?? 0;
      this.lastLlmAt = s.lastLlmAt ?? 0; this.sentBriefs = s.sentBriefs ?? [];
      if (s.webSearchOff) this.webSearchOk = false;
    } catch { /* first run */ }
    this.status = this.build(Date.now(), [], {}, undefined, []);
  }

  get level(): WatchLevel { return this.status.level; }
  get snapshot(): MarketWatchStatus { return this.status; }
  private get llmOn(): boolean { return config.marketWatchLlm && Boolean(config.openAiApiKey); }

  start(): void {
    if (!config.marketWatchEnabled) { this.deps.publish(this.status); return; }
    console.log(`[watch] market watch on: ETH/BTC moves, calendar, ${config.marketWatchFeeds.length} news feeds, AI brief ${this.llmOn ? `on (${config.marketWatchLlmModel})` : "off"}; Telegram briefs ${config.marketWatchBriefEat.join(", ")} EAT`);
    void this.loop();
  }

  private async loop(): Promise<void> {
    let lastHeadlines = 0;
    for (;;) {
      const now = this.deps.nowMs();
      try {
        await Promise.all([this.eth5.refresh(now), this.btc5.refresh(now), this.eth1.refresh(now)]);
        this.marketError = undefined;
      } catch (err) { this.marketError = `market data unavailable: ${errText(err)}`; }
      if (now - lastHeadlines >= 10 * MIN) { lastHeadlines = now; await this.refreshHeadlines(now); }
      const due = this.llmDue(now);
      if (due) void this.runLlm(due).then(() => this.evaluate(this.deps.nowMs()));
      try { this.evaluate(now); } catch (err) { console.warn("[watch] evaluate failed", errText(err)); }
      await sleep(Math.max(5_000, MIN - (Date.now() % MIN) + 3_000)); // just after each minute, when the candle has closed
    }
  }

  // ---- inputs ----------------------------------------------------------------------------------------------
  private async refreshHeadlines(now: number): Promise<void> {
    const results = await Promise.allSettled(config.marketWatchFeeds.map((u) => fetchFeed(u)));
    const byTitle = new Map(this.headlines.map((h) => [h.title.toLowerCase(), h]));
    for (const r of results) if (r.status === "fulfilled") for (const h of r.value) if (!byTitle.has(h.title.toLowerCase())) byTitle.set(h.title.toLowerCase(), h);
    this.headlines = [...byTitle.values()].filter((h) => h.atMs >= now - 24 * HOUR && h.atMs <= now + 10 * MIN).sort((a, b) => b.atMs - a.atMs).slice(0, 150);
    const fresh = this.headlines.filter((h) => !this.seenTitles.has(h.title.toLowerCase()));
    for (const h of fresh) this.seenTitles.add(h.title.toLowerCase());
    if (this.seenTitles.size > 2000) this.seenTitles = new Set(this.headlines.map((h) => h.title.toLowerCase()));
    if (this.headlinesLoaded && fresh.some((h) => h.flagged && h.atMs >= now - 2 * HOUR)) this.breakingPending = true;
    this.headlinesLoaded = true;
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed === results.length && results.length) console.warn("[watch] no news feed could be read");
  }

  private normalSwing(e5: K[], now: number): number | undefined {
    const hour = Math.floor(now / HOUR);
    if (this.normalCache?.hour === hour) return this.normalCache.value;
    const byHour = new Map<number, number[]>();
    for (const k of e5) {
      const h = Math.floor(k[0] / HOUR);
      if (k[0] < now - 7 * 24 * HOUR || h >= hour || !daytime(h * HOUR)) continue;
      const list = byHour.get(h) ?? []; list.push((k[2] - k[3]) / k[1] * 100); byHour.set(h, list);
    }
    const vals = [...byHour.values()].filter((v) => v.length === 12).map(avg).sort((a, b) => a - b);
    const value = vals.length >= 24 ? vals[Math.floor(vals.length / 2)] : undefined;
    this.normalCache = { hour, value };
    return value;
  }

  private mood(now: number): WatchMood {
    const e5 = this.eth5.closed(now), b5 = this.btc5.closed(now);
    if (e5.length < 60) return { error: this.marketError ?? "collecting ETH data" };
    const back = (arr: K[], n: number) => (arr.length > n ? arr[arr.length - 1 - n][4] : undefined);
    const last = e5[e5.length - 1][4];
    const swingPct = avg(e5.slice(-12).map((k) => (k[2] - k[3]) / k[1] * 100));
    const normalSwingPct = this.normalSwing(e5, now);
    const h1 = back(e5, 12), h4 = back(e5, 48), b0 = b5.at(-1)?.[4], b1 = back(b5, 12);
    const snapUp = { lost: 0, n: 0 }, snapDown = { lost: 0, n: 0 };
    for (let t = Math.floor((now - 6 * HOUR) / (5 * MIN)) * 5 * MIN; t + 5 * MIN <= now; t += 5 * MIN) {
      const a = this.eth1.get(t), c2 = this.eth1.get(t + 2 * MIN), c4 = this.eth1.get(t + 4 * MIN);
      if (!a || !c2 || !c4) continue;
      const strike = a[1], lead = c2[4] - strike, fin = c4[4] - strike;
      if (Math.abs(lead) / strike < 0.0005) continue;
      const s = lead > 0 ? snapUp : snapDown;
      s.n++;
      if ((fin >= 0) !== (lead > 0)) s.lost++;
    }
    return {
      ethPrice: last, swingPct, normalSwingPct, jumpiness: normalSwingPct ? swingPct / normalSwingPct : undefined,
      move1hPct: h1 ? (last / h1 - 1) * 100 : undefined, move4hPct: h4 ? (last / h4 - 1) * 100 : undefined,
      btcMove1hPct: b0 && b1 ? (b0 / b1 - 1) * 100 : undefined, snapUp, snapDown,
      updatedAt: new Date(now).toISOString(), error: this.marketError,
    };
  }

  private form(now: number): WatchForm {
    const lost = (p: { side: SideName; officialOutcome?: SideName; realizedPnlUsd?: number }) => (p.officialOutcome ? p.officialOutcome !== p.side : (p.realizedPnlUsd ?? 0) < 0);
    const recent = this.deps.paper().filter((p) => p.status === "CLOSED" && Date.parse(p.openedAt) >= now - 72 * HOUR && daytime(Date.parse(p.openedAt)))
      .sort((a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt));
    const side = (s: SideName): SideCount => { const xs = recent.filter((p) => p.side === s).slice(-15); return { lost: xs.filter(lost).length, n: xs.length }; };
    const today = eatIso(now).slice(0, 10);
    const live = this.deps.live().filter((p) => p.status === "CLOSED" && eatIso(Date.parse(p.openedAt)).slice(0, 10) === today);
    const losses = live.filter((p) => (p.realizedPnlUsd ?? 0) < 0);
    return { Up: side("Up"), Down: side("Down"), liveTradesToday: live.length, liveLossesToday: losses.length, liveLossSides: losses.map((p) => p.side) };
  }

  /** The live window an event's 15 min before / 30 min after touches, if any. */
  private windowNear(ms: number): string | undefined {
    if (!config.liveWindowsEat.length && !config.liveSkipDaysEat.length) return "any time";
    for (let t = ms - 15 * MIN; t <= ms + 30 * MIN; t += 5 * MIN) {
      const w = liveWindowStatus(t, config.liveWindowsEat, config.liveSkipDaysEat);
      if (w.open && w.current) return w.current;
    }
    return undefined;
  }

  private events(now: number): { rows: WatchEventRow[]; reasons: WatchReason[] } {
    const important = (e: NewsEvent) => e.source === "manual" || (config.newsCountries.includes(e.country) && (e.impact === "High" || (e.impact === "Medium" && DAY_EVENT.test(e.title))));
    const groups = new Map<number, NewsEvent[]>();
    for (const e of this.deps.news.eventsBetween(now - 36 * HOUR, now + 72 * HOUR).filter(important)) {
      const g = groups.get(e.atMs) ?? []; g.push(e); groups.set(e.atMs, g);
    }
    const rows: WatchEventRow[] = [], reasons: WatchReason[] = [];
    for (const [at, g] of [...groups].sort((a, b) => a[0] - b[0])) {
      const title = [...new Set(g.map((e) => e.title))].slice(0, 3).join(" + ");
      const day = g.some((e) => DAY_EVENT.test(e.title));
      const until = day ? at + 24 * HOUR : Math.max(...g.map((e) => e.untilMs ?? at + config.newsBlackoutAfterMin * MIN));
      const from = day ? at - 12 * HOUR : g.some((e) => e.source === "manual") ? at : at - config.newsBlackoutBeforeMin * MIN;
      const active = now >= from && now < until;
      const inWindow = this.windowNear(at);
      if ((at >= now - HOUR || active) && at <= now + 48 * HOUR) rows.push({ when: when(at, now), title, impact: g[0].impact, atMs: at, inWindow, active });
      if (day && active) reasons.push({ level: "AMBER", kind: "event", text: `${title} (${dayName(at)} ${hm(at)} EAT): markets can be jumpy until ${when(until, now)}` });
      else if (!day && active) reasons.push({ level: "RED", kind: "event", text: `${title} ${at <= now ? "just came out" : `at ${hm(at)}`}: sharp moves likely until ${hm(until)}` });
      else if (!day && at > now && at - now <= 90 * MIN) reasons.push({ level: "AMBER", kind: "event", text: `${title} at ${hm(at)} EAT${inWindow ? `, inside your ${inWindow} window` : ""}` });
    }
    return { rows: rows.slice(0, 10), reasons };
  }

  // ---- level -----------------------------------------------------------------------------------------------
  private evaluate(now: number): void {
    if (!config.marketWatchEnabled) return;
    const mood = this.mood(now), form = this.form(now), ev = this.events(now);
    const R: WatchReason[] = [...ev.reasons];
    const j = mood.jumpiness;
    if (j != null && j >= config.marketWatchJumpyRed) R.push({ level: "RED", kind: "market", text: `ETH is swinging ${j.toFixed(1)}× more than normal` });
    else if (j != null && j >= config.marketWatchJumpyAmber) R.push({ level: "AMBER", kind: "market", text: `ETH is swinging ${j.toFixed(1)}× more than normal` });
    const m1 = mood.move1hPct;
    if (m1 != null && Math.abs(m1) >= config.marketWatchMove1hRedPct) R.push({ level: "RED", kind: "market", text: `ETH moved ${signed(m1, 1)} in the last hour` });
    else if (m1 != null && Math.abs(m1) >= config.marketWatchMove1hAmberPct) R.push({ level: "AMBER", kind: "market", text: `ETH moved ${signed(m1, 1)} in the last hour` });
    const b1 = mood.btcMove1hPct;
    if (b1 != null && Math.abs(b1) >= config.marketWatchBtcMove1hRedPct) R.push({ level: "RED", kind: "market", text: `Bitcoin moved ${signed(b1, 1)} in the last hour` });
    else if (b1 != null && Math.abs(b1) >= config.marketWatchBtcMove1hAmberPct) R.push({ level: "AMBER", kind: "market", text: `Bitcoin moved ${signed(b1, 1)} in the last hour` });
    const reversing: SideName[] = [];
    for (const [s, c] of [["Up", mood.snapUp], ["Down", mood.snapDown]] as const) {
      if (!c || c.n < 15 || c.lost / c.n < 0.2) continue;
      reversing.push(s);
      R.push({ level: "AMBER", kind: "market", text: `${s === "Up" ? "Rises" : "Drops"} are reversing at the last minute: ${c.lost} of ${c.n} in 6 hours (normal about 1 in 10)` });
    }
    // The AI alone gives AMBER; its "high" turns RED only when prices or the calendar also show stress.
    const brief = this.brief;
    if (brief && now - Date.parse(brief.at) <= 6 * HOUR && brief.risk !== "low") {
      const stressed = R.some((r) => r.kind === "market" || r.kind === "event");
      R.push({ level: brief.risk === "high" && stressed ? "RED" : "AMBER", kind: "news", text: `News${brief.risk === "high" ? " (AI: high risk)" : ""}: ${brief.title}` });
    }
    const bad: SideName[] = [];
    for (const s of ["Up", "Down"] as const) {
      const c = form[s];
      if (c.n >= 8 && c.lost >= 3 && c.lost / c.n >= 0.2) { bad.push(s); R.push({ level: "AMBER", kind: "form", text: `${s} trades lost ${c.lost} of their last ${c.n} (paper, 3 days; break-even is about 1 in 12)` }); }
    }
    if (form.liveLossesToday >= 2) {
      const sides = [...new Set(form.liveLossSides)];
      R.push({ level: "AMBER", kind: "live", text: `${form.liveLossesToday} live losses today (${sides.length === 1 ? `all ${sides[0]}` : "Up and Down"})` });
    }

    const raw: WatchLevel = R.some((r) => r.level === "RED") ? "RED" : R.length ? "AMBER" : "GREEN";
    const prev = this.shown;
    if (RANK[raw] > RANK[this.shown]) { this.shown = raw; this.shownSince = now; this.lowerSince = 0; }
    else if (RANK[raw] < RANK[this.shown]) {
      this.lowerSince ||= now;
      if (now - this.lowerSince >= config.marketWatchCooldownMin * MIN) { this.shown = raw; this.shownSince = now; this.lowerSince = 0; }
    } else this.lowerSince = 0;
    if (RANK[raw] >= RANK[this.shown] && R.length) this.heldReasons = R;
    const reasons = RANK[raw] >= RANK[this.shown] ? R : this.heldReasons;

    let suggestSide: SideName | undefined;
    if (bad.length === 1) { const other: SideName = bad[0] === "Up" ? "Down" : "Up"; if (form[other].n >= 8 && form[other].lost / form[other].n <= 0.1) suggestSide = other; }
    const live = this.deps.liveState();
    let suggestion: string | undefined;
    if (this.shown === "RED") suggestion = live.armed ? "Consider DISARM until it calms down, or keep only the side that is winning." : "Live is disarmed: wait for calmer markets before arming.";
    else if (suggestSide && live.sides !== suggestSide) suggestion = `Consider LIVE SIDE: ${suggestSide} only (${bad[0]} is losing).`;
    else if (this.shown === "AMBER") suggestion = "Watch the next trades closely.";

    this.status = this.build(now, reasons, mood, form, ev.rows, {
      // Sides the buttons must not offer: losing in paper, or reversing at the last minute.
      rawLevel: raw, suggestion, suggestSide, badSides: [...new Set([...bad, ...reversing])],
      calmingUntil: this.lowerSince ? new Date(this.lowerSince + config.marketWatchCooldownMin * MIN).toISOString() : undefined,
    });
    this.deps.publish(this.status);

    if (this.shown !== prev) {
      const text = `Market watch ${prev} -> ${this.shown}: ${reasons.map((r) => r.text).join("; ") || "calm"}`;
      this.deps.log(text);
      this.deps.journal("market_watch", { version: 9, level: this.shown, prev, reasons, mood, form });
      console.log(`[watch] ${text}`);
      const quiet = this.inQuiet(now);
      if (RANK[this.shown] > RANK[prev]) {
        if (!quiet) {
          alerts.send(this.report("rise"), { key: `watch:${this.shown}`, minIntervalMs: this.shown === "RED" ? 30 * MIN : 60 * MIN, buttons: this.buttons() });
          this.pushedThisEpisode = true;
        }
      } else if (this.shown === "GREEN") {
        if (this.pushedThisEpisode && !quiet) alerts.send(this.report("calm"), { key: "watch:calm", minIntervalMs: 30 * MIN });
        this.pushedThisEpisode = false;
      }
    }
    this.sendDueBriefs(now);
  }

  private build(now: number, reasons: WatchReason[], mood: WatchMood, form: WatchForm | undefined, events: WatchEventRow[],
    extra: Partial<MarketWatchStatus> = {}): MarketWatchStatus {
    // A new key = a new warning episode, or a fresh AI brief that is not "low"; the dashboard pops up once per key.
    const riskyBrief = this.brief && this.brief.risk !== "low" && now - Date.parse(this.brief.at) <= 6 * HOUR ? this.brief.at : "";
    return {
      enabled: config.marketWatchEnabled, level: this.shown, rawLevel: this.shown, since: new Date(this.shownSince).toISOString(),
      key: `${this.shown}|${Math.floor(this.shownSince / MIN)}|${riskyBrief}`, reasons, mood, form, events,
      // Shown: crypto news plus any market-moving headline from the general feeds (all of them go to the AI).
      headlines: this.headlines.filter((h) => h.flagged || CRYPTO_SOURCES.has(h.source)).slice(0, 10), brief: this.brief,
      llm: {
        enabled: this.llmOn, model: config.marketWatchLlmModel, webSearch: this.webSearchOk, callsToday: this.callsToday(now),
        maxPerDay: config.marketWatchLlmMaxPerDay, inFlight: this.llmInFlight, lastError: this.lastLlmError,
        lastRunAt: this.lastLlmAt ? new Date(this.lastLlmAt).toISOString() : undefined,
      },
      limits: {
        jumpy: [config.marketWatchJumpyAmber, config.marketWatchJumpyRed],
        move1h: [config.marketWatchMove1hAmberPct, config.marketWatchMove1hRedPct],
        btc1h: [config.marketWatchBtcMove1hAmberPct, config.marketWatchBtcMove1hRedPct],
      },
      updatedAt: new Date(now).toISOString(),
      ...extra,
    };
  }

  private inQuiet(now: number): boolean {
    const m = eatMinute(now);
    return this.quiet.some((w) => (w.start < w.end ? m >= w.start && m < w.end : m >= w.start || m < w.end));
  }

  // ---- Telegram --------------------------------------------------------------------------------------------
  private sendDueBriefs(now: number): void {
    const m = eatMinute(now), day = eatIso(now).slice(0, 10);
    for (const t of config.marketWatchBriefEat) {
      const start = toMinutes(t), id = `${day}|${t}`;
      if (m < start || m > start + 30 || this.sentBriefs.includes(id)) continue;
      if (this.llmInFlight && m < start + 5) continue; // give a just-started AI brief a few minutes to land
      this.sentBriefs = [...this.sentBriefs.slice(-9), id];
      this.save();
      alerts.send(this.report("brief"), { buttons: this.status.level === "GREEN" ? undefined : this.buttons() });
    }
  }

  private buttons(): AlertButton[][] {
    const live = this.deps.liveState(), first = this.status.suggestSide, bad = this.status.badSides ?? [];
    const order: LiveSides[] = first ? [first, ...(["Down", "Up", "Both"] as const).filter((s) => s !== first)] : ["Down", "Up", "Both"];
    // Never offer to trade only the losing side, or both sides while one is losing.
    const sides: AlertButton[] = order.filter((s) => s !== live.sides && !(s === "Both" ? bad.length : bad.includes(s)))
      .map((s) => ({ text: s === "Both" ? "↕ Live: both sides" : `${s === "Down" ? "⬇" : "⬆"} Live: ${s} only`, data: `mw:side:${s}` }));
    return [sides, [...(live.armed ? [{ text: "⏸ Disarm live", data: "mw:disarm" }] : []), { text: "👍 Seen", data: "mw:ok" }]];
  }

  /** Telegram text: "rise" (level went up), "calm" (back to green), "brief" (scheduled), "status" (/watch). */
  report(kind: "rise" | "calm" | "brief" | "status" = "status"): string {
    const s = this.status, now = this.deps.nowMs(), m = s.mood;
    const lines: string[] = [];
    if (kind === "calm") lines.push(`🟢 MARKET WATCH: back to GREEN. The warning conditions have been calm for ${config.marketWatchCooldownMin} min.`);
    else lines.push(`${ICON[s.level]} MARKET WATCH${kind === "brief" ? ` · ${hm(now)} brief` : ""}: ${s.level}${s.level === "GREEN" ? " (calm)" : ""}`);
    if (kind !== "calm") for (const r of s.reasons.slice(0, 6)) lines.push(`• ${r.text}`);
    if (m.ethPrice) lines.push(`ETH $${m.ethPrice.toFixed(0)}${m.move1hPct != null ? ` · 1h ${signed(m.move1hPct)}` : ""}${m.move4hPct != null ? ` · 4h ${signed(m.move4hPct, 1)}` : ""}${m.jumpiness != null ? ` · swings ${m.jumpiness.toFixed(1)}× normal` : ""}`);
    else if (m.error) lines.push(`ETH data: ${m.error}`);
    if (s.brief && kind !== "calm") {
      const age = (now - Date.parse(s.brief.at)) / HOUR;
      lines.push(`📰 ${s.brief.title} (AI, ${hm(Date.parse(s.brief.at))}${age > 6 ? ", old" : ""})`);
      if (kind === "brief" || kind === "status") { if (s.brief.summary) lines.push(s.brief.summary); for (const w of s.brief.watch.slice(0, 3)) lines.push(`👀 ${w}`); }
    }
    if (kind !== "calm") for (const e of s.events.filter((e) => e.atMs > now).slice(0, 3)) lines.push(`🗓 ${e.when} ${e.title}${e.inWindow ? ` · in your ${e.inWindow} window` : ""}`);
    lines.push(this.deps.liveState().line);
    if (s.suggestion && kind !== "calm") lines.push(`👉 ${s.suggestion}`);
    if (kind === "status" && this.llmOn && s.llm.lastError) lines.push(`(AI brief problem: ${s.llm.lastError})`);
    return lines.join("\n");
  }

  // ---- AI brief --------------------------------------------------------------------------------------------
  private callsToday(now: number): number { return this.llmDay === eatIso(now).slice(0, 10) ? this.llmCount : 0; }

  private llmDue(now: number): string | undefined {
    if (!this.llmOn || this.llmInFlight || !daytime(now) || this.callsToday(now) >= config.marketWatchLlmMaxPerDay) return undefined;
    const since = now - this.lastLlmAt, m = eatMinute(now);
    for (const t of config.marketWatchBriefEat) { const b = toMinutes(t); if (m >= b - 12 && m < b - 2 && since > 20 * MIN) return `${t} brief`; }
    if (!this.brief || since >= config.marketWatchLlmEveryHours * HOUR) return "scheduled";
    if (this.breakingPending && since >= 45 * MIN) return "breaking headline";
    return undefined;
  }

  /** Dashboard button / Telegram /brief: start a fresh AI brief now (it lands in about a minute). */
  refreshBrief(onDone?: () => void): { ok: boolean; message: string } {
    const now = this.deps.nowMs();
    if (!this.llmOn) return { ok: false, message: "The AI news reader is off (MARKET_WATCH_LLM=false or no OPENAI_API_KEY in .env)." };
    if (this.llmInFlight) return { ok: false, message: "The AI brief is already updating." };
    if (now - this.lastLlmAt < 5 * MIN) return { ok: false, message: `The AI brief was updated ${Math.round((now - this.lastLlmAt) / MIN)} min ago. Try again in a few minutes.` };
    if (this.callsToday(now) >= config.marketWatchLlmMaxPerDay) return { ok: false, message: `Daily AI limit reached (${config.marketWatchLlmMaxPerDay} briefs). Raise MARKET_WATCH_LLM_MAX_PER_DAY if needed.` };
    void this.runLlm("manual").then(() => { this.evaluate(this.deps.nowMs()); onDone?.(); });
    return { ok: true, message: "Updating the AI news brief. It takes about a minute." };
  }

  private prompt(now: number): string {
    const m = this.status.mood;
    const windows = config.liveWindowsEat.map((w) => w.label).join(", ") || "any time";
    const skip = config.liveSkipDaysEat.map((d) => DAY_NAMES[d]).join(", ") || "none";
    const cal = this.deps.news.eventsBetween(now - 24 * HOUR, now + 72 * HOUR)
      .filter((e) => e.source === "manual" || (e.impact === "High" && (config.newsCountries.includes(e.country) || e.country === "All")) || (e.impact === "Medium" && e.country === "USD"))
      .slice(0, 40).map((e) => `- ${dayName(e.atMs)} ${eatIso(e.atMs).slice(5, 10)} ${hm(e.atMs)} EAT · ${e.title} (${e.country}, ${e.impact})`);
    const heads = this.headlines.filter((h) => h.atMs >= now - 18 * HOUR).slice(0, 45).map((h) => `- ${when(h.atMs, now)} [${h.source}] ${h.title}`);
    return [
      "You are the market-risk watcher for the owner of a small trading bot. The bot trades Polymarket's 5-minute ETH Up/Down markets:",
      "in the last ~2 minutes of each 5-minute market it buys the side priced 85-95 cents and holds to the end. It wins small and loses",
      "big when ETH suddenly reverses in the final minute, so it is hurt by sudden volatility: major scheduled releases, political events",
      "(elections, results), Fed decisions or surprise remarks, hacks, exchange outages, regulation news, liquidations/short squeezes,",
      "war and tariff headlines. Long-term direction does not matter to it. The owner is in Kenya (EAT = UTC+3).",
      "",
      `Now: ${dayName(now)} ${eatIso(now).slice(0, 10)} ${hm(now)} EAT.`,
      `Owner's live trading windows (EAT): ${windows}. No live trading on: ${skip}.`,
      m.ethPrice ? `ETH now $${m.ethPrice.toFixed(2)}, last hour ${m.move1hPct != null ? signed(m.move1hPct) : "n/a"}, last 4 hours ${m.move4hPct != null ? signed(m.move4hPct) : "n/a"}, 5-minute swings ${m.jumpiness != null ? `${m.jumpiness.toFixed(1)}x normal` : "n/a"}; Bitcoin last hour ${m.btcMove1hPct != null ? signed(m.btcMove1hPct) : "n/a"}.` : "ETH price data unavailable.",
      "",
      "Economic calendar (this week's feed; EAT):",
      ...(cal.length ? cal : ["- (nothing high-impact listed)"]),
      "",
      "Recent headlines (newest first; times in EAT):",
      ...(heads.length ? heads : ["- (no headlines available)"]),
      "",
      "Task: judge the risk that ETH is unusually jumpy over the next 12 hours, especially inside the owner's windows.",
      this.webSearchOk ? "Use web search to check for market-moving events in the next 3 days that the calendar above misses (US politics, Fed speakers, SEC/ETF decisions, big token unlocks, network upgrades, exchange problems), and what is driving crypto right now." : "",
      "risk = \"high\" only for a major event happening now or within 12 hours (election results, a Fed decision, a big hack or exchange failure, war escalation, an ETF ruling, a crash or squeeze in progress).",
      "risk = \"medium\" for notable news or events that may move crypto. risk = \"low\" when nothing stands out.",
      "title: one short plain-English line, at most 90 characters.",
      "summary: 2-3 short sentences: what is happening and why it matters for 5-minute ETH swings. Never advise buying or selling or predict direction.",
      "watch: up to 4 upcoming items with day and EAT time when known, e.g. \"Wed 22:00 FOMC minutes (inside your 22:05-22:30 window)\". Empty list if none.",
      "Plain text only in every field: no links, no citations, no markdown. Keep each watch item under 120 characters.",
    ].filter((l) => l !== "").join("\n");
  }

  private async runLlm(trigger: string): Promise<void> {
    if (!this.llmOn || this.llmInFlight) return;
    const now = this.deps.nowMs(), day = eatIso(now).slice(0, 10);
    if (this.llmDay !== day) { this.llmDay = day; this.llmCount = 0; }
    this.llmCount++;
    this.llmInFlight = true;
    this.lastLlmAt = now;
    this.breakingPending = false;
    this.deps.publish({ ...this.status, llm: { ...this.status.llm, inFlight: true, callsToday: this.llmCount } });
    const model = config.marketWatchLlmModel;
    try {
      const input = this.prompt(now);
      const variants: Record<string, unknown>[] = [];
      if (this.webSearchOk) variants.push({ tools: [{ type: "web_search" }], reasoning: { effort: "low" } });
      variants.push({ reasoning: { effort: "low" } }, {});
      let toolRefused = false, lastErr = "";
      for (const v of variants) {
        const r = await fetch("https://api.openai.com/v1/responses", {
          method: "POST",
          headers: { authorization: `Bearer ${config.openAiApiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model, input, text: { format: { type: "json_schema", name: "market_watch_brief", strict: true, schema: BRIEF_SCHEMA } }, max_output_tokens: 6000, ...v }),
          signal: AbortSignal.timeout(config.marketWatchLlmTimeoutMs),
        });
        const json = await r.json().catch(() => ({})) as any;
        if (!r.ok) {
          lastErr = `OpenAI HTTP ${r.status}: ${String(json?.error?.message ?? "request failed").slice(0, 160)}`;
          if (r.status === 400) { if (v.tools) toolRefused = true; continue; }
          throw new Error(lastErr);
        }
        const obj = JSON.parse(responseText(json)) as Record<string, unknown>;
        const risk = obj.risk === "high" || obj.risk === "medium" ? obj.risk : "low";
        this.brief = {
          at: new Date(this.deps.nowMs()).toISOString(), risk, title: plain(String(obj.title ?? "")).slice(0, 140) || "No headline",
          summary: plain(String(obj.summary ?? "")).slice(0, 700),
          watch: (Array.isArray(obj.watch) ? obj.watch : []).slice(0, 4).map((w) => plain(String(w)).slice(0, 180)).filter(Boolean),
          model, webSearch: Boolean(v.tools), trigger,
        };
        if (toolRefused && !v.tools) { this.webSearchOk = false; console.warn(`[watch] ${model} refused web search; the AI brief now reads headlines only`); }
        this.lastLlmError = undefined;
        this.deps.journal("market_watch_brief", { version: 9, ...this.brief });
        console.log(`[watch] AI brief (${trigger}): ${risk.toUpperCase()} · ${this.brief.title}`);
        return;
      }
      throw new Error(lastErr || "no usable answer");
    } catch (err) {
      this.lastLlmError = errText(err);
      console.warn(`[watch] AI brief failed: ${this.lastLlmError}`);
      if (/HTTP 40[13]|api key/i.test(this.lastLlmError)) alerts.send(`🔑 OpenAI key rejected by the market-watch news reader (${this.lastLlmError.slice(0, 120)}). Trading is not affected.`, { key: "watch_llm_key", minIntervalMs: 6 * HOUR });
      else if (/HTTP 429|quota|billing|credit/i.test(this.lastLlmError)) alerts.send(`💳 OpenAI quota/billing problem for the news reader: ${this.lastLlmError.slice(0, 120)}. Trading is not affected.`, { key: "watch_llm_quota", minIntervalMs: 6 * HOUR });
    } finally {
      this.llmInFlight = false;
      this.save();
    }
  }

  private save(): void {
    try {
      const data: Saved = { brief: this.brief, llmDay: this.llmDay, llmCount: this.llmCount, lastLlmAt: this.lastLlmAt, sentBriefs: this.sentBriefs, webSearchOff: !this.webSearchOk };
      fs.writeFileSync(FILE + ".tmp", JSON.stringify(data, null, 1));
      fs.renameSync(FILE + ".tmp", FILE);
    } catch (err) { console.warn("[watch] could not save market-watch.json", errText(err)); }
  }
}

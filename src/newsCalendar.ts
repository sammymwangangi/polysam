import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

/** One scheduled release, from the public calendar feed or typed into NEWS_EXTRA_BLACKOUTS_EAT. */
export interface NewsEvent { title: string; country: string; impact: string; atMs: number; source: "calendar" | "manual"; untilMs?: number }
export interface NewsBlackout { title: string; country: string; impact: string; atMs: number; fromMs: number; toMs: number; source: "calendar" | "manual" }
export interface NewsStatus {
  enabled: boolean;
  active?: NewsBlackout;
  next?: NewsBlackout;
  upcoming: NewsBlackout[];
  lastFetchAt?: string;
  lastFetchError?: string;
  /** True when the calendar has not been refreshed for over a day (feed down). */
  stale: boolean;
}

const FILE = path.join("data", "news-calendar.json");
const IMPACT_RANK: Record<string, number> = { Low: 1, Medium: 2, High: 3 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const eatClock = (ms: number) => new Date(ms + 3 * 3600e3).toISOString().slice(11, 16);
const eatDay = (ms: number) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(ms + 3 * 3600e3).getUTCDay()];

/** "2026-10-28 20:45-22:15 FOMC; 2026-12-09 21:45-23:00" (EAT) -> manual blackout events. */
export function parseManualBlackouts(raw: string | undefined): NewsEvent[] {
  const out: NewsEvent[] = [];
  for (const part of (raw ?? "").split(";").map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*(.*)$/.exec(part);
    if (!m) throw new Error(`Invalid NEWS_EXTRA_BLACKOUTS_EAT entry "${part}" (expected e.g. 2026-10-28 20:45-22:15 FOMC)`);
    const at = Date.parse(`${m[1]}T${m[2].padStart(2, "0")}:${m[3]}:00+03:00`);
    const until = Date.parse(`${m[1]}T${m[4].padStart(2, "0")}:${m[5]}:00+03:00`);
    if (!Number.isFinite(at) || !(until > at)) throw new Error(`Invalid NEWS_EXTRA_BLACKOUTS_EAT time range "${part}"`);
    out.push({ title: m[6] || "manual blackout", country: "manual", impact: "High", atMs: at, untilMs: until, source: "manual" });
  }
  return out;
}

/**
 * Reads the weekly economic calendar (ForexFactory's public JSON feed) and turns high-impact releases into
 * live-entry blackouts. Events are cached in data/news-calendar.json so past weeks stay available for review.
 */
export class NewsCalendar {
  private events = new Map<string, NewsEvent>();
  private manual = parseManualBlackouts(config.newsExtraBlackoutsEat);
  private lastFetchAt?: number;
  private lastFetchError?: string;
  private keywords = config.newsKeywords.map((k) => k.toLowerCase());

  constructor() {
    try {
      const raw = JSON.parse(fs.readFileSync(FILE, "utf8"));
      for (const e of raw.events ?? []) this.events.set(`${e.country}|${e.title}|${e.atMs}`, e);
      if (Number.isFinite(raw.lastFetchAt)) this.lastFetchAt = raw.lastFetchAt;
    } catch { /* first run */ }
  }

  start(): void {
    if (!config.newsBlackoutEnabled) return;
    void (async () => {
      for (;;) {
        const ok = await this.refresh();
        await sleep(ok ? config.newsRefreshMinutes * 60_000 : 15 * 60_000);
      }
    })();
  }

  async refresh(): Promise<boolean> {
    try {
      const r = await fetch(config.newsCalendarUrl, { signal: AbortSignal.timeout(15_000), headers: { "user-agent": "sammy-trader/0.9" } });
      if (!r.ok) throw new Error(`calendar HTTP ${r.status}`);
      const list = await r.json() as any[];
      if (!Array.isArray(list)) throw new Error("calendar feed did not return a list");
      let added = 0;
      for (const e of list) {
        const atMs = Date.parse(String(e?.date ?? ""));
        if (!Number.isFinite(atMs) || typeof e?.title !== "string") continue;
        const ev: NewsEvent = { title: e.title, country: String(e.country ?? ""), impact: String(e.impact ?? ""), atMs, source: "calendar" };
        const key = `${ev.country}|${ev.title}|${ev.atMs}`;
        if (!this.events.has(key)) added++;
        this.events.set(key, ev);
      }
      const cutoff = Date.now() - 45 * 86400e3;
      for (const [k, e] of this.events) if (e.atMs < cutoff) this.events.delete(k);
      this.lastFetchAt = Date.now();
      this.lastFetchError = undefined;
      this.save();
      if (added) console.log(`[news] calendar refreshed: ${list.length} events this week, ${this.blackouts().filter((b) => b.toMs > Date.now()).length} upcoming live blackouts`);
      return true;
    } catch (err) {
      this.lastFetchError = err instanceof Error ? err.message : String(err);
      console.warn(`[news] calendar refresh failed: ${this.lastFetchError}`);
      return false;
    }
  }

  private save(): void {
    try {
      const tmp = FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ lastFetchAt: this.lastFetchAt, events: [...this.events.values()].sort((a, b) => a.atMs - b.atMs) }, null, 1));
      fs.renameSync(tmp, FILE);
    } catch (err) { console.warn("[news] could not save calendar cache", err); }
  }

  /** Does this event warrant a live blackout: a listed country at or above the impact level, or a keyword match. */
  matters(e: NewsEvent): boolean {
    if (e.source === "manual") return true;
    if (!config.newsCountries.includes(e.country)) return false;
    const title = e.title.toLowerCase();
    return (IMPACT_RANK[e.impact] ?? 0) >= (IMPACT_RANK[config.newsMinImpact] ?? 3) || this.keywords.some((k) => title.includes(k));
  }

  blackouts(): NewsBlackout[] {
    const before = config.newsBlackoutBeforeMin * 60_000, after = config.newsBlackoutAfterMin * 60_000;
    return [...this.events.values(), ...this.manual].filter((e) => this.matters(e))
      .map((e) => ({ title: e.title, country: e.country, impact: e.impact, atMs: e.atMs, source: e.source,
        fromMs: e.source === "manual" ? e.atMs : e.atMs - before, toMs: e.untilMs ?? e.atMs + after }))
      .sort((a, b) => a.fromMs - b.fromMs);
  }

  /** Blackouts at the same time merge into one reason ("FOMC Statement + Fed Funds Rate"). */
  check(nowMs: number): { blocked: boolean; reason?: string; blackout?: NewsBlackout } {
    if (!config.newsBlackoutEnabled) return { blocked: false };
    const active = this.blackouts().filter((b) => nowMs >= b.fromMs && nowMs < b.toMs);
    if (active.length) {
      const until = Math.max(...active.map((b) => b.toMs));
      const titles = [...new Set(active.map((b) => b.title))].slice(0, 3).join(" + ");
      return { blocked: true, blackout: { ...active[0], toMs: until }, reason: `news blackout until ${eatClock(until)} EAT: ${titles} (${eatClock(active[0].atMs)} EAT)` };
    }
    if (config.newsBlockIfUnavailable && this.isStale(nowMs)) return { blocked: true, reason: "news calendar unavailable for over a day (NEWS_BLOCK_IF_UNAVAILABLE)" };
    return { blocked: false };
  }

  /** Every known event (calendar + manual) between two times, oldest first. Used by the market watch. */
  eventsBetween(fromMs: number, toMs: number): NewsEvent[] {
    return [...this.events.values(), ...this.manual].filter((e) => e.atMs >= fromMs && e.atMs <= toMs).sort((a, b) => a.atMs - b.atMs);
  }

  isStale(nowMs = Date.now()): boolean {
    return !this.lastFetchAt || nowMs - this.lastFetchAt > 24 * 3600e3;
  }

  status(nowMs: number): NewsStatus {
    const all = this.blackouts();
    const active = this.check(nowMs).blackout;
    const upcoming = all.filter((b) => b.fromMs > nowMs && b.fromMs < nowMs + 7 * 86400e3);
    return {
      enabled: config.newsBlackoutEnabled, active, next: upcoming[0], upcoming: upcoming.slice(0, 12),
      lastFetchAt: this.lastFetchAt ? new Date(this.lastFetchAt).toISOString() : undefined,
      lastFetchError: this.lastFetchError, stale: this.isStale(nowMs),
    };
  }

  /** Short label for logs and alerts: "FOMC Statement Wed 21:00 EAT". */
  static label(b: NewsBlackout): string {
    return `${b.title} ${eatDay(b.atMs)} ${eatClock(b.atMs)} EAT`;
  }
}

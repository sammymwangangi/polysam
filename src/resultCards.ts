import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

/**
 * Shareable result images (1080x1920, the TikTok / WhatsApp-status / Reels format): one for each winning trade
 * and one for each day's summary. Built as SVG and turned into PNG by resvg on a worker thread, so rendering
 * never blocks the trading loop. The Inter font ships with the bot (npm), so the images look the same everywhere.
 * If the renderer or the font is missing, renderPng() returns undefined and the channel keeps posting text.
 */

const W = 1080, H = 1920;
const C = {
  bgTop: "#0A0F1C", bgBottom: "#111A2E", text: "#F8FAFC", sub: "#94A3B8", muted: "#64748B",
  gold: "#FBBF24", win: "#22C55E", loss: "#EF4444", line: "#FFFFFF",
};

export type CardRecord = { trades: number; wins: number; losses: number; winRatePct: number; result: string };

export type WinCardInput = {
  brand: string; season: string; handle: string; footer: string;
  asset: string; side: string; window: string; day: string;
  entryCents: number; returnPct: number; record: CardRecord;
  /** Set when the position was sold before settlement (otherwise it paid out $1.00 a share). */
  exitCents?: number;
};

export type DailyCardInput = {
  brand: string; season: string; handle: string; footer: string;
  day: string;
  today: { wins: number; losses: number; result: string; sign: number; outcomes: boolean[] };
  record: CardRecord;
  /** Season result after each trade, in units or dollars, starting from 0. */
  curve: number[];
};

const x = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const signedPct = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}%`;

function text(px: number, y: number, size: number, weight: number, fill: string, body: string, opts: { anchor?: "start" | "middle" | "end"; spacing?: number; opacity?: number } = {}): string {
  return `<text x="${px}" y="${y}" font-family="Inter" font-size="${size}" font-weight="${weight}" fill="${fill}"${opts.opacity != null ? ` fill-opacity="${opts.opacity}"` : ""} text-anchor="${opts.anchor ?? "start"}"${opts.spacing ? ` letter-spacing="${opts.spacing}"` : ""}>${x(body)}</text>`;
}

function frame(accent: string, brand: string, season: string, handle: string, footer: string, body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${C.bgTop}"/><stop offset="1" stop-color="${C.bgBottom}"/></linearGradient>
  <radialGradient id="glow" cx="0.5" cy="0.3" r="0.65"><stop offset="0" stop-color="${accent}" stop-opacity="0.22"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></radialGradient>
</defs>
<rect width="${W}" height="${H}" fill="url(#bg)"/>
<rect width="${W}" height="${H}" fill="url(#glow)"/>
${text(90, 170, 46, 800, C.gold, brand.toUpperCase(), { spacing: 3 })}
${text(990, 168, 30, 700, C.sub, season.toUpperCase(), { anchor: "end", spacing: 3 })}
<line x1="90" y1="225" x2="990" y2="225" stroke="${C.line}" stroke-opacity="0.08" stroke-width="2"/>
${body}
${handle ? text(540, 1830, 40, 700, C.gold, handle, { anchor: "middle" }) : ""}
${footer ? text(540, 1882, 24, 500, C.muted, footer, { anchor: "middle" }) : ""}
</svg>`;
}

function recordStrip(season: string, r: CardRecord, y: number): string {
  return [
    text(540, y, 28, 600, C.sub, `${season} record`.toUpperCase(), { anchor: "middle", spacing: 3 }),
    text(540, y + 72, 54, 800, C.text, `${r.wins}W ${r.losses}L  ·  ${r.winRatePct.toFixed(1)}%  ·  ${r.result}`, { anchor: "middle" }),
  ].join("\n");
}

/** A winning trade: big WIN, the return, the market details and the season record. */
export function winCardSvg(i: WinCardInput): string {
  const a = C.win;
  const up = /^up$/i.test(i.side);
  const rows: [string, string][] = [
    ["Market", `${i.asset} · 5-minute Up or Down`],
    ["Call", up ? "UP" : "DOWN"],
    ["Window", i.window],
    ["Date", i.day],
    ["Bought at", i.exitCents != null ? `${i.entryCents}¢  →  sold at ${i.exitCents}¢` : `${i.entryCents}¢  →  paid out $1.00`],
  ];
  const top = 1060, rowH = 86;
  const panel = [
    `<rect x="90" y="${top}" width="900" height="${rows.length * rowH + 50}" rx="36" fill="${C.line}" fill-opacity="0.04" stroke="${C.line}" stroke-opacity="0.08" stroke-width="2"/>`,
    ...rows.map(([label, value], k) => {
      const y = top + 82 + k * rowH;
      const isCall = label === "Call";
      const arrow = up
        ? `<path d="M 912 ${y - 4} l 18 -26 l 18 26 z" fill="${C.text}"/>`
        : `<path d="M 912 ${y - 30} l 36 0 l -18 26 z" fill="${C.text}"/>`;
      return [
        text(140, y, 34, 500, C.sub, label),
        text(isCall ? 896 : 940, y, 38, 700, C.text, value, { anchor: "end" }),
        isCall ? arrow : "",
        k < rows.length - 1 ? `<line x1="140" y1="${y + 34}" x2="940" y2="${y + 34}" stroke="${C.line}" stroke-opacity="0.06" stroke-width="2"/>` : "",
      ].join("\n");
    }),
  ].join("\n");
  const body = [
    `<circle cx="540" cy="440" r="112" fill="${a}" fill-opacity="0.14" stroke="${a}" stroke-width="6"/>`,
    `<path d="M 486 442 L 526 482 L 598 400" fill="none" stroke="${a}" stroke-width="18" stroke-linecap="round" stroke-linejoin="round"/>`,
    text(540, 770, 230, 900, a, "WIN", { anchor: "middle", spacing: 10 }),
    text(540, 925, 150, 800, C.text, signedPct(i.returnPct), { anchor: "middle" }),
    text(540, 992, 34, 500, C.sub, "return on this trade", { anchor: "middle" }),
    panel,
    recordStrip(i.season, i.record, 1640),
  ].join("\n");
  return frame(a, i.brand, i.season, i.handle, i.footer, body);
}

/** One day: today's record and result, a dot per trade, the season curve and the season numbers. */
export function dailyCardSvg(i: DailyCardInput): string {
  const a = i.today.sign > 0 ? C.win : i.today.sign < 0 ? C.loss : C.gold;
  const out: string[] = [
    text(540, 330, 30, 600, C.sub, "DAILY RESULTS", { anchor: "middle", spacing: 4 }),
    text(540, 405, 60, 700, C.text, i.day, { anchor: "middle" }),
    text(540, 640, 210, 900, a, `${i.today.wins}W ${i.today.losses}L`, { anchor: "middle" }),
    text(540, 755, 68, 800, C.text, `${i.today.result} today`, { anchor: "middle" }),
  ];
  // A dot per trade, oldest first: green tick-dot for a win, red cross-dot for a loss.
  const dots = i.today.outcomes.slice(-16), gap = 54, y = 840;
  const x0 = 540 - ((dots.length - 1) * gap) / 2;
  dots.forEach((won, k) => {
    const cx = x0 + k * gap, col = won ? C.win : C.loss;
    out.push(`<circle cx="${cx}" cy="${y}" r="19" fill="${col}" fill-opacity="0.2" stroke="${col}" stroke-width="3"/>`);
    out.push(won
      ? `<path d="M ${cx - 8} ${y} l 6 6 l 11 -12" fill="none" stroke="${col}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`
      : `<path d="M ${cx - 7} ${y - 7} l 14 14 M ${cx + 7} ${y - 7} l -14 14" stroke="${col}" stroke-width="4" stroke-linecap="round"/>`);
  });
  // Season curve panel.
  const px = 90, py = 930, pw = 900, ph = 520;
  const seasonAccent = (i.curve.at(-1) ?? 0) >= 0 ? C.win : C.loss;
  out.push(`<rect x="${px}" y="${py}" width="${pw}" height="${ph}" rx="36" fill="${C.line}" fill-opacity="0.04" stroke="${C.line}" stroke-opacity="0.08" stroke-width="2"/>`);
  out.push(text(140, py + 70, 28, 600, C.sub, `${i.season} curve`.toUpperCase(), { spacing: 3 }));
  out.push(text(940, py + 72, 36, 800, seasonAccent, i.record.result, { anchor: "end" }));
  const cx0 = 150, cx1 = 930, cy0 = py + 130, cy1 = py + ph - 60;
  if (i.curve.length >= 3) {
    const lo = Math.min(0, ...i.curve), hi = Math.max(0, ...i.curve), span = hi - lo || 1;
    const X = (k: number) => cx0 + (k / (i.curve.length - 1)) * (cx1 - cx0);
    const Y = (v: number) => cy1 - ((v - lo) / span) * (cy1 - cy0);
    const pts = i.curve.map((v, k) => `${X(k).toFixed(1)},${Y(v).toFixed(1)}`);
    out.push(`<line x1="${cx0}" y1="${Y(0).toFixed(1)}" x2="${cx1}" y2="${Y(0).toFixed(1)}" stroke="${C.line}" stroke-opacity="0.18" stroke-width="2" stroke-dasharray="10 10"/>`);
    out.push(`<defs><linearGradient id="curve" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${seasonAccent}" stop-opacity="0.35"/><stop offset="1" stop-color="${seasonAccent}" stop-opacity="0"/></linearGradient></defs>`);
    out.push(`<path d="M ${pts.join(" L ")} L ${X(i.curve.length - 1).toFixed(1)},${Y(0).toFixed(1)} L ${cx0},${Y(0).toFixed(1)} Z" fill="url(#curve)"/>`);
    out.push(`<polyline points="${pts.join(" ")}" fill="none" stroke="${seasonAccent}" stroke-width="6" stroke-linejoin="round" stroke-linecap="round"/>`);
    out.push(`<circle cx="${X(i.curve.length - 1).toFixed(1)}" cy="${Y(i.curve.at(-1)!).toFixed(1)}" r="11" fill="${seasonAccent}"/>`);
  } else {
    out.push(text(540, py + 300, 34, 500, C.muted, "The curve appears after a few trades", { anchor: "middle" }));
  }
  // Season numbers.
  const cols: [number, string, string][] = [
    [240, String(i.record.trades), "TRADES"],
    [540, `${i.record.winRatePct.toFixed(1)}%`, "WIN RATE"],
    [840, i.record.result, "RESULT"],
  ];
  for (const [cx, v, label] of cols) {
    out.push(text(cx, 1580, 62, 800, C.text, v, { anchor: "middle" }));
    out.push(text(cx, 1635, 26, 600, C.sub, label, { anchor: "middle", spacing: 3 }));
  }
  return frame(a, i.brand, i.season, i.handle, i.footer, out.join("\n"));
}

// ---------- SVG -> PNG ----------

const INTER_WEIGHTS = ["400Regular", "500Medium", "600SemiBold", "700Bold", "800ExtraBold", "900Black"];
let fontFiles: string[] | undefined;
let warned = false;

function interFonts(): string[] {
  if (fontFiles) return fontFiles;
  try {
    const dir = path.dirname(createRequire(import.meta.url).resolve("@expo-google-fonts/inter/package.json"));
    fontFiles = INTER_WEIGHTS.map((w) => path.join(dir, w, `Inter_${w}.ttf`)).filter((f) => fs.existsSync(f));
  } catch {
    fontFiles = [];
  }
  return fontFiles;
}

/** PNG bytes, or undefined when the renderer is not installed (run npm install) or rendering failed. */
export async function renderPng(svg: string): Promise<Buffer | undefined> {
  try {
    const { renderAsync } = await import("@resvg/resvg-js");
    const files = interFonts();
    const img = await renderAsync(svg, {
      font: files.length
        ? { fontFiles: files, loadSystemFonts: false, defaultFontFamily: "Inter" }
        : { loadSystemFonts: true, defaultFontFamily: "DejaVu Sans" },
      fitTo: { mode: "original" },
    });
    return img.asPng();
  } catch (err) {
    if (!warned) {
      warned = true;
      console.warn(`[cards] result images are off: ${err instanceof Error ? err.message : String(err)} (run npm install)`);
    }
    return undefined;
  }
}

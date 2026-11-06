// Shared helpers for the landing page and the terminal. Plain ES modules, no build step.

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export async function getJson(url) {
  try {
    const r = await fetch(url, { cache: "no-store" });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/** Season record written by the bot (same facts as the Telegram channel); null when not available yet. */
export const loadResults = () => getJson("/data/results.json");
/** Market Watch light, events and AI brief written by the bot; null when not available. */
export const loadWatch = () => getJson("/data/watch.json");

const EAT_MS = 3 * 3600_000;
export const eatClock = (ms = Date.now(), seconds = false) => new Date(ms + EAT_MS).toISOString().slice(11, seconds ? 19 : 16);

/** Smooth area chart of the season result; green above zero at the end, red below. */
export function curveSvg(points, width = 400, height = 110) {
  if (!points || points.length < 3) {
    return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none"><line x1="0" y1="${height / 2}" x2="${width}" y2="${height / 2}" stroke="rgba(255,255,255,.15)" stroke-dasharray="6 6"/></svg>`;
  }
  const lo = Math.min(0, ...points), hi = Math.max(0, ...points), span = hi - lo || 1, pad = 6;
  const X = (i) => (i / (points.length - 1)) * width;
  const Y = (v) => pad + (1 - (v - lo) / span) * (height - pad * 2);
  const pts = points.map((v, i) => `${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ");
  const up = points.at(-1) >= 0, col = up ? "#22c55e" : "#ef4444", id = `g${Math.random().toString(36).slice(2, 8)}`;
  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${col}" stop-opacity=".35"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></linearGradient></defs>
    <line x1="0" y1="${Y(0).toFixed(1)}" x2="${width}" y2="${Y(0).toFixed(1)}" stroke="rgba(255,255,255,.16)" stroke-dasharray="6 6" vector-effect="non-scaling-stroke"/>
    <polygon points="0,${Y(0).toFixed(1)} ${pts} ${width},${Y(0).toFixed(1)}" fill="url(#${id})"/>
    <polyline points="${pts}" fill="none" stroke="${col}" stroke-width="2.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
  </svg>`;
}

/** One trade for tickers and lists: "✅ ETH Down · 21:05–21:10 EAT · +15.3%". */
export function tradeLine(t) {
  const sign = t.returnPct >= 0 ? "+" : "−";
  return `${t.won ? "✅" : "❌"} <b>${esc(t.asset)} ${esc(t.side)}</b> · ${esc(t.window)} · <b class="${t.won ? "win" : "loss"}">${sign}${Math.abs(t.returnPct).toFixed(1)}%</b>`;
}

export function levelBadge(watch) {
  if (!watch?.enabled || !watch.level) return `<span class="level"><span class="dot dot-off"></span>MARKET WATCH OFF</span>`;
  const dot = watch.level === "GREEN" ? "dot" : watch.level === "AMBER" ? "dot dot-amber" : "dot dot-red";
  return `<span class="level level-${esc(watch.level)}"><span class="${dot}"></span>MARKET ${esc(watch.level)}</span>`;
}

/** Fills every [data-link="channel" | "waitlist"] with the links from results.json (hidden when not set). */
export function applyLinks(results) {
  const links = { channel: results?.channelUrl || "https://t.me/eth5m_official", waitlist: results?.waitlistUrl || "" };
  for (const el of document.querySelectorAll("[data-link]")) {
    const href = links[el.dataset.link];
    if (href) { el.href = href; el.target = "_blank"; el.rel = "noopener"; el.classList.remove("hidden"); }
    else if (el.dataset.link === "waitlist") el.href = links.channel;
  }
}

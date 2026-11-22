import { applyLinks, curveSvg, esc, levelBadge, loadResults, loadWatch, tradeLine } from "./common.js";

const $ = (id) => document.getElementById(id);
const set = (id, html) => { const el = $(id); if (el) el.innerHTML = html; };

function renderResults(r) {
  applyLinks(r);
  if (!r) {
    set("ticker", `<span class="ticker-item">Season 1 is live · every real-money trade is posted to the channel as it settles</span>`);
    set("t-body", `<tr><td colspan="6" class="muted">The record appears here as soon as the first trade settles.</td></tr>`);
    return;
  }
  const s = r.stats;
  set("season-title", esc(r.season));
  set("season-since", `since ${esc(r.seasonStartLabel)}`);
  const cls = s.resultValue >= 0 ? "win" : "loss";
  if (s.trades) {
    set("s-record", `${s.wins}W <span class="muted">${s.losses}L</span>`);
    set("s-rate", `${s.winRatePct.toFixed(1)}%`);
    set("s-result", `<span class="${cls}">${esc(s.result)}</span>`);
    set("s-today", s.today.trades ? `${s.today.wins}W ${s.today.losses}L` : `<span class="muted">–</span>`);
    set("s-streak", `Streak: ${esc(s.streak)}`);
    set("k-trades", String(s.trades));
    set("k-rate", `${s.winRatePct.toFixed(1)}%`);
    set("k-result", `<span class="${cls}">${esc(s.result)}</span>`);
  } else {
    set("s-record", "0W 0L");
    set("s-streak", `First trades settle in the next live window`);
    set("k-trades", "0");
  }
  const days = Math.max(1, Math.ceil((Date.now() - Date.parse(r.seasonStart)) / 86400_000));
  set("k-days", Date.now() >= Date.parse(r.seasonStart) ? String(days) : "0");
  set("s-curve", curveSvg(r.curve));
  set("s-last", r.trades.slice(0, 4).map((t) => `<div class="mini-trade"><span>${tradeLine(t)}</span><span class="muted">${esc(t.day)}</span></div>`).join(""));

  const items = r.trades.slice(0, 20).map((t) => `<span class="ticker-item">${tradeLine(t)}</span>`);
  if (items.length) set("ticker", [...items, ...items].join("")); // doubled so the scroll loops seamlessly
  else set("ticker", `<span class="ticker-item">${esc(r.season)} started ${esc(r.seasonStartLabel)} · every real-money trade will appear here</span>`);

  set("t-body", r.trades.length
    ? r.trades.slice(0, 10).map((t) => `<tr>
        <td class="${t.won ? "win" : "loss"}">${t.won ? "✅ WIN" : "❌ LOSS"}</td>
        <td>${esc(t.asset)} ${esc(t.side)}</td>
        <td>${esc(t.day)} · ${esc(t.window)}</td>
        <td>${t.entryCents}¢</td>
        <td class="${t.won ? "win" : "loss"}">${t.returnPct >= 0 ? "+" : "−"}${Math.abs(t.returnPct).toFixed(1)}%</td>
        <td>${esc(t.result)}</td></tr>`).join("")
    : `<tr><td colspan="6" class="muted">No settled trades yet this season. The first ones land after the next live window.</td></tr>`);
}

async function refresh() {
  const [results, watch] = await Promise.all([loadResults(), loadWatch()]);
  renderResults(results);
  set("watch-badge", levelBadge(watch));
}

refresh();
setInterval(refresh, 30_000);

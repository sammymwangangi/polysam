import { applyLinks, curveSvg, eatClock, esc, getJson, levelBadge, loadResults, loadWatch, tradeLine } from "./common.js";

/*
 * SAMMY Terminal (read-only). Sources:
 *   /api/markets                         current Up/Down markets + price to beat (our site server, cached)
 *   wss://ws-live-data.polymarket.com    live Chainlink 60 s average (the settlement price) + Binance spot
 *   https://clob.polymarket.com/books    order books for the Up and Down tokens (one batch request every 3 s)
 */

const COINS = {
  btc: { label: "BTC", name: "Bitcoin", color: "#f7931a" },
  eth: { label: "ETH", name: "Ethereum", color: "#8c9eff" },
  sol: { label: "SOL", name: "Solana", color: "#14f195" },
  xrp: { label: "XRP", name: "XRP", color: "#cbd5e1" },
  doge: { label: "DOGE", name: "Dogecoin", color: "#c2a633" },
  bnb: { label: "BNB", name: "BNB", color: "#f0b90b" },
};
const SAMMY_MARKET = "eth-5";

const $ = (id) => document.getElementById(id);
const store = { get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } } };

const state = {
  markets: [],          // from /api/markets
  coins: store.get("term.coins", "all"),
  windows: store.get("term.windows", "both"),
  prices: {},           // coin -> { twap, twapAt, chain, spot }
  books: {},            // token -> { ask, bid, askUsd1c }
  lastTickAt: 0, latencyMs: null,
};

// ---------- formatting ----------

/** Dollar price; decimals follow `ref` (the coin's own price), so a distance uses the same precision. */
function fmtPrice(v, ref = v) {
  if (v == null || !Number.isFinite(v)) return "–";
  const d = ref >= 1000 ? 2 : ref >= 10 ? 3 : ref >= 1 ? 4 : 5;
  return "$" + v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}
const cents = (p) => (p == null ? "–" : `${Math.round(p * 100)}¢`);
const mmss = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };

// ---------- filters ----------

function renderFilters() {
  const coinChips = ["all", ...Object.keys(COINS)].map((c) => `<button class="chip ${state.coins === c ? "on" : ""}" data-coin="${c}">${c === "all" ? "ALL" : COINS[c].label}</button>`);
  $("coins").innerHTML = coinChips.join("");
  $("windows").innerHTML = [["5", "5 MIN"], ["15", "15 MIN"], ["both", "BOTH"]].map(([v, l]) => `<button class="chip ${state.windows === v ? "on" : ""}" data-win="${v}">${l}</button>`).join("");
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-coin], button[data-win]");
  if (!b) return;
  if (b.dataset.coin) { state.coins = b.dataset.coin; store.set("term.coins", state.coins); }
  if (b.dataset.win) { state.windows = b.dataset.win; store.set("term.windows", state.windows); }
  renderFilters();
  buildGrid();
});

// ---------- markets ----------

/** The live market per coin and window: started, not yet ended. */
function currentMarkets() {
  const now = Date.now();
  const out = state.markets.filter((m) => m.startMs <= now && now < m.endMs)
    .filter((m) => state.coins === "all" || m.coin === state.coins)
    .filter((m) => state.windows === "both" || String(m.minutes) === state.windows);
  const order = Object.keys(COINS);
  return out.sort((a, b) => {
    const sa = `${a.coin}-${a.minutes}` === SAMMY_MARKET ? -1 : 0, sb = `${b.coin}-${b.minutes}` === SAMMY_MARKET ? -1 : 0;
    return sa - sb || a.minutes - b.minutes || order.indexOf(a.coin) - order.indexOf(b.coin);
  });
}

let gridKey = "";
function buildGrid() {
  const list = currentMarkets();
  const key = list.map((m) => m.slug).join("|");
  if (key === gridKey && $("grid").children.length) return;
  gridKey = key;
  if (!list.length) { $("grid").innerHTML = `<div class="card mcard"><div class="empty">${state.markets.length ? "No market matches this filter right now." : "Waiting for markets…"}</div></div>`; return; }
  $("grid").innerHTML = list.map((m) => {
    const c = COINS[m.coin] ?? { label: m.coin.toUpperCase(), name: m.coin, color: "#94a3b8" };
    const id = `${m.coin}-${m.minutes}`;
    return `<div class="card mcard ${id === SAMMY_MARKET ? "sammy" : ""}" id="m-${id}" data-slug="${esc(m.slug)}">
      <div class="mhead">
        <div class="coin" style="color:${c.color}">${c.label}</div>
        <div><div class="mtitle">${c.name} Up or Down</div><div class="mwin">${eatClock(m.startMs)}–${eatClock(m.endMs)} EAT · ${m.minutes} min</div></div>
        ${id === SAMMY_MARKET ? `<span class="pill pill-gold" title="The market SAMMY trades">SAMMY</span>` : `<span class="pill">${m.minutes}m</span>`}
      </div>
      <div class="cd"><div><div class="cd-k">TIME LEFT</div><div class="cd-v" data-f="cd">--:--</div></div><div style="text-align:right"><div class="cd-k">LEADING</div><div class="cd-v" style="font-size:20px" data-f="lead">–</div></div></div>
      <div class="bar"><i data-f="bar"></i></div>
      <div class="prices">
        <div class="pbox"><div class="k">Price to beat</div><div class="v" data-f="ptb">–</div></div>
        <div class="pbox"><div class="k">Now · 60s avg</div><div class="v" data-f="now">–</div></div>
      </div>
      <div class="lead-line"><span class="muted">Distance</span><span data-f="dist">–</span></div>
      <div class="odds">
        <div class="odd up" data-f="oup"><div class="k win">▲ UP</div><div class="v" data-f="aup">–</div><div class="d" data-f="dup" title="Dollars for sale within 1¢ of the best price">– for sale</div></div>
        <div class="odd down" data-f="odown"><div class="k loss">▼ DOWN</div><div class="v" data-f="adown">–</div><div class="d" data-f="ddown" title="Dollars for sale within 1¢ of the best price">– for sale</div></div>
      </div>
      <div class="mfoot"><span data-f="spot">Binance –</span><a class="btn btn-sm mbtn" href="${esc(m.url)}" target="_blank" rel="noopener">Polymarket ↗</a></div>
    </div>`;
  }).join("");
}

function updateCards() {
  const now = Date.now();
  for (const m of currentMarkets()) {
    const el = $(`m-${m.coin}-${m.minutes}`);
    if (!el || el.dataset.slug !== m.slug) { buildGrid(); return; }
    const f = (name) => el.querySelector(`[data-f="${name}"]`);
    const left = m.endMs - now, total = m.endMs - m.startMs;
    f("cd").textContent = mmss(left);
    f("cd").className = `cd-v ${left < 60_000 ? "gold" : ""}`;
    f("bar").style.width = `${Math.min(100, ((total - left) / total) * 100).toFixed(1)}%`;

    const p = state.prices[m.coin] ?? {};
    const live = p.twap ?? p.chain;
    f("ptb").textContent = m.priceToBeat != null ? fmtPrice(m.priceToBeat) : "waiting…";
    f("now").textContent = fmtPrice(live);
    f("spot").textContent = `Binance ${fmtPrice(p.spot)}`;
    let leading = null;
    if (live != null && m.priceToBeat != null) {
      const d = live - m.priceToBeat, pct = (d / m.priceToBeat) * 100;
      leading = d >= 0 ? "up" : "down"; // Up wins on "equal or higher"
      f("dist").innerHTML = `<span class="${leading === "up" ? "win" : "loss"}">${d >= 0 ? "+" : "−"}${fmtPrice(Math.abs(d), m.priceToBeat).slice(1)} · ${d >= 0 ? "+" : "−"}${Math.abs(pct).toFixed(3)}%</span>`;
      f("lead").innerHTML = `<span class="${leading === "up" ? "win" : "loss"}">${leading === "up" ? "▲ UP" : "▼ DOWN"}</span>`;
    } else {
      f("dist").textContent = "–";
      f("lead").textContent = "–";
    }
    for (const [side, token] of [["up", m.upToken], ["down", m.downToken]]) {
      const b = state.books[token];
      f(`a${side}`).textContent = b ? cents(b.ask) : "–";
      f(`d${side}`).textContent = b ? `$${Math.round(b.askUsd1c).toLocaleString("en-US")} for sale` : "– for sale";
      f(`o${side}`).className = `odd ${side} ${leading === side ? `lead-${side}` : ""}`;
    }
  }
}

async function refreshMarkets() {
  const j = await getJson("/api/markets");
  if (j?.markets) { state.markets = j.markets; buildGrid(); }
}

// ---------- live prices (Polymarket price stream) ----------

let ws, wsRetry = 0, pingTimer;
function connectPrices() {
  try { ws = new WebSocket("wss://ws-live-data.polymarket.com"); } catch { return scheduleReconnect(); }
  ws.onopen = () => {
    wsRetry = 0;
    ws.send(JSON.stringify({ action: "subscribe", subscriptions: [
      { topic: "crypto_prices_twap_sixty", type: "update" },
      { topic: "crypto_prices_chainlink", type: "*" },
      { topic: "crypto_prices", type: "update" },
    ] }));
    clearInterval(pingTimer);
    pingTimer = setInterval(() => { if (ws.readyState === 1) ws.send("PING"); }, 5_000);
  };
  ws.onmessage = (ev) => {
    if (ev.data === "PONG") return;
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    const p = msg?.payload, v = Number(p?.value);
    if (!p?.symbol || !Number.isFinite(v)) return;
    const sym = String(p.symbol).toLowerCase();
    const coin = sym.replace("/usd", "").replace(/usdt$/, "");
    if (!COINS[coin]) return;
    const row = (state.prices[coin] ??= {});
    if (msg.topic === "crypto_prices_twap_sixty") row.twap = v;
    else if (msg.topic === "crypto_prices_chainlink") row.chain = v;
    else if (msg.topic === "crypto_prices" && sym.endsWith("usdt")) row.spot = v;
    state.lastTickAt = Date.now();
    if (Number.isFinite(msg.timestamp)) state.latencyMs = Math.max(0, Date.now() - msg.timestamp);
  };
  ws.onclose = () => { clearInterval(pingTimer); scheduleReconnect(); };
  ws.onerror = () => { try { ws.close(); } catch { /* closed */ } };
}
function scheduleReconnect() {
  wsRetry++;
  setTimeout(connectPrices, Math.min(15_000, 1_000 * 2 ** Math.min(wsRetry, 4)));
}

// ---------- order books (one batch request) ----------

async function refreshBooks() {
  const tokens = currentMarkets().flatMap((m) => [m.upToken, m.downToken]);
  if (!tokens.length || document.hidden) return;
  try {
    const r = await fetch("https://clob.polymarket.com/books", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(tokens.map((token_id) => ({ token_id }))),
    });
    if (!r.ok) return;
    for (const b of await r.json()) {
      const asks = (b.asks ?? []).map((l) => ({ p: Number(l.price), s: Number(l.size) })).filter((l) => l.p > 0 && l.s > 0);
      const bids = (b.bids ?? []).map((l) => ({ p: Number(l.price), s: Number(l.size) })).filter((l) => l.p > 0 && l.s > 0);
      const ask = asks.length ? Math.min(...asks.map((l) => l.p)) : null;
      const bid = bids.length ? Math.max(...bids.map((l) => l.p)) : null;
      const askUsd1c = ask == null ? 0 : asks.filter((l) => l.p <= ask + 0.01 + 1e-9).reduce((s, l) => s + l.p * l.s, 0);
      state.books[b.asset_id] = { ask, bid, askUsd1c };
    }
  } catch { /* network blip: keep the last book */ }
}

// ---------- side panels ----------

async function refreshSide() {
  const [results, watch] = await Promise.all([loadResults(), loadWatch()]);
  applyLinks(results);
  $("watch-badge").innerHTML = levelBadge(watch);
  $("watch-badge-2").innerHTML = watch?.enabled ? levelBadge(watch) : "";
  if (watch?.enabled) {
    $("watch-text").textContent = watch.level === "GREEN" ? "Calm: no warning signs from prices, the calendar or the news." : watch.level === "AMBER" ? "Caution: something out there can move prices fast." : "Danger: sharp moves are likely right now.";
    $("watch-reasons").innerHTML = (watch.reasons ?? []).slice(0, 5).map((r) => `<div class="reason">${esc(r.text)}</div>`).join("");
    $("events").innerHTML = (watch.events ?? []).length
      ? watch.events.slice(0, 6).map((e) => `<div class="event"><span class="t">${esc(e.when)}</span><span>${esc(e.title)}${e.active ? ` <span class="pill pill-gold">now</span>` : ""}</span></div>`).join("")
      : `<div class="empty">No high-impact events listed.</div>`;
    if (watch.brief) {
      const risk = watch.brief.risk;
      $("brief-risk").textContent = `${risk} risk`;
      $("brief-risk").className = `pill ${risk === "high" ? "level-RED" : risk === "medium" ? "level-AMBER" : "level-GREEN"}`;
      $("brief-title").textContent = watch.brief.title;
      $("brief-summary").textContent = watch.brief.summary;
      $("brief-summary").className = "";
    }
  }
  if (results) {
    const s = results.stats;
    $("season-name").textContent = results.season;
    $("s-record").innerHTML = s.trades ? `${s.wins}W <span class="muted">${s.losses}L</span>` : "0W 0L";
    $("s-result").innerHTML = s.trades ? `<span class="${s.resultValue >= 0 ? "win" : "loss"}">${esc(s.result)}</span>` : "–";
    $("s-curve").innerHTML = curveSvg(results.curve, 300, 70);
    $("s-last").innerHTML = results.trades.slice(0, 3).map((t) => `<div class="mini-trade"><span>${tradeLine(t)}</span></div>`).join("") || `<div class="empty">First trades settle in the next live window.</div>`;
  }
}

// ---------- status + loop ----------

function updateStatus() {
  $("clock").textContent = `${eatClock(Date.now(), true)} EAT`;
  const fresh = Date.now() - state.lastTickAt < 5_000;
  $("live-dot").className = fresh ? "dot" : "dot dot-off";
  $("live-text").textContent = fresh ? (state.latencyMs >= 10 && state.latencyMs < 5_000 ? `LIVE · ${state.latencyMs}ms` : "LIVE") : "connecting…";
}

renderFilters();
connectPrices();
await refreshMarkets();
refreshBooks();
refreshSide();
setInterval(() => { updateCards(); updateStatus(); }, 250);
setInterval(refreshMarkets, 5_000);
setInterval(refreshBooks, 3_000);
setInterval(refreshSide, 30_000);

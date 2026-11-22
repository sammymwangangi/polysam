"""Read-only research of jjavi's public Polymarket record. No wallet/auth imports.

Usage: python scripts/study-jjavi.py fetch|inspect|analyze
Raw responses are cached under data/jjavi-study; delete a cache only to refresh it.
"""
from __future__ import annotations

import collections
import concurrent.futures
import csv
import datetime as dt
import hashlib
import json
import math
import pathlib
import re
import statistics
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = ROOT / "data" / "jjavi-study"
RAW = OUT / "raw"
WALLET = "0x6ff2cb14da8be7eb57541d250a0196c5f295f140"
BASE = "https://data-api.polymarket.com"
LOCK = threading.Lock()


def log(*args):
    with LOCK:
        print(*args, flush=True)


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")


def get_json(url):
    for attempt in range(6):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "SAMMY-public-wallet-research/1.0"})
            with urllib.request.urlopen(req, timeout=60) as response:
                return json.load(response)
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", "replace")
            if exc.code not in (429, 500, 502, 503, 504) or attempt == 5:
                raise RuntimeError(f"HTTP {exc.code}: {url}: {body[:700]}") from exc
            delay = min(30, max(float(exc.headers.get("Retry-After", 0)), 2 ** attempt))
            log("retry", exc.code, delay, url.split("?")[0])
            time.sleep(delay)
        except (TimeoutError, urllib.error.URLError) as exc:
            if attempt == 5:
                raise
            log("retry", type(exc).__name__, str(exc)[:100])
            time.sleep(min(20, 2 ** attempt))
    raise RuntimeError("request exhausted")


def singleton(name, path, params):
    dest = RAW / f"{name}.json"
    if dest.exists():
        return json.loads(dest.read_text(encoding="utf-8"))
    url = BASE + path + "?" + urllib.parse.urlencode(params)
    body = get_json(url)
    save(dest, {"fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(), "url": url, "response": body})
    log(name, "saved")
    return body


def paginate(name, path, params):
    rows, pages, seen_cursors = [], [], set()
    cursor = None
    for page in range(1, 2001):
        query = {**params, "limit": 1000}
        if cursor:
            query["cursor"] = cursor
        url = BASE + path + "?" + urllib.parse.urlencode(query)
        dest = RAW / name / f"{page:05d}.json"
        if dest.exists():
            record = json.loads(dest.read_text(encoding="utf-8"))
            if record["url"] != url:
                raise RuntimeError(f"Cache URL mismatch: {dest}")
        else:
            body = get_json(url)
            record = {"fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(), "url": url, "response": body}
            save(dest, record)
        body = record["response"]
        if not isinstance(body.get("data"), list) or "pagination" not in body:
            raise RuntimeError(f"Unexpected page schema: {name}: {str(body)[:400]}")
        items, pagination = body["data"], body["pagination"]
        rows.extend(items)
        pages.append({"page": page, "rows": len(items), "fetched_at": record["fetched_at"], "sha256": hashlib.sha256(dest.read_bytes()).hexdigest()})
        log(name, "page", page, "rows", len(items), "total", len(rows), "more", pagination.get("has_more"))
        cursor = pagination.get("next_cursor")
        if not cursor:
            if pagination.get("has_more"):
                raise RuntimeError(f"{name}: has_more without cursor")
            break
        if cursor in seen_cursors:
            raise RuntimeError(f"{name}: repeated cursor")
        seen_cursors.add(cursor)
        time.sleep(0.15)
    else:
        raise RuntimeError(f"{name}: safety page limit reached; history incomplete")
    save(OUT / f"{name}.json", rows)
    result = {"name": name, "path": path, "params": params, "rows": len(rows), "pages": pages, "exhausted": True}
    save(OUT / f"{name}-coverage.json", result)
    return result


def fetch():
    RAW.mkdir(parents=True, exist_ok=True)
    cutoff_path = OUT / "snapshot.json"
    if not cutoff_path.exists():
        save(cutoff_path, {"wallet": WALLET, "cutoff": int(time.time()), "created_at": dt.datetime.now(dt.timezone.utc).isoformat()})
    snapshot = json.loads(cutoff_path.read_text(encoding="utf-8"))
    common = {"user": WALLET}
    feeds = {**common, "start": 1, "end": snapshot["cutoff"]}
    jobs = [
        ("activity", "/v2/activity", {**feeds, "sort_direction": "ASC", "exclude_deposits_withdrawals": "false"}),
        ("trades", "/v2/trades", {**feeds, "taker_only": "false"}),
        ("closed", "/v2/positions", {**common, "status": "CLOSED", "sort_by": "TIMESTAMP", "sort_direction": "ASC"}),
        ("open", "/v2/positions", {**common, "status": "OPEN", "include_archived": "true", "filter_amount": 0, "sort_by": "TIMESTAMP", "sort_direction": "ASC"}),
        ("lost", "/v2/positions", {**common, "status": "REDEEMABLE_LOST", "include_archived": "true", "filter_amount": 0, "sort_by": "TIMESTAMP", "sort_direction": "ASC"}),
    ]
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        futures = [pool.submit(paginate, *job) for job in jobs]
        results = [future.result() for future in futures]
    save(OUT / "coverage.json", results)
    for name, path, params in [
        ("stats", "/v2/user-stats", common),
        ("pnl", "/v2/user-pnl", {**common, "interval": "all", "fidelity": "1d"}),
        ("value", "/v2/value", common),
        ("volume", "/v2/user-volume", common),
        ("leaderboard", "/v2/leaderboard", {**common, "category": "overall", "time_period": "all", "order_by": "PNL", "limit": 10}),
    ]:
        singleton(name, path, params)
    log("FETCH COMPLETE", json.dumps({r["name"]: r["rows"] for r in results}))


def inspect():
    for name in ["activity", "trades", "closed", "open", "lost"]:
        rows = json.loads((OUT / f"{name}.json").read_text(encoding="utf-8"))
        log(name, "count", len(rows), "first", json.dumps(rows[:1]), "last", json.dumps(rows[-1:]))
    for name in ["stats", "pnl", "value", "volume", "leaderboard"]:
        record = json.loads((RAW / f"{name}.json").read_text(encoding="utf-8"))["response"]
        data = record.get("data")
        if name == "pnl" and isinstance(data, dict):
            data = {**data, "points": data.get("points", [])[-3:]}
        log(name, json.dumps(data))


def load(name):
    return json.loads((OUT / f"{name}.json").read_text(encoding="utf-8"))


def utc(ts):
    return dt.datetime.fromtimestamp(ts, dt.timezone.utc).isoformat() if ts else ""


def number(x):
    return float(x or 0)


def quantiles(values):
    xs = sorted(values)
    def q(p):
        if not xs:
            return None
        i = (len(xs) - 1) * p
        lo, hi = math.floor(i), math.ceil(i)
        return xs[lo] + (xs[hi] - xs[lo]) * (i - lo)
    return {"n": len(xs), "min": q(0), "p25": q(.25), "median": q(.5), "p75": q(.75), "p90": q(.9), "max": q(1)}


def write_csv(name, rows):
    if not rows:
        return
    with (OUT / name).open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)


def classify(title):
    title = title.replace("\u00c2\u00b0", "\u00b0")
    m = re.search(r"(?:highest|lowest) temperature in (.+?) be ", title, re.I)
    if m:
        return ("daily high" if "highest" in title.lower() else "daily low"), m[1]
    if re.search(r"rain|precipitation|snow|hottest|temperature|hurricane|weather", title, re.I):
        return "other weather", "Other weather"
    return "other", "Other"


def performance(rows):
    ps = [number(x["pnl"]) for x in rows]
    wins = [x for x in ps if x > .000001]
    losses = [x for x in ps if x < -.000001]
    return {"n": len(rows), "wins": len(wins), "losses": len(losses), "flat": len(ps) - len(wins) - len(losses),
            "win_rate": len(wins) / len(ps) if ps else None, "pnl": sum(ps),
            "gross_wins": sum(wins), "gross_losses": sum(losses),
            "average_win": statistics.mean(wins) if wins else None,
            "average_loss": statistics.mean(losses) if losses else None,
            "profit_factor": sum(wins) / -sum(losses) if losses else None,
            "buy_cash": sum(number(x.get("buy_cash")) for x in rows),
            "sell_cash": sum(number(x.get("sell_cash")) for x in rows)}


def analyze():
    activity, trades, closed, opened, lost, takers = [load(x) for x in ["activity", "trades", "closed", "open", "lost", "takers"]]
    stats = json.loads((RAW / "stats.json").read_text(encoding="utf-8"))["response"]["data"]
    curve = json.loads((RAW / "pnl.json").read_text(encoding="utf-8"))["response"]["data"]["points"]
    positions = {}
    overlapping_positions = []
    for p in closed + opened:
        key = p["token_id"]
        if key in positions:
            previous = positions[key]
            if abs(number(previous["total_pnl"]) - number(p["total_pnl"])) > .001:
                raise RuntimeError(f"Conflicting open/closed PnL for token {key}")
            overlapping_positions.append({"token_id": key, "pnl": p["total_pnl"]})
            # Dust positions can appear CLOSED as well as REDEEMABLE. Same lifetime economics;
            # retain the OPEN row so residual basis is explicit, and count the token once.
        positions[key] = p
    # The extra lost walk is a coverage check, NOT another set to add to OPEN.
    assert {p["token_id"] for p in lost}.issubset(positions)
    assert all(p["proxy_wallet"].lower() == WALLET for p in positions.values())
    assert all(abs(number(p["total_pnl"]) - number(p["realized_pnl"]) - number(p["unrealized_pnl"])) < .001 for p in positions.values())
    groups = collections.defaultdict(list)
    for a in activity:
        if a["token_id"]:
            groups[a["token_id"]].append(a)
    rows = []
    for token, p in positions.items():
        aa = groups[token]
        buys = [x for x in aa if x["type"] == "TRADE" and x["side"] == "BUY"]
        sells = [x for x in aa if x["type"] == "TRADE" and x["side"] == "SELL"]
        redeems = [x for x in aa if x["type"] == "REDEEM"]
        bqty = sum(number(x["size"]) for x in buys)
        bprincipal = sum(number(x["size"]) * number(x["price"]) for x in buys)
        bamount = sum(number(x["usdc_size"]) for x in buys)
        sqty = sum(number(x["size"]) for x in sells)
        samount = sum(number(x["usdc_size"]) for x in sells)
        ramount = sum(number(x["usdc_size"]) for x in redeems)
        kind, city = classify(p["title"])
        first_buy = min((x["timestamp"] for x in buys), default=0)
        end = p["end_date"]
        row = {"token_id": token, "condition_id": p["condition_id"], "title": p["title"].replace("\u00c2\u00b0", "\u00b0"),
               "event_slug": p["event_slug"], "slug": p["slug"], "end_date": end, "kind": kind, "city": city,
               "outcome": p["outcome"], "status": p["status"], "current_size": p["current_size"], "current_price": p["current_price"],
               "pnl": number(p["total_pnl"]), "realized_pnl": number(p["realized_pnl"]), "unrealized_pnl": number(p["unrealized_pnl"]),
               "lifetime_shares": p["total_size"], "api_avg_price": p["avg_price"], "entry_fees_disclosed": p["entry_fees_usdc"],
               "buy_fills": len(buys), "sell_fills": len(sells), "buy_shares": bqty, "sell_shares": sqty,
               "weighted_buy_price": bprincipal / bqty if bqty else None,
               "first_buy_price": buys[0]["price"] if buys else None,
               "buy_cash": bamount, "buy_principal": bprincipal, "sell_cash": samount, "redeem_cash": ramount,
               "cash_reconstruction_pnl": samount + ramount - bamount + number(p["current_value"]),
               "cash_vs_position_pnl": samount + ramount - bamount + number(p["current_value"]) - number(p["total_pnl"]),
               "first_buy_at": utc(first_buy), "last_event_at": utc(p["last_event_at"]),
               "first_entry_at_api": utc(p["first_entry_at"]),
               "economic_position": bool(buys or number(p["total_size"]) or abs(number(p["total_pnl"])) > .000001)}
        row["event_key"] = f"{kind}|{city}|{end}" if kind in ("daily high", "daily low") else p["event_slug"]
        if first_buy and end != "1970-01-01" and kind in ("daily high", "daily low"):
            row["utc_calendar_days_before_target"] = (dt.date.fromisoformat(end) - dt.datetime.fromtimestamp(first_buy, dt.timezone.utc).date()).days
        else:
            row["utc_calendar_days_before_target"] = None
        rows.append(row)
    economic = [x for x in rows if x["economic_position"]]
    events = collections.defaultdict(list)
    for p in economic:
        events[p["event_key"]].append(p)
    event_rows = []
    for key, ps in events.items():
        event_rows.append({"event": key, "city": ps[0]["city"], "kind": ps[0]["kind"], "end_date": ps[0]["end_date"],
                           "positions": len(ps), "yes_positions": sum(p["outcome"].lower() == "yes" for p in ps),
                           "no_positions": sum(p["outcome"].lower() == "no" for p in ps),
                           "buy_cash": sum(p["buy_cash"] for p in ps), "sell_cash": sum(p["sell_cash"] for p in ps),
                           "pnl": sum(p["pnl"] for p in ps), "has_sell": any(p["sell_fills"] for p in ps),
                           "first_buy_at": min((p["first_buy_at"] for p in ps if p["first_buy_at"]), default="")})
    def by(field, source):
        keys = sorted(set(x[field] for x in source))
        return [{field: key, **performance([x for x in source if x[field] == key])} for key in keys]
    city_rows = by("city", event_rows)
    months = collections.defaultdict(list)
    for e in event_rows:
        months[e["end_date"][:7]].append(e)
    month_rows = [{"target_month": month, **performance(es)} for month, es in sorted(months.items())]
    bands = [("<1c", 0, .01), ("1-5c", .01, .05), ("5-10c", .05, .10), ("10-25c", .10, .25), ("25-50c", .25, .5), ("50-75c", .5, .75), ("75-90c", .75, .9), ("90-100c", .9, 1.00001)]
    band_rows = []
    for label, lo, hi in bands:
        ps = [p for p in economic if p["weighted_buy_price"] is not None and lo <= p["weighted_buy_price"] < hi]
        band_rows.append({"price_band": label, **performance(ps)})
    # A fill is not an order. Keep all source rows; identical-looking prints may be distinct log events.
    def signature(x):
        return tuple(x.get(k) for k in ["transaction_hash", "token_id", "side", "timestamp", "size", "price"])
    all_count = collections.Counter(signature(x) for x in trades)
    taker_count = collections.Counter(signature(x) for x in takers)
    taker_missing = sum((taker_count - all_count).values())
    role_rows = []
    for side in ["BUY", "SELL"]:
        aa = [x for x in trades if x["side"] == side]
        tt = [x for x in takers if x["side"] == side]
        role_rows.append({"side": side, "all_fills": len(aa), "taker_fills": len(tt), "taker_fraction": len(tt) / len(aa) if aa else None,
                          "all_principal": sum(x["price"] * x["size"] for x in aa), "taker_principal": sum(x["price"] * x["size"] for x in tt)})
    drawdowns = {}
    for field in ["position_pnl", "economic_pnl", "trade_pnl"]:
        peak, dd, peak_at, trough_at = 0, 0, "", ""
        for point in curve:
            value = point.get(field)
            if value is None:
                continue
            if value > peak:
                peak, peak_at = value, utc(point["timestamp"])
            if peak - value > dd:
                dd, trough_at = peak - value, utc(point["timestamp"])
                dd_peak_at = peak_at
        drawdowns[field] = {"daily_sample_max_drawdown": dd, "peak_at": locals().get("dd_peak_at", ""), "trough_at": trough_at}
    totals_by_type = [{"type": k, "rows": sum(x["type"] == k for x in activity), "cash": sum(number(x["usdc_size"]) for x in activity if x["type"] == k)} for k in sorted(set(x["type"] for x in activity))]
    trade_activity = [x for x in activity if x["type"] == "TRADE"]
    buying = [x for x in trade_activity if x["side"] == "BUY"]
    selling = [x for x in trade_activity if x["side"] == "SELL"]
    buysigns = collections.Counter(signature(x) for x in trade_activity)
    allsigns = collections.Counter(signature(x) for x in trades)
    unknown = [x for x in trade_activity if x["token_id"] not in positions]
    curve_month = collections.defaultdict(list)
    prior = 0
    for point in curve:
        if point["position_pnl"] is not None:
            val = point["position_pnl"]
            curve_month[utc(point["timestamp"])[:7]].append(val - prior)
            prior = val
    # Capital flow is collateral movement, not trading profit. Do not interpret gross deposits as a return denominator.
    collateral, min_collateral, max_collateral = 0, 0, 0
    flows = []
    for a in activity:
        if a["type"] in ("DEPOSIT", "WITHDRAWAL"):
            collateral += number(a["usdc_size"]) * (1 if a["type"] == "DEPOSIT" else -1)
            max_collateral = max(max_collateral, collateral)
            min_collateral = min(min_collateral, collateral)
            flows.append({"timestamp": utc(a["timestamp"]), "type": a["type"], "cash": a["usdc_size"], "net_contributions": collateral})
    s = {"wallet": WALLET, "snapshot": load("snapshot"), "coverage": {"trades": len(trades), "activity": len(activity), "conditions_in_trades": len(set(x["condition_id"] for x in trades)), "overlapping_open_closed_tokens": overlapping_positions,
             "raw_positions": len(rows), "economic_positions": len(economic), "zero_basis_nonbets": len(rows) - len(economic), "first_trade": utc(min(x["timestamp"] for x in trades)), "last_trade": utc(max(x["timestamp"] for x in trades)), "last_activity": utc(max(x["timestamp"] for x in activity)),
             "activity_trade_rows": len(trade_activity), "activity_minus_trades": sum((buysigns - allsigns).values()), "trades_minus_activity": sum((allsigns - buysigns).values()),
             "identical_trade_rows": len(trades) - len(set(json.dumps(x, sort_keys=True) for x in trades)), "unknown_position_trade_rows": len(unknown), "unknown_tokens": len(set(x["token_id"] for x in unknown)), "taker_not_in_all": taker_missing},
         "official_stats": stats, "last_curve_point": curve[-1], "positions": performance(economic), "events": performance(event_rows),
         "closed_only": performance([x for x in economic if x["status"] == "CLOSED"]),
         "zero_value_positions": performance([x for x in economic if x["status"] == "REDEEMABLE" and x["current_price"] == 0]),
         "api_pnl_vs_positions_delta": sum(x["pnl"] for x in rows) - stats["all_time_pnl"]["position_pnl"],
         "position_cash_reconstruction": {"pnl": sum(x["cash_reconstruction_pnl"] for x in economic), "difference": sum(x["cash_vs_position_pnl"] for x in economic), "large_mismatches": sum(abs(x["cash_vs_position_pnl"]) > .1 for x in economic)},
         "activity_totals": totals_by_type, "collateral_flows": flows, "max_net_contributed_collateral": max_collateral,
         "buy_fill_prices": quantiles([x["price"] for x in buying]), "buy_fill_cash": quantiles([x["usdc_size"] for x in buying]),
         "position_buy_cash": quantiles([x["buy_cash"] for x in economic if x["buy_cash"] > 0]), "event_buy_cash": quantiles([x["buy_cash"] for x in event_rows]),
         "positions_per_event": quantiles([x["positions"] for x in event_rows]),
         "buy_outcomes": dict(collections.Counter(x["outcome"] for x in buying)), "sell_outcomes": dict(collections.Counter(x["outcome"] for x in selling)),
         "positions_with_sales": sum(bool(x["sell_fills"]) for x in economic), "events_with_sales": sum(x["has_sell"] for x in event_rows),
         "roles": role_rows, "cities": sorted(city_rows, key=lambda x: x["pnl"], reverse=True), "months_by_target": month_rows,
         "months_by_chart_sampling_time": [{"month": k, "position_pnl_change": sum(v)} for k,v in sorted(curve_month.items())],
         "price_bands": band_rows, "kinds": by("kind", economic), "drawdown": drawdowns,
         "entry_date_leads_UTC": dict(collections.Counter(x["utc_calendar_days_before_target"] for x in economic if x["utc_calendar_days_before_target"] is not None)),
         "best_positions": sorted(economic, key=lambda x: x["pnl"], reverse=True)[:20], "worst_positions": sorted(economic, key=lambda x: x["pnl"])[:20],
         "best_events": sorted(event_rows, key=lambda x: x["pnl"], reverse=True)[:20], "worst_events": sorted(event_rows, key=lambda x: x["pnl"])[:20]}
    save(OUT / "summary.json", s)
    write_csv("positions.csv", rows)
    write_csv("events.csv", sorted(event_rows, key=lambda x: (x["end_date"], x["event"])))
    write_csv("cities.csv", s["cities"])
    write_csv("price-bands.csv", band_rows)
    write_csv("daily-pnl.csv", curve)
    write_csv("collateral-flows.csv", flows)
    write_csv("trades.csv", [{k:x.get(k) for k in ["timestamp","transaction_hash","condition_id","token_id","title","event_slug","outcome","side","price","size"]} for x in trades])
    log(json.dumps({k:v for k,v in s.items() if k not in ["best_positions","worst_positions","best_events","worst_events","official_stats","last_curve_point"]}, indent=2))


if __name__ == "__main__":
    {"fetch": fetch, "inspect": inspect, "analyze": analyze,
     "takers": lambda: paginate("takers", "/v2/trades", {"user": WALLET, "start": 1, "end": json.loads((OUT / "snapshot.json").read_text())["cutoff"], "taker_only": "true"})}[sys.argv[1]]()

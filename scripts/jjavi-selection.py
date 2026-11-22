"""Read-only second-stage research: entry selection and position management.

Uses the frozen first-stage snapshot. Does not import the trading app or secrets.
Usage: python scripts/jjavi-selection.py behavior|metadata|forecasts|report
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
import random
import re
import statistics
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'data' / 'jjavi-study'
OUT = ROOT / 'data' / 'jjavi-selection-study'
RAW = OUT / 'raw'
LOCK = threading.Lock()
UTC = dt.timezone.utc


def log(*args):
    with LOCK:
        print(*args, flush=True)


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')


def load(path):
    return json.loads(path.read_text(encoding='utf-8'))


def fetch(name, url, timeout=35):
    dest = RAW / (name + '.json')
    if dest.exists():
        result = load(dest)
        if result['url'] != url:
            raise RuntimeError('Cached URL mismatch: ' + name)
        return result['response']
    for attempt in range(3):
        try:
            request = urllib.request.Request(url, headers={'User-Agent': 'SAMMY-public-research/1.0'})
            with urllib.request.urlopen(request, timeout=timeout) as response:
                body = json.load(response)
            save(dest, {'url': url, 'fetched_at': dt.datetime.now(UTC).isoformat(), 'response': body})
            log('saved', name)
            return body
        except urllib.error.HTTPError as exc:
            message = exc.read().decode('utf-8', 'replace')
            if exc.code not in (429, 500, 502, 503, 504) or attempt == 2:
                save(dest.with_suffix('.error.json'), {'url': url, 'status': exc.code, 'error': message, 'at': dt.datetime.now(UTC).isoformat()})
                raise RuntimeError(f'{name}: HTTP {exc.code}: {message[:300]}') from exc
            time.sleep(min(30, max(float(exc.headers.get('Retry-After', 0)), 15 if exc.code==429 else 2 ** attempt)))
        except (TimeoutError, urllib.error.URLError):
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)
    raise RuntimeError('Failed ' + name)


def csv_write(name, rows):
    if not rows:
        return
    with (OUT / name).open('w', newline='', encoding='utf-8-sig') as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)


def quantile(values):
    xs = sorted(x for x in values if x is not None and math.isfinite(x))
    if not xs:
        return {'n': 0}
    def q(frac):
        i = frac * (len(xs) - 1)
        lo, hi = math.floor(i), math.ceil(i)
        return xs[lo] + (xs[hi] - xs[lo]) * (i - lo)
    return {'n': len(xs), 'p10': q(.1), 'p25': q(.25), 'median': q(.5), 'p75': q(.75), 'p90': q(.9), 'max': max(xs)}


def iso(ts):
    return dt.datetime.fromtimestamp(ts, UTC).isoformat() if ts else ''


def cluster(rows, gap=60, max_span=None):
    result = []
    for row in sorted(rows, key=lambda x: (x['timestamp'], x['transaction_hash'])):
        if not result or row['timestamp'] - result[-1][-1]['timestamp'] > gap or (max_span and row['timestamp']-result[-1][0]['timestamp']>max_span):
            result.append([])
        result[-1].append(row)
    return result


def cluster_summary(rows):
    buy = [x for x in rows if x['side'] == 'BUY']
    sell = [x for x in rows if x['side'] == 'SELL']
    bqty = sum(x['size'] for x in buy)
    sqty = sum(x['size'] for x in sell)
    return {'start': rows[0]['timestamp'], 'end': rows[-1]['timestamp'], 'rows': len(rows),
            'buy_cash': sum(x['usdc_size'] for x in buy), 'sell_cash': sum(x['usdc_size'] for x in sell),
            'buy_shares': bqty, 'sell_shares': sqty,
            'buy_price': sum(x['price'] * x['size'] for x in buy) / bqty if bqty else None,
            'sell_price': sum(x['price'] * x['size'] for x in sell) / sqty if sqty else None}


def input_data():
    with (SOURCE / 'positions.csv').open(encoding='utf-8-sig') as handle:
        positions = list(csv.DictReader(handle))
    trades = [x for x in load(SOURCE / 'activity.json') if x['type'] == 'TRADE']
    by_token = collections.defaultdict(list)
    for t in trades:
        by_token[t['token_id']].append(t)
    for rows in by_token.values():
        rows.sort(key=lambda x: (x['timestamp'], x['transaction_hash']))
    return positions, trades, by_token


def behavior():
    OUT.mkdir(parents=True, exist_ok=True)
    positions, trades, by_token = input_data()
    merges = {a['condition_id'] for a in load(SOURCE / 'activity.json') if a['type'] == 'MERGE'}
    results = []
    sale_sessions, purchase_sessions = [], []
    for p in positions:
        token = p['token_id']
        tt = by_token[token]
        buys = [t for t in tt if t['side'] == 'BUY']
        sells = [t for t in tt if t['side'] == 'SELL']
        bc = [cluster_summary(c) for c in cluster(buys, 60)]
        sc = [cluster_summary(c) for c in cluster(sells, 60)]
        # Exposed timestamps have second granularity. They do not reveal the within-second
        # chain log ordering. Exclude ambiguous BUY/SELL ties from WAC management inference.
        shared_seconds = set(t['timestamp'] for t in buys) & set(t['timestamp'] for t in sells)
        clean = abs(float(p['cash_vs_position_pnl'])) <= .1 and p['condition_id'] not in merges and not shared_seconds
        qty, cost, cumulative_buy, cumulative_sell, cumulative_buy_shares = 0., 0., 0., 0., 0.
        negative_inventory = False
        recovered_with_inventory = False
        sell_details = []
        for t in tt:
            if t['side'] == 'BUY':
                qty += t['size']
                cost += t['usdc_size']
                cumulative_buy += t['usdc_size']
                cumulative_buy_shares += t['size']
            else:
                prior_qty = qty
                avg_cost = cost / qty if qty > 1e-8 else None
                if t['size'] > qty + .05:
                    negative_inventory = True
                proceeds_per_share = t['usdc_size'] / t['size'] if t['size'] else None
                sell_details.append({'token_id': token, 'timestamp': t['timestamp'], 'price': t['price'],
                                     'shares': t['size'], 'cash': t['usdc_size'], 'inventory_before': prior_qty,
                                     'fraction_sold': t['size'] / prior_qty if prior_qty > 0 else None,
                                     'net_exit_to_wac': proceeds_per_share / avg_cost if avg_cost and proceeds_per_share else None})
                removed = min(t['size'], max(qty, 0))
                cost -= removed * (avg_cost or 0)
                qty -= t['size']
                cumulative_sell += t['usdc_size']
                if cumulative_sell >= cumulative_buy and qty >= max(5, .05*cumulative_buy_shares):
                    recovered_with_inventory = True
        clean = clean and not negative_inventory
        first_sell_ts = sells[0]['timestamp'] if sells else None
        buy_after_sell = any(t['timestamp'] > first_sell_ts for t in buys) if first_sell_ts else False
        first_big = next((c for c in bc if c['buy_cash'] >= 10), None)
        first_sale_cluster = sc[0] if sc else None
        before_sale = [t for t in tt if first_sale_cluster and t['timestamp'] < first_sale_cluster['start']]
        before_qty = sum(t['size'] * (1 if t['side'] == 'BUY' else -1) for t in before_sale)
        sold_first_fraction = first_sale_cluster['sell_shares'] / before_qty if before_qty > 0 else None
        first_cash = bc[0]['buy_cash'] if bc else 0
        later = bc[1:]
        initial_price = bc[0]['buy_price'] if bc else None
        later_cash_up = sum(c['buy_cash'] for c in later if initial_price is not None and c['buy_price'] > initial_price + .01)
        later_cash_down = sum(c['buy_cash'] for c in later if initial_price is not None and c['buy_price'] < initial_price - .01)
        row = {'token_id':token, 'title':p['title'], 'city':p['city'], 'kind':p['kind'], 'end_date':p['end_date'],
               'outcome':p['outcome'], 'event_key':p['event_key'], 'pnl':float(p['pnl']),
               'buy_cash':float(p['buy_cash']), 'buy_clusters_60s':len(bc), 'sell_clusters_60s':len(sc),
               'first_buy_at':iso(buys[0]['timestamp']) if buys else '', 'first_cluster_price':initial_price,
               'first_cluster_cash':first_cash, 'first_cluster_fraction_of_buys': first_cash / float(p['buy_cash']) if float(p['buy_cash']) else None,
               'later_buy_cash_at_higher_price':later_cash_up, 'later_buy_cash_at_lower_price':later_cash_down,
               'first_big_buy_at':iso(first_big['start']) if first_big else '', 'first_big_buy_price':first_big['buy_price'] if first_big else None,
               'first_sell_at':iso(first_sell_ts), 'first_sale_price':first_sale_cluster['sell_price'] if first_sale_cluster else None,
               'hours_to_first_sell':(first_sell_ts - buys[0]['timestamp'])/3600 if first_sell_ts and buys else None,
               'first_sale_fraction_of_inventory':sold_first_fraction,
               'first_exit_to_wac':sell_details[0]['net_exit_to_wac'] if sell_details else None,
               'first_exit_to_initial_price':first_sale_cluster['sell_price']/initial_price if first_sale_cluster and initial_price else None,
               'reentered_after_sale':buy_after_sell, 'recovered_cash_with_inventory':recovered_with_inventory,
               'clean_management_reconstruction':clean, 'same_second_buy_sell':bool(shared_seconds), 'negative_inventory':negative_inventory,
               'cash_pnl_difference':float(p['cash_vs_position_pnl'])}
        results.append(row)
        for c in bc:
            purchase_sessions.append({'token_id':token, 'city':p['city'], 'outcome':p['outcome'], 'title':p['title'], **c})
        for c in sc:
            sale_sessions.append({'token_id':token, 'city':p['city'], 'outcome':p['outcome'], 'title':p['title'], **c})
    clean = [p for p in results if p['clean_management_reconstruction']]
    clean_sellers = [p for p in clean if p['first_sell_at']]
    scaled = [p for p in results if p['buy_clusters_60s'] > 1]
    cheap_start = [p for p in results if p['first_cluster_price'] is not None and p['first_cluster_price'] < .05]
    def group(key, rows):
        gg = collections.defaultdict(list)
        for p in rows:
            gg[p[key]].append(p)
        return [{'group':str(k),'positions':len(ps),'pnl':sum(p['pnl'] for p in ps),'buy_cash':sum(p['buy_cash'] for p in ps),
                 'with_sales':sum(bool(p['first_sell_at']) for p in ps)} for k,ps in sorted(gg.items(), key=lambda x:str(x[0]))]
    case_ids = [('London','daily high','2026-06-23'),('Munich','daily high','2026-08-06'),
                ('London','daily high','2026-08-13'),('Paris','daily high','2026-08-18'),
                ('Milan','daily high','2026-08-14')]
    case_rows = []
    for city,kind,date in case_ids:
        ps = [p for p in results if (p['city'],p['kind'],p['end_date']) == (city,kind,date)]
        toks = {p['token_id'] for p in ps}
        timeline = []
        for tok in toks:
            for cs in cluster(by_token[tok], 60):
                first = cs[0]
                timeline.append({'token_id':tok, 'title':first['title'].replace('\u00c2\u00b0','\u00b0'), 'outcome':first['outcome'], **cluster_summary(cs)})
        timeline.sort(key=lambda x:x['start'])
        case_rows.append({'city':city,'kind':kind,'target_date':date,'positions':ps,'timeline':timeline,
                          'pnl':sum(p['pnl'] for p in ps),'buy_cash':sum(p['buy_cash'] for p in ps)})
    for p in results:
        p['entry_month'] = p['first_buy_at'][:7]
    role_takers = load(SOURCE/'takers.json')
    signature = lambda t: tuple(t.get(k) for k in ['transaction_hash','token_id','side','timestamp','size','price'])
    taker_keys = collections.Counter(signature(x) for x in role_takers)
    # Use all-roles trade feed for exact signatures; activity may expose two extra tiny prints.
    role_groups = collections.defaultdict(lambda: {'fills':0,'taker_fills':0,'principal':0.,'taker_principal':0.})
    for t in load(SOURCE/'trades.json'):
        key = (dt.datetime.fromtimestamp(t['timestamp'],UTC).strftime('%Y-%m'), t['side'])
        g = role_groups[key]
        g['fills'] += 1
        g['principal'] += t['price']*t['size']
        sig = signature(t)
        if taker_keys[sig]:
            g['taker_fills'] += 1
            g['taker_principal'] += t['price']*t['size']
            taker_keys[sig] -= 1
    stats = {'all_positions':len(results),'clean_management_positions':len(clean),'clean_sellers':len(clean_sellers),
             'excluded_reconstruction':len(results)-len(clean),'positions_with_multiple_buy_clusters':len(scaled),
             'buy_clusters_per_position':quantile([p['buy_clusters_60s'] for p in results]),
             'first_cluster_fraction_of_total_purchases':quantile([p['first_cluster_fraction_of_buys'] for p in results]),
             'cheap_initial_positions':len(cheap_start), 'cheap_start_later_higher_cash':sum(p['later_buy_cash_at_higher_price'] for p in cheap_start),
             'all_later_higher_cash':sum(p['later_buy_cash_at_higher_price'] for p in results),
             'all_later_lower_cash':sum(p['later_buy_cash_at_lower_price'] for p in results),
             'clean_first_sell_delay_hours':quantile([p['hours_to_first_sell'] for p in clean_sellers]),
             'clean_first_exit_to_wac':quantile([p['first_exit_to_wac'] for p in clean_sellers]),
             'clean_first_sale_fraction':quantile([p['first_sale_fraction_of_inventory'] for p in clean_sellers]),
             'clean_first_exit_below_cost':sum(p['first_exit_to_wac'] is not None and p['first_exit_to_wac']<.99 for p in clean_sellers),
             'clean_first_exit_roughly_double':sum(p['first_exit_to_wac'] is not None and 1.8<=p['first_exit_to_wac']<=2.2 for p in clean_sellers),
             'clean_first_exit_at_least_double':sum(p['first_exit_to_wac'] is not None and p['first_exit_to_wac']>=2 for p in clean_sellers),
             'clean_reentries_after_sale':sum(p['reentered_after_sale'] for p in clean_sellers),
             'clean_cash_recovered_with_inventory':sum(p['recovered_cash_with_inventory'] for p in clean),
             'clean_first_sale_partial':sum(p['first_sale_fraction_of_inventory'] is not None and p['first_sale_fraction_of_inventory']<.95 for p in clean_sellers),
             'entry_months':group('entry_month',results), 'roles_by_month':[{'month':k[0],'side':k[1],**v} for k,v in sorted(role_groups.items())],
             'cases':case_rows}
    save(OUT/'behavior.json',stats)
    csv_write('position-management.csv',results)
    csv_write('purchase-clusters.csv',purchase_sessions)
    csv_write('sale-clusters.csv',sale_sessions)
    log(json.dumps({k:v for k,v in stats.items() if k!='cases'},indent=2))


def metadata():
    OUT.mkdir(parents=True, exist_ok=True)
    positions, trades, by_token = input_data()
    native = {p['token_id']:p for p in load(SOURCE/'closed.json')+load(SOURCE/'open.json')}
    # A fixed, chronological sample, chosen WITHOUT using P&L: for each major city/month,
    # take the first and middle eligible daily-high event, where the first BUY cluster is >=$10.
    event_positions = collections.defaultdict(list)
    for p in positions:
        if p['kind']=='daily high':
            event_positions[p['event_key']].append(p)
    eligible = collections.defaultdict(list)
    for key,ps in event_positions.items():
        if ps[0]['city'] not in ('London','Paris','Munich'):
            continue
        tt = sorted([t for p in ps for t in by_token[p['token_id']] if t['side']=='BUY'],key=lambda x:x['timestamp'])
        cc = cluster(tt,300,max_span=300)
        first = next((c for c in cc if sum(t['usdc_size'] for t in c)>=10),None)
        if not first:
            continue
        event_id = native[ps[0]['token_id']]['event_id']
        eligible[(ps[0]['city'],ps[0]['end_date'][:7])].append({'event_key':key,'city':ps[0]['city'],'date':ps[0]['end_date'],
               'event_id':event_id,'event_slug':ps[0]['event_slug'],'first_meaningful_cluster_at':first[0]['timestamp'],
               'first_meaningful_cluster_cash':sum(t['usdc_size'] for t in first),'first_cluster_tokens':list(set(t['token_id'] for t in first))})
    cohort=[]
    for (city,month),es in sorted(eligible.items()):
        if month not in ('2026-06','2026-07','2026-08'):
            continue
        es.sort(key=lambda x:x['date'])
        for i in sorted({0,len(es)//2}):
            cohort.append({**es[i],'selection_reason':'first/middle chronological eligible city-month; P&L not used'})
    cases = load(OUT/'behavior.json')['cases']
    for c in cases:
        ps = event_positions.get(f"{c['kind']}|{c['city']}|{c['target_date']}",[])
        if not ps:
            continue
        event_id=native[ps[0]['token_id']]['event_id']
        if event_id not in {x['event_id'] for x in cohort}:
            tt=sorted([t for p in ps for t in by_token[p['token_id']] if t['side']=='BUY'],key=lambda x:x['timestamp'])
            first=next((c for c in cluster(tt,300,max_span=300) if sum(t['usdc_size'] for t in c)>=10),tt[:1])
            cohort.append({'event_key':ps[0]['event_key'],'city':ps[0]['city'],'date':ps[0]['end_date'],'event_id':event_id,
                   'event_slug':ps[0]['event_slug'],'first_meaningful_cluster_at':first[0]['timestamp'],
                   'first_meaningful_cluster_cash':sum(t['usdc_size'] for t in first),'first_cluster_tokens':list(set(t['token_id'] for t in first)),
                   'selection_reason':'illustrative winner/loser case; selected after observing P&L'})
    save(OUT/'forecast-cohort.json',cohort)
    def one(c):
        url='https://gamma-api.polymarket.com/events?'+urllib.parse.urlencode({'id':c['event_id']})
        body=fetch('events/'+c['event_id'],url)
        if not isinstance(body,list) or len(body)!=1 or str(body[0]['id'])!=str(c['event_id']):
            raise RuntimeError('Unexpected Gamma event identity '+c['event_id'])
        return {'cohort':c,'event':body[0]}
    results, errors=[],[]
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        fs={pool.submit(one,c):c for c in cohort}
        for f in concurrent.futures.as_completed(fs):
            try: results.append(f.result())
            except Exception as exc: errors.append({'cohort':fs[f],'error':str(exc)}); log('metadata error',str(exc))
    save(OUT/'event-metadata.json',results)
    save(OUT/'metadata-errors.json',errors)
    spec=load(SOURCE/'raw'/'openapi.json')
    save(OUT/'api-parameters.json',{p:spec['paths'][p]['get']['parameters'] for p in ['/v2/tokens','/v2/resolutions','/v2/prices-history']})
    log('Metadata complete',len(results),'errors',len(errors))
    for r in results[:2]:
        event=r['event']; markets=event.get('markets',[])
        log(json.dumps({'city':r['cohort']['city'],'event':event.get('title'),'markets':len(markets),
                         'sample':{k:markets[0].get(k) for k in ['question','conditionId','clobTokenIds','outcomes','outcomePrices','description','endDate','startDate']}}))


def probe():
    entries=load(OUT/'event-metadata.json')
    for entry in sorted(entries,key=lambda x:(x['cohort']['city'],x['cohort']['date'])):
        c=entry['cohort']; desc=entry['event']['markets'][0]['description']
        station=re.findall(r'wunderground\.com/history/daily/[^\s]+/([A-Z]{4})',desc)
        log(c['city'],c['date'],c['first_meaningful_cluster_at'],station,entry['event']['markets'][0]['endDate'])
    info=fetch('stations','https://aviationweather.gov/api/data/stationinfo?ids=EGLC,LFPB,EDDM,LIML,LIMC&format=json')
    log('stations',json.dumps(info)[:7000])
    url='https://single-runs-api.open-meteo.com/v1/forecast?'+urllib.parse.urlencode({'latitude':51.5053,'longitude':.0553,'run':'2026-06-21T06:00','hourly':'temperature_2m','models':'ecmwf_ifs,gfs_global','forecast_days':5,'timezone':'Europe/London'})
    try:
        response=fetch('forecast-probe',url,60)
        log('forecast schema',list(response),list(response.get('hourly',{})))
        log('forecast sample',json.dumps(response)[:1200])
    except Exception as exc:
        log('forecast error',str(exc))
    spec=load(OUT/'api-parameters.json')
    for path in ['/v2/tokens','/v2/prices-history']:
        log(path,json.dumps([{'name':x['name'],'description':x.get('description')} for x in spec[path]]))


def temperature_bucket(question):
    text=question.replace('\u00c2\u00b0','\u00b0')
    match=re.search(r'be (-?\d+)(?:\u00b0C|\s*degrees)',text)
    if not match:
        return None
    value=int(match[1])
    return {'center':value,'lower':None if 'or below' in text.lower() else value-.5,
            'upper':None if 'or higher' in text.lower() else value+.5,
            'tail':'below' if 'or below' in text.lower() else 'above' if 'or higher' in text.lower() else 'exact'}


def forecasts():
    sys.path.insert(0,str(SOURCE/'vendor'))
    from zoneinfo import ZoneInfo
    stations={x['id']:x for x in load(RAW/'stations.json')['response']}
    timezones={'London':'Europe/London','Paris':'Europe/Paris','Munich':'Europe/Berlin','Milan':'Europe/Rome'}
    entries=load(OUT/'event-metadata.json')
    positions,trades,by_token=input_data()
    with (OUT/'position-management.csv').open(encoding='utf-8-sig') as handle:
        clean_map={p['token_id']:p['clean_management_reconstruction']=='True' for p in csv.DictReader(handle)}
    def one(entry):
        c,event=entry['cohort'],entry['event']
        city,date=c['city'],c['date']
        zone=ZoneInfo(timezones[city])
        station_codes=re.findall(r'wunderground\.com/history/daily/[^\s]+/([A-Z]{4})',event['markets'][0]['description'])
        if not station_codes or station_codes[0] not in stations:
            raise RuntimeError('Unmapped station '+str(station_codes))
        station=stations[station_codes[0]]
        midnight=dt.datetime.combine(dt.date.fromisoformat(date),dt.time(),zone)
        midnight_utc=midnight.timestamp()
        # Eight-hour eligibility lag is a conservative assumption, NOT a verified release timestamp.
        # To measure the full local target day, use a run no later than local midnight.
        eligible_run=int((c['first_meaningful_cluster_at']-8*3600)//21600)*21600
        full_day_run=int(midnight_utc//21600)*21600
        run_ts=min(eligible_run,full_day_run)
        params={'latitude':station['lat'],'longitude':station['lon'],'elevation':station['elev'],
                'run':iso(run_ts)[:16],'hourly':'temperature_2m','models':'ecmwf_ifs,gfs_global',
                'forecast_days':5,'timezone':'GMT','timeformat':'unixtime'}
        url='https://single-runs-api.open-meteo.com/v1/forecast?'+urllib.parse.urlencode(params)
        if not (RAW/'forecasts'/(c['event_id']+'.json')).exists():
            time.sleep(1.25)
        response=fetch('forecasts/'+c['event_id'],url,60)
        hourly=response.get('hourly',{})
        stamps=hourly.get('time',[])
        mask=[i for i,ts in enumerate(stamps) if dt.datetime.fromtimestamp(int(ts),zone).date().isoformat()==date]
        model_max={}
        for model in ['ecmwf_ifs','gfs_global']:
            values=hourly.get('temperature_2m_'+model,[])
            available=[values[i] for i in mask if i<len(values) and values[i] is not None]
            model_max[model]=max(available) if len(available)==24 else None
        # Map first-window actual tokens to Gamma without silently substituting a migrated token.
        gamma_tokens={}
        for m in event['markets']:
            ids=m.get('clobTokenIds',[])
            if isinstance(ids,str): ids=json.loads(ids)
            labels=m.get('outcomes',[])
            if isinstance(labels,str): labels=json.loads(labels)
            for token,label in zip(ids,labels): gamma_tokens[token]=(m,label)
        initial_trades=[]
        for token in c['first_cluster_tokens']:
            for t in by_token[token]:
                if t['side']=='BUY' and c['first_meaningful_cluster_at']<=t['timestamp']<=c['first_meaningful_cluster_at']+300:
                    initial_trades.append(t)
        by_initial=collections.defaultdict(list)
        for t in initial_trades: by_initial[t['token_id']].append(t)
        selections=[]
        for token,aa in by_initial.items():
            matched=token in gamma_tokens
            m,label=gamma_tokens.get(token,({},aa[0]['outcome']))
            bucket=temperature_bucket(m.get('question',aa[0]['title']))
            cash=sum(t['usdc_size'] for t in aa)
            qty=sum(t['size'] for t in aa)
            item={'token_id':token,'title':aa[0]['title'].replace('\u00c2\u00b0','\u00b0'),'outcome':label,
                  'cash':cash,'weighted_price':sum(t['price']*t['size'] for t in aa)/qty if qty else None,
                  'metadata_token_match':matched,'clean_position':clean_map.get(token,False),'bucket':bucket}
            selections.append(item)
        selections.sort(key=lambda x:x['cash'],reverse=True)
        result={'event_id':c['event_id'],'event_key':c['event_key'],'city':city,'date':date,
                'selection_reason':c['selection_reason'],'station':station['id'],'station_coordinates':[station['lat'],station['lon']],
                'entry_window_start_UTC':iso(c['first_meaningful_cluster_at']),
                'entry_window_start_local':dt.datetime.fromtimestamp(c['first_meaningful_cluster_at'],zone).isoformat(),
                'run_initialized_UTC':iso(run_ts),'run_age_at_entry_hours':(c['first_meaningful_cluster_at']-run_ts)/3600,
                'target_hours':len(mask),'model_maxima':model_max,'initial_selections':selections,
                'all_initial_tokens_match':all(x['metadata_token_match'] for x in selections),
                'all_initial_positions_clean':all(x['clean_position'] for x in selections),
                'model_response_coordinates':[response.get('latitude'),response.get('longitude')],
                'models_are_point_estimates_not_probabilities':True}
        log('forecast',city,date,model_max,'selected',[(x['bucket'],round(x['cash'],2)) for x in selections[:2]])
        return result
    results,errors=[],[]
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        futures={pool.submit(one,e):e for e in entries}
        for f in concurrent.futures.as_completed(futures):
            try: results.append(f.result())
            except Exception as exc: errors.append({'cohort':futures[f]['cohort'],'error':str(exc)}); log('forecast error',str(exc))
    save(OUT/'forecast-comparison.json',sorted(results,key=lambda x:(x['city'],x['date'])))
    save(OUT/'forecast-errors.json',errors)
    log('FORECASTS COMPLETE',len(results),'errors',len(errors))


def mechanics():
    positions,trades,by_token=input_data()
    behavior_data=load(OUT/'behavior.json')
    tokens={p['token_id']:p for p in positions}
    takers=collections.Counter(tuple(t[k] for k in ['transaction_hash','token_id','side','timestamp','size','price']) for t in load(SOURCE/'takers.json'))
    bucketed=collections.defaultdict(lambda:{'fills':0,'principal':0.,'shares':0.,'taker_fills':0,'taker_principal':0.})
    five_share_fills=0
    buy_hist=collections.defaultdict(lambda:{'sessions':0,'cash':0.})
    for t in load(SOURCE/'trades.json'):
        if t['side']!='BUY': continue
        principal=t['size']*t['price']
        band='<2 USD' if principal<2 else '2-50 USD' if principal<50 else '>=50 USD'
        g=bucketed[band]
        g['fills']+=1; g['principal']+=principal; g['shares']+=t['size']
        if abs(t['size']-5)<.00001: five_share_fills+=1
        sig=tuple(t[k] for k in ['transaction_hash','token_id','side','timestamp','size','price'])
        if takers[sig]:
            g['taker_fills']+=1;g['taker_principal']+=principal;takers[sig]-=1
    session_rows=[]
    for token,tt in by_token.items():
        buy=[t for t in tt if t['side']=='BUY']
        for cc in cluster(buy,60,max_span=60):
            c=cluster_summary(cc)
            if c['buy_cash']>=50:
                hour=dt.datetime.fromtimestamp(c['start'],UTC).hour
                buy_hist[hour]['sessions']+=1;buy_hist[hour]['cash']+=c['buy_cash']
                session_rows.append({'token_id':token,'title':cc[0]['title'].replace('\u00c2\u00b0','\u00b0'),'timestamp':iso(c['start']),**c})
    sensitivity=[]
    for seconds in [10,60,300]:
        multicount=0;first_fractions=[]
        for p in positions:
            aa=[t for t in by_token[p['token_id']] if t['side']=='BUY']
            cc=cluster(aa,seconds,max_span=seconds)
            multicount+=len(cc)>1
            if cc:
                first_fractions.append(sum(t['usdc_size'] for t in cc[0])/float(p['buy_cash']))
        sensitivity.append({'gap_and_max_span_seconds':seconds,'multiple_purchase_windows':multicount,'median_first_window_fraction':statistics.median(first_fractions)})
    metadata=load(OUT/'event-metadata.json')
    market_map={}
    for entry in metadata:
        for m in entry['event']['markets']:
            ids=m.get('clobTokenIds',[]);labels=m.get('outcomes',[]);prices=m.get('outcomePrices',[])
            if isinstance(ids,str):ids=json.loads(ids)
            if isinstance(labels,str):labels=json.loads(labels)
            if isinstance(prices,str):prices=json.loads(prices)
            prices=[float(x) for x in prices]
            if not m.get('closed') or not prices or max(prices)<.999:
                continue
            for token,label,price in zip(ids,labels,prices):
                market_map[token]={'question':m['question'],'label':label,'terminal_payout':round(price),'event_id':entry['cohort']['event_id']}
    cases=[]
    for c in behavior_data['cases']:
        ps=[]
        for p in c['positions']:
            t=p['token_id']; tt=by_token[t]; sales=[a for a in tt if a['side']=='SELL'];buys=[a for a in tt if a['side']=='BUY']
            resolution=market_map.get(t)
            ps.append({**p,'resolution':resolution,
                       'sale_cash':sum(a['usdc_size'] for a in sales),'sold_shares':sum(a['size'] for a in sales),
                       'sale_cash_minus_terminal_value_of_sold_shares':sum(a['usdc_size']-a['size']*resolution['terminal_payout'] for a in sales) if resolution else None})
        cases.append({**c,'positions':ps,'sale_advantage_vs_same_sold_shares_held':sum(p['sale_cash_minus_terminal_value_of_sold_shares'] or 0 for p in ps),
                      'resolution_covered_positions':sum(bool(p['resolution']) for p in ps)})
    entry_listing=[]
    for entry in metadata:
        c=entry['cohort'];all_ts=[t['timestamp'] for tok,p in tokens.items() if p['event_key']==c['event_key'] for t in by_token[tok] if t['side']=='BUY']
        date=entry['event'].get('startDate')
        if date and all_ts:
            start=dt.datetime.fromisoformat(date.replace('Z','+00:00')).timestamp()
            entry_listing.append({'event_id':c['event_id'],'city':c['city'],'target_date':c['date'],'hours_first_fill_after_event_start':(min(all_ts)-start)/3600,
                                  'hours_first_10usd_window_after_event_start':(c['first_meaningful_cluster_at']-start)/3600})
    result={'purchase_fill_bands':[{'band':k,**v} for k,v in bucketed.items()], 'exactly_5_share_buy_fills':five_share_fills,
            'large_purchase_windows_by_UTC_hour':[{'hour':k,**v} for k,v in sorted(buy_hist.items())],
            'purchase_window_sensitivity':sensitivity,'cases':cases,'entry_vs_listing':entry_listing,
            'listing_delay_hours':quantile([x['hours_first_fill_after_event_start'] for x in entry_listing])}
    save(OUT/'mechanics.json',result)
    csv_write('large-purchase-windows.csv',session_rows)
    log(json.dumps({k:v for k,v in result.items() if k not in ['cases','entry_vs_listing']},indent=2))
    for c in cases:
        log('CASE',c['city'],c['target_date'],'pnl',round(c['pnl'],2),'covered',c['resolution_covered_positions'],'sold-share-vs-hold',round(c['sale_advantage_vs_same_sold_shares_held'],2))
        for p in c['positions']:
            log(json.dumps({k:p[k] for k in ['title','outcome','buy_cash','pnl','resolution','sale_cash','sale_cash_minus_terminal_value_of_sold_shares']}))


def synthesize():
    sys.path.insert(0,str(SOURCE/'vendor'))
    from zoneinfo import ZoneInfo
    b=load(OUT/'behavior.json');m=load(OUT/'mechanics.json')
    with (OUT/'position-management.csv').open(encoding='utf-8-sig') as handle:
        pm=list(csv.DictReader(handle))
    positions,trades,by_token=input_data()
    original={p['token_id']:p for p in positions}
    tzs={'London':'Europe/London','Paris':'Europe/Paris','Munich':'Europe/Berlin','Milan':'Europe/Rome',
         'Madrid':'Europe/Madrid','Amsterdam':'Europe/Amsterdam','New York City':'America/New_York',
         'Toronto':'America/Toronto','Warsaw':'Europe/Warsaw','Chicago':'America/Chicago','Dallas':'America/Chicago',
         'Wellington':'Pacific/Auckland','Seoul':'Asia/Seoul','Hong Kong':'Asia/Hong_Kong','Shanghai':'Asia/Shanghai',
         'Shenzhen':'Asia/Shanghai','Mexico City':'America/Mexico_City','Seattle':'America/Los_Angeles',
         'Helsinki':'Europe/Helsinki','Tokyo':'Asia/Tokyo','Ankara':'Europe/Istanbul','Sao Paulo':'America/Sao_Paulo'}
    local=[]
    for p in pm:
        if p['kind']!='daily high' or p['city'] not in tzs or not p['first_buy_at'] or p['end_date']=='1970-01-01':continue
        zone=ZoneInfo(tzs[p['city']]);first=dt.datetime.fromisoformat(p['first_buy_at']).astimezone(zone)
        date=dt.date.fromisoformat(p['end_date']);midnight=dt.datetime.combine(date,dt.time(),zone)
        clean=p['clean_management_reconstruction']=='True'
        local.append({'token_id':p['token_id'],'city':p['city'],'target_date':p['end_date'],'first_buy_local':first.isoformat(),
                      'local_calendar_days_before_target':(date-first.date()).days,
                      'hours_before_target_day_start':(midnight.timestamp()-first.timestamp())/3600,
                      'clean':clean})
    first_prices=[]
    for p in pm:
        start=float(p['first_cluster_price']) if p['first_cluster_price'] else None
        avg=float(original[p['token_id']]['weighted_buy_price']) if original[p['token_id']]['weighted_buy_price'] else None
        first_prices.append({'token_id':p['token_id'],'first':start,'avg':avg,'cash':float(p['buy_cash'])})
    month_metrics=[]
    for month in sorted(set(p['entry_month'] for p in pm)):
        pp=[p for p in pm if p['entry_month']==month]
        month_metrics.append({'month':month,'positions':len(pp),'median_position_purchases':statistics.median(float(p['buy_cash']) for p in pp),
                              'median_initial_cluster_price':statistics.median(float(p['first_cluster_price']) for p in pp if p['first_cluster_price']),
                              'median_lifetime_weighted_buy_price':statistics.median(float(original[p['token_id']]['weighted_buy_price']) for p in pp if original[p['token_id']]['weighted_buy_price'])})
    fc=load(OUT/'forecast-comparison.json') if (OUT/'forecast-comparison.json').exists() else []
    def distance(value,bucket):
        if bucket['tail']=='below':return max(0,value-bucket['center'])
        if bucket['tail']=='above':return max(0,bucket['center']-value)
        return abs(value-bucket['center'])
    forecast_rows=[]
    for f in fc:
        top=f['initial_selections'][0] if f['initial_selections'] else None
        vals=f['model_maxima']
        usable=bool(top and top['bucket'] and top['outcome']=='Yes' and f['all_initial_tokens_match'] and f['all_initial_positions_clean'] and all(v is not None for v in vals.values()) and f['target_hours']==24)
        row={'city':f['city'],'target_date':f['date'],'sample':f['selection_reason'],'entry_UTC':f['entry_window_start_UTC'],
             'run_UTC':f['run_initialized_UTC'],'run_age_hours':f['run_age_at_entry_hours'],
             'dominant_initial_title':top['title'] if top else '', 'dominant_initial_outcome':top['outcome'] if top else '',
             'dominant_initial_price':top['weighted_price'] if top else None,
             'ecmwf_high_C':vals['ecmwf_ifs'],'gfs_high_C':vals['gfs_global'],'usable_comparison':usable,
             'all_initial_tokens_match':f['all_initial_tokens_match'],'all_initial_positions_clean':f['all_initial_positions_clean'],
             'ecmwf_distance_to_selected_C':distance(vals['ecmwf_ifs'],top['bucket']) if usable else None,
             'gfs_distance_to_selected_C':distance(vals['gfs_global'],top['bucket']) if usable else None}
        forecast_rows.append(row)
    primary=[r for r in forecast_rows if r['sample'].startswith('first/middle') and r['usable_comparison']]
    comparison={'fetched_events':len(fc),'primary_events_requested':sum(c['selection_reason'].startswith('first/middle') for c in load(OUT/'forecast-cohort.json')),
                'primary_events_usable':len(primary),'illustrative_events_usable':sum(r['usable_comparison'] and not r['sample'].startswith('first/middle') for r in forecast_rows),
                'ecmwf_within_1C':sum(r['ecmwf_distance_to_selected_C']<=1 for r in primary),
                'gfs_within_1C':sum(r['gfs_distance_to_selected_C']<=1 for r in primary),
                'either_within_1C':sum(min(r['ecmwf_distance_to_selected_C'],r['gfs_distance_to_selected_C'])<=1 for r in primary),
                'both_within_1C':sum(max(r['ecmwf_distance_to_selected_C'],r['gfs_distance_to_selected_C'])<=1 for r in primary),
                'models_disagree_by_2C':sum(abs(r['ecmwf_high_C']-r['gfs_high_C'])>=2 for r in primary),
                'run_ages_hours':quantile([r['run_age_hours'] for r in primary])}
    cheap=[p for p in first_prices if p['first'] is not None and p['first']<.05]
    result={'behavior':{k:v for k,v in b.items() if k!='cases'},'fill_size_bands':m['purchase_fill_bands'],
            'purchase_window_sensitivity':m['purchase_window_sensitivity'],'entry_month_metrics':month_metrics,
            'cheap_start':{'n':len(cheap),'later_average_at_least_25c':sum(p['avg']>=.25 for p in cheap if p['avg'] is not None),
                           'later_average_at_least_10c':sum(p['avg']>=.1 for p in cheap if p['avg'] is not None)},
            'local_daily_high_entries':len(local),'local_entry_days':dict(collections.Counter(p['local_calendar_days_before_target'] for p in local)),
            'hours_before_local_target_midnight':quantile([p['hours_before_target_day_start'] for p in local]),
            'forecast_summary':comparison,'forecast_rows':forecast_rows,'cases':m['cases'],
            'listing_delay_hours':m['listing_delay_hours']}
    save(OUT/'selection-summary.json',result)
    csv_write('local-entry-timing.csv',local)
    csv_write('forecast-comparison.csv',forecast_rows)
    log(json.dumps({k:v for k,v in result.items() if k not in ['behavior','cases','forecast_rows','fill_size_bands']},indent=2))



if __name__=='__main__':
    {'behavior':behavior,'metadata':metadata,'probe':probe,'forecasts':forecasts,'mechanics':mechanics,'synthesize':synthesize}[sys.argv[1]]()

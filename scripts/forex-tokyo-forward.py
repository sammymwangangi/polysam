"""Local forward-study dashboard and MT5 quote observer. Never submits orders."""
import argparse
import csv
import datetime as dt
import hashlib
import importlib.util
import io
import json
import os
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
import subprocess
import threading
import time
import traceback
from urllib.parse import urlsplit
import numpy as np
import MetaTrader5 as mt5

ROOT=Path(__file__).resolve().parents[1];OUT=ROOT/'data/forex-tokyo-forward';APP='tokyo-forward-readonly-v1'
spec=importlib.util.spec_from_file_location('forward_core',ROOT/'scripts/forex-tokyo-forward-core.py')
core=importlib.util.module_from_spec(spec);spec.loader.exec_module(core)


def terminal_running():
    flags=getattr(subprocess,'CREATE_NO_WINDOW',0)
    r=subprocess.run(['tasklist.exe','/FI','IMAGENAME eq terminal64.exe','/FO','CSV','/NH'],capture_output=True,text=True,creationflags=flags,timeout=5)
    return any(row and row[0].lower()=='terminal64.exe' for row in csv.reader(io.StringIO(r.stdout)))


class Observer:
    def __init__(self):
        self.lock=threading.Lock();self.stop=threading.Event();self.cache=dict(appId=APP,state='starting',mode='PAPER ONLY · READ ONLY',heartbeatUtc=None);self.csv='';self.connected=False;self.study=None;self.last_connection_try=0

    def connect(self):
        if self.connected:return True
        if time.monotonic()-self.last_connection_try<15:return False
        self.last_connection_try=time.monotonic()
        if not terminal_running():raise RuntimeError('Open your already configured MT5 terminal. Observer will not launch or log into MT5.')
        if not mt5.initialize(path=r'C:\Program Files\MetaTrader 5\terminal64.exe',timeout=10000):raise RuntimeError('MT5 connection unavailable: '+str(mt5.last_error()))
        self.connected=True;return True

    def read_ticks(self,session,upper_utc_ms,received_utc_ms):
        lower=session['watermark_raw_ms']+1
        # Whole-second watermarks retain all ordered quotes sharing a millisecond.
        upper=((upper_utc_ms-2000)//1000)*1000-1+session['offset_ms']
        upper=min(upper,session['end_utc_ms']+session['offset_ms']-1)
        if upper<lower:return
        start=dt.datetime.fromtimestamp(lower/1000,core.UTC)
        end=dt.datetime.fromtimestamp((upper+1000)/1000,core.UTC)
        ticks=mt5.copy_ticks_range('USDJPY',start,end,mt5.COPY_TICKS_INFO)
        if ticks is None:raise RuntimeError('Quote capture failed: '+str(mt5.last_error()))
        ticks=ticks[(ticks['time_msc']>=lower)&(ticks['time_msc']<=upper)]
        self.study.record_batch(session['day'],ticks,upper,int(time.time()*1000))

    def step(self,now_ms):
        study=self.study;study.ensure_sessions(now_ms)
        state='waiting';error=None;broker=dict(connected=False)
        for row in study.db.execute("SELECT day,late_start FROM sessions WHERE results='{}'").fetchall():study.evaluate(row['day'],now_ms,allow_finalize=bool(row['late_start']))
        try:
            if self.connect():
                account=mt5.account_info();terminal=mt5.terminal_info();info=mt5.symbol_info('USDJPY')
                if account is None or terminal is None or not terminal.connected:raise RuntimeError('MT5 is disconnected')
                if 'FundedNext' not in account.company or account.currency!='USD':raise RuntimeError('Expected the configured FundedNext USD account; quote recording suspended')
                if info is None or info.currency_profit!='JPY' or info.trade_contract_size!=100000:raise RuntimeError('USDJPY contract specification changed; recording suspended')
                q=mt5.symbol_info_tick('USDJPY');now_ms=int(time.time()*1000)
                if q is None:raise RuntimeError('USDJPY has no quote')
                _,offset=study.calendar.raw_start(dt.datetime.fromtimestamp(now_ms/1000,core.UTC).date())
                age=(now_ms+offset*3600000-int(q.time_msc))/1000
                broker=dict(connected=True,bid=q.bid,ask=q.ask,spreadPips=round((q.ask-q.bid)/.01,3),quoteAgeSeconds=round(age,2),expectedServerOffsetHours=offset,algoTradingEnabled=terminal.trade_allowed)
                if age < -5 or age>3600:raise RuntimeError('Quote clock or feed is not current; waiting for a fresh quote')
                # Recover unfinished sessions explicitly; their estimates never become pristine observations.
                pending=[dict(r) for r in study.db.execute('SELECT * FROM sessions WHERE finalized=0 AND end_utc_ms<=? ORDER BY day',(now_ms,))]
                for row in pending:
                    if not row['late_start']:
                        study.event(now_ms,row['day'],'recovery_after_window',dict(recoveredAt=core.stamp(now_ms)))
                        study.db.execute('UPDATE sessions SET recovered=1 WHERE day=?',(row['day'],));study.db.commit()
                        self.read_ticks(row,row['end_utc_ms']+3000,now_ms)
                    study.evaluate(row['day'],now_ms)
                active=study.current(now_ms)
                if active:
                    state='capturing';self.read_ticks(active,now_ms,now_ms);study.evaluate(active['day'],now_ms)
                elif age>15:state='waiting · feed stale'
                # First-created missed windows have no prior entry; retain an explicit unknown result.
                for row in study.db.execute("SELECT day FROM sessions WHERE results='{}'").fetchall():study.evaluate(row['day'],now_ms)
        except Exception as exc:
            error=str(exc);state='waiting for MT5 / valid quotes'
            if self.connected:
                mt5.shutdown();self.connected=False
            for row in study.db.execute('SELECT day,late_start FROM sessions WHERE finalized=0').fetchall():study.evaluate(row['day'],now_ms,allow_finalize=bool(row['late_start']))
        snapshot=study.snapshot(now_ms)
        payload=dict(appId=APP,state=state,error=error,heartbeatUtc=core.stamp(now_ms),broker=broker,**snapshot)
        export=study.export_csv()
        core.atomic_json(OUT/'status.json',payload)
        with self.lock:self.cache=payload;self.csv=export
        return 1 if study.current(now_ms) else 5

    def run(self):
        try:
            self.study=core.Study(OUT,int(time.time()*1000))
            self.study.event(int(time.time()*1000),None,'observer_started',dict(sourceSha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest()))
            self.study.db.commit()
            while not self.stop.is_set():
                try:delay=self.step(int(time.time()*1000))
                except Exception as exc:
                    traceback.print_exc()
                    with self.lock:self.cache.update(state='observer error',error=str(exc),heartbeatUtc=core.stamp(int(time.time()*1000)))
                    delay=5
                self.stop.wait(delay)
        except Exception as exc:
            traceback.print_exc()
            with self.lock:self.cache.update(state='startup error',error=str(exc),heartbeatUtc=core.stamp(int(time.time()*1000)))
        finally:
            if self.connected:mt5.shutdown()
            if self.study:self.study.close()


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--port',type=int,default=8505);args=parser.parse_args()
    observer=Observer()
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*_):pass
        def do_GET(self):
            path=urlsplit(self.path).path
            if path=='/':body=(ROOT/'scripts/forex-tokyo-forward.html').read_bytes();mime='text/html; charset=utf-8'
            elif path=='/api/status':
                with observer.lock:body=json.dumps(observer.cache).encode()
                mime='application/json'
            elif path=='/trades.csv':
                with observer.lock:body=observer.csv.encode()
                mime='text/csv; charset=utf-8'
            elif path=='/protocol.json':
                with observer.lock:body=json.dumps(dict(plan=observer.cache.get('plan'),frozen=observer.cache.get('frozen')),indent=2).encode()
                mime='application/json'
            elif path=='/favicon.ico':body=b'';mime='image/x-icon'
            else:self.send_error(404);return
            self.send_response(200);self.send_header('Content-Type',mime);self.send_header('Content-Length',str(len(body)));self.send_header('Cache-Control','no-store');self.send_header('X-Content-Type-Options','nosniff')
            if path=='/trades.csv':self.send_header('Content-Disposition','attachment; filename="tokyo-forward-observations.csv"')
            self.end_headers();self.wfile.write(body)
    # Bind first: a second launch cannot start a duplicate recorder.
    server=ThreadingHTTPServer(('127.0.0.1',args.port),Handler)
    OUT.mkdir(parents=True,exist_ok=True);(OUT/'observer.pid').write_text(str(os.getpid()))
    thread=threading.Thread(target=observer.run,name='readonly-quotes',daemon=True);thread.start()
    print(json.dumps(dict(app=APP,url=f'http://127.0.0.1:{args.port}/',ordersCapability=False)),flush=True)
    try:server.serve_forever(poll_interval=.5)
    except KeyboardInterrupt:pass
    finally:observer.stop.set();server.server_close();thread.join(timeout=15)


if __name__=='__main__':main()

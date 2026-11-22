"""Persistent quote observation and frozen paper evaluation. No MT5 imports here."""
import csv
import datetime as dt
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sqlite3
import numpy as np

ROOT=Path(__file__).resolve().parents[1]
UTC=dt.timezone.utc
EAT=dt.timezone(dt.timedelta(hours=3))
TICK_DTYPE=np.dtype([('time_msc','i8'),('bid','f8'),('ask','f8')])


def stamp(ms):return dt.datetime.fromtimestamp(ms/1000,UTC).isoformat()


def module(name,path):
    spec=importlib.util.spec_from_file_location(name,path);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m


def atomic_json(path,value):
    temp=path.with_suffix(path.suffix+'.tmp');temp.write_text(json.dumps(value,indent=2),encoding='utf-8');temp.replace(path)


class Study:
    def __init__(self,directory,now_ms):
        self.directory=Path(directory);self.directory.mkdir(parents=True,exist_ok=True)
        frozen=self.directory/'frozen';frozen.mkdir(exist_ok=True)
        manifest=frozen/'manifest.json'
        sources={
            'forward-plan.json':ROOT/'scripts/forex-tokyo-forward-plan.json',
            'baseline-plan.json':ROOT/'scripts/forex-tokyo-plan.json',
            'execution.py':ROOT/'scripts/forex-tokyo-execution.py',
            'calendar.py':ROOT/'scripts/forex-tokyo-replay.py',
            'holidays.csv':ROOT/'data/forex-tokyo-fix/japanese-public-holidays.csv'
        }
        if not manifest.exists():
            hashes={}
            for name,source in sources.items():
                raw=source.read_bytes();(frozen/name).write_bytes(raw);hashes[name]=hashlib.sha256(raw).hexdigest()
            atomic_json(manifest,dict(frozenAt=stamp(now_ms),sha256=hashes))
        meta=json.loads(manifest.read_text())
        for name,sha in meta['sha256'].items():
            if hashlib.sha256((frozen/name).read_bytes()).hexdigest()!=sha:raise RuntimeError('Frozen study file changed: '+name)
        self.frozen=meta;self.plan=json.loads((frozen/'forward-plan.json').read_text(encoding='utf-8'))
        self.base=json.loads((frozen/'baseline-plan.json').read_text())
        expected={'virtualLots':'lots','entryUtc':'entryUtc','entryWindowMinutes':'entryWindowMinutes','holdMinutesFromSignal':'holdMinutesFromSignal','stopPips':'stopPips','maximumSignalSpreadPips':'maxSignalSpreadPips'}
        if any(self.plan[a]!=self.base[b] for a,b in expected.items()):raise RuntimeError('Forward protocol differs from frozen source rule')
        self.calendar=module('forward_calendar',frozen/'calendar.py')
        self.execution=module('forward_execution',frozen/'execution.py')
        rows=list(csv.reader(io.StringIO((frozen/'holidays.csv').read_bytes().decode('cp932'))))
        self.holidays={dt.datetime.strptime(row[0],'%Y/%m/%d').date() for row in rows[1:] if row}
        self.last_calendar_year=max(x.year for x in self.holidays)
        self.db=sqlite3.connect(self.directory/'observations.sqlite3',timeout=10)
        self.db.row_factory=sqlite3.Row
        self.db.executescript('''PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions(day TEXT PRIMARY KEY,cohort TEXT NOT NULL,start_utc_ms INTEGER NOT NULL,end_utc_ms INTEGER NOT NULL,offset_ms INTEGER NOT NULL,watermark_raw_ms INTEGER NOT NULL,recovered INTEGER NOT NULL DEFAULT 0,late_start INTEGER NOT NULL DEFAULT 0,finalized INTEGER NOT NULL DEFAULT 0,last_poll_utc_ms INTEGER,results TEXT NOT NULL DEFAULT '{}');
        CREATE TABLE IF NOT EXISTS ticks(day TEXT NOT NULL,raw_ms INTEGER NOT NULL,ordinal INTEGER NOT NULL,bid REAL NOT NULL,ask REAL NOT NULL,received_utc_ms INTEGER NOT NULL,PRIMARY KEY(day,raw_ms,ordinal));
        CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,utc_ms INTEGER NOT NULL,day TEXT,kind TEXT NOT NULL,details TEXT NOT NULL);
        ''')
        self.db.execute('INSERT OR IGNORE INTO metadata VALUES (?,?)',('started_utc_ms',str(now_ms)))
        self.db.commit();self.started=int(self.db.execute("SELECT value FROM metadata WHERE key='started_utc_ms'").fetchone()[0])

    def close(self):self.db.close()

    def event(self,now,day,kind,details):
        self.db.execute('INSERT INTO events(utc_ms,day,kind,details) VALUES (?,?,?,?)',(now,day,kind,json.dumps(details)))

    def schedule(self,day):
        if day.year>self.last_calendar_year:raise RuntimeError('Japanese holiday calendar expired')
        if not self.calendar.business_day(day,self.holidays):return None
        center,offset=self.calendar.raw_start(day)
        entry_utc=int(center.timestamp()*1000)-offset*3600000
        start=entry_utc-90000;end=entry_utc+45*60000
        return dict(day=str(day),cohort='candidate' if self.calendar.admitted(day,self.holidays) else 'control',start_utc_ms=start,end_utc_ms=end,offset_ms=offset*3600000,entry_utc_ms=entry_utc)

    def next_sessions(self,now_ms):
        day=dt.datetime.fromtimestamp(now_ms/1000,UTC).date();upcoming=[]
        for n in range(80):
            date=day+dt.timedelta(days=n)
            if date.year>self.last_calendar_year:break
            s=self.schedule(date)
            if s and s['entry_utc_ms']>now_ms:upcoming.append(dict(day=s['day'],cohort=s['cohort'],entryUtc=stamp(s['entry_utc_ms']),entryEat=dt.datetime.fromtimestamp(s['entry_utc_ms']/1000,EAT).isoformat(),captureUtc=stamp(s['start_utc_ms'])))
            if len(upcoming)>=5 and any(x['cohort']=='candidate' for x in upcoming):break
        return dict(nextSession=upcoming[0] if upcoming else None,nextCandidate=next((x for x in upcoming if x['cohort']=='candidate'),None))

    def ensure_sessions(self,now_ms):
        first=dt.datetime.fromtimestamp(self.started/1000,UTC).date();today=dt.datetime.fromtimestamp(now_ms/1000,UTC).date()
        d=first
        while d<=today:
            s=self.schedule(d)
            if s and s['end_utc_ms']>self.started and s['start_utc_ms']<=now_ms:
                existing=self.db.execute('SELECT day FROM sessions WHERE day=?',(s['day'],)).fetchone()
                if not existing:
                    late=max(self.started,now_ms)>s['start_utc_ms']+self.plan['maximumObservedPollGapSeconds']*1000
                    lower=max(s['start_utc_ms'],now_ms)
                    self.db.execute('INSERT INTO sessions(day,cohort,start_utc_ms,end_utc_ms,offset_ms,watermark_raw_ms,late_start,finalized) VALUES (?,?,?,?,?,?,?,?)',(s['day'],s['cohort'],s['start_utc_ms'],s['end_utc_ms'],s['offset_ms'],lower+s['offset_ms']-1,int(late),int(now_ms>=s['end_utc_ms'])))
                    if late:self.event(now_ms,s['day'],'late_or_missed_start',dict(firstObservedUtc=stamp(now_ms)))
            d+=dt.timedelta(days=1)
        self.db.commit()

    def current(self,now_ms):
        row=self.db.execute('SELECT * FROM sessions WHERE start_utc_ms<=? AND end_utc_ms>? ORDER BY day DESC LIMIT 1',(now_ms,now_ms)).fetchone()
        return dict(row) if row else None

    def record_batch(self,day,ticks,watermark_raw_ms,now_ms):
        row=self.db.execute('SELECT * FROM sessions WHERE day=?',(day,)).fetchone()
        if row is None:raise ValueError('Unknown session')
        if watermark_raw_ms<row['watermark_raw_ms']:raise ValueError('Watermark cannot go backwards')
        if watermark_raw_ms>now_ms+row['offset_ms']:raise ValueError('Watermark is ahead of observed time')
        if len(ticks) and (np.any(np.diff(ticks['time_msc'])<0) or np.any(~np.isfinite(ticks['bid'])|~np.isfinite(ticks['ask'])|(ticks['bid']<=0)|(ticks['ask']<ticks['bid']))):raise ValueError('Invalid quote batch')
        gap=row['last_poll_utc_ms'] is not None and now_ms-row['last_poll_utc_ms']>self.plan['maximumObservedPollGapSeconds']*1000
        if gap:self.event(now_ms,day,'capture_gap',dict(seconds=(now_ms-row['last_poll_utc_ms'])/1000))
        prior=json.loads(row['results']);has_entry=any(x.get('entryRawMs') is not None for x in prior.values())
        entry_utc=row['start_utc_ms']+90000
        unobserved_entry=(gap or row['last_poll_utc_ms'] is None) and not has_entry and now_ms>entry_utc and (row['last_poll_utc_ms'] is None or row['last_poll_utc_ms']<entry_utc+self.base['entryWindowMinutes']*60000)
        records=[];previous=None;ordinal=0
        for t in ticks:
            raw=int(t['time_msc'])
            if raw<=row['watermark_raw_ms'] or raw>watermark_raw_ms:continue
            ordinal=ordinal+1 if raw==previous else 0;previous=raw
            records.append((day,raw,ordinal,float(t['bid']),float(t['ask']),now_ms))
        with self.db:
            self.db.executemany('INSERT INTO ticks VALUES (?,?,?,?,?,?)',records)
            self.db.execute('UPDATE sessions SET watermark_raw_ms=?,last_poll_utc_ms=?,recovered=MAX(recovered,?),late_start=MAX(late_start,?) WHERE day=?',(watermark_raw_ms,now_ms,int(gap),int(unobserved_entry),day))

    def evaluate(self,day,now_ms,allow_finalize=True):
        session=dict(self.db.execute('SELECT * FROM sessions WHERE day=?',(day,)).fetchone())
        data=self.db.execute('SELECT raw_ms,bid,ask FROM ticks WHERE day=? ORDER BY raw_ms,ordinal',(day,)).fetchall()
        ticks=np.array([tuple(t) for t in data],dtype=TICK_DTYPE)
        entry=session['start_utc_ms']+90000+session['offset_ms'];done=now_ms>=session['end_utc_ms']
        results={}
        for cost in self.plan['scenarios']:
            if done and session['last_poll_utc_ms'] is None and not len(ticks):
                result=dict(status='missed_observation',note='No captured observation; outcome unknown.')
            elif session['late_start']:
                result=dict(status='missed_offline' if not len(ticks) and done else 'partial_start',note='No retrospective paper entry; entry observation was incomplete.')
            else:result=self.execution.replay(ticks,entry,self.base,cost)
            result.pop('markPath',None)
            if result['status']=='unresolved_open_position' and not done:result['status']='paper_open'
            if result['status'] in ('incomplete_entry_window','incomplete_entry_fill','no_quotes') and not done:result['status']='waiting_for_quotes' if now_ms>=entry-session['offset_ms'] else 'waiting_for_entry'
            if result['status']=='trade':result['status']='paper_closed'
            results[cost['name']]=result
        with self.db:
            self.db.execute('UPDATE sessions SET results=?,recovered=?,finalized=? WHERE day=?',(json.dumps(results),session['recovered'],int(done and allow_finalize),day))
        return results

    def snapshot(self,now_ms):
        rows=[dict(r) for r in self.db.execute('SELECT * FROM sessions ORDER BY day DESC')]
        for r in rows:
            r['results']=json.loads(r['results']);r['quality']='missed' if r['finalized'] and r['last_poll_utc_ms'] is None else 'partial' if r['late_start'] else 'recovered' if r['recovered'] else 'awaiting' if r['last_poll_utc_ms'] is None else 'observed'
            r.pop('offset_ms',None);r.pop('watermark_raw_ms',None)
        metrics={}
        for cohort in ('candidate','control'):
            metrics[cohort]={}
            for cost in self.plan['scenarios']:
                trades=[(row,row['results'].get(cost['name'],{})) for row in rows if row['cohort']==cohort and row['results'].get(cost['name'],{}).get('status')=='paper_closed']
                observed=[t for row,t in trades if row['quality']=='observed'];recovered=[t for row,t in trades if row['quality']=='recovered']
                metrics[cohort][cost['name']]=dict(closedTrades=len(trades),wins=sum(t['pnlUsd']>0 for _,t in trades),losses=sum(t['pnlUsd']<0 for _,t in trades),netUsd=sum(t['pnlUsd'] for _,t in trades),observedNetUsd=sum(t['pnlUsd'] for t in observed),recoveredNetUsd=sum(t['pnlUsd'] for t in recovered),observedTrades=len(observed),recoveredTrades=len(recovered))
        completed=sum(row['cohort']=='candidate' and row['quality']=='observed' and row['finalized'] and row['results'].get('higher_fee',{}).get('status') in ('paper_closed','spread_skip','entry_stale_rejection','entry_stop_invalid_rejection') for row in rows)
        return dict(study=self.plan['study'],mode='PAPER ONLY · READ ONLY',startedAt=stamp(self.started),plan=self.plan,frozen=self.frozen,checkpoint=dict(completed=completed,target=self.plan['checkpointCandidateSessions'],reached=completed>=self.plan['checkpointCandidateSessions']),metrics=metrics,sessions=rows,**self.next_sessions(now_ms))

    def export_csv(self):
        output=io.StringIO();w=csv.writer(output);w.writerow(['date','cohort','quality','scenario','status','pnl_usd','entry_raw_ms','exit_raw_ms','note'])
        for r in self.snapshot(self.started)['sessions']:
            for name,result in r['results'].items():w.writerow([r['day'],r['cohort'],r['quality'],name,result.get('status'),result.get('pnlUsd'),result.get('entryRawMs'),result.get('exitRawMs'),result.get('note','')])
        return output.getvalue()

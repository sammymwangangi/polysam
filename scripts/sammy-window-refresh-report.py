"""Standalone HTML report for the window refresh. No network or trading client."""
import html
import datetime as dt
import json
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1];OUT=ROOT/'data/sammy-window-refresh'


def esc(x):return html.escape(str(x))
def cash(x):return f'${x:+,.2f}'
def wl(s):return f"{s['wins']}W / {s['losses']}L ({s['n']} entries, {s['days']} days)"
def eat(s):return dt.datetime.fromisoformat(s).astimezone(dt.timezone(dt.timedelta(hours=3))).strftime('%d %b %Y %H:%M:%S EAT') if s else 'unknown'
def table(head,rows):return '<div class="scroll"><table><thead><tr>'+''.join('<th>'+esc(x)+'</th>' for x in head)+'</tr></thead><tbody>'+''.join('<tr>'+''.join('<td>'+str(x)+'</td>' for x in row)+'</tr>' for row in rows)+'</tbody></table></div>'


def main():
    r=json.loads((OUT/'report.json').read_text(encoding='utf-8'));parts=[]
    for w in r['currentWindows']:
        p=w['sinceNov1']['paper'];l=w['sinceNov1']['live'];rec=w['recommendation'];first=w['settingEvidence']['firstObservedExactSetting'];current=w['settingEvidence']['currentExactRunSince']
        heading='<section><h2>'+esc(w['window'])+' EAT</h2><p><b>'+esc(rec['action'])+'</b>'+(' → '+esc(rec['range']) if rec['range'] else '')+'</p>'
        heading+='<p class="muted">First observed exact named configuration: '+esc(eat(first))+'; current exact configuration run: '+esc(eat(current))+'. These are evidence timestamps, not proof of the first-ever setting. A wider window could also have allowed the same entries.</p>'
        heading+=table(['Evidence period','Paper','Paper $','Paper fixed-stake units','Live','Live $'],[(esc(title),esc(wl(m['paper'])),cash(m['paper']['actualUsd']),f"{m['paper']['fixedStakeUnits']:+.3f}",esc(wl(m['live'])),cash(m['live']['actualUsd'])) for title,m in [('Since 1 Nov EAT',w['sinceNov1']),('Since first observed named setting',w['sinceFirstObservedSetting']),('Since current exact-setting run',w['sinceCurrentExactRun'])]])
        slot_rows=[]
        for s in w['slots']:
            sp=s['sinceNov1']['paper'];sl=s['sinceNov1']['live'];hp=s['sinceFirstObservedSetting']['paper'];hl=s['sinceFirstObservedSetting']['live']
            no_loss='0 observed losses' if s['zeroObservedLoss'] else 'No entries' if sp['n']+sl['n']==0 else 'Loss recorded'
            slot_rows.append((esc(s['slot']),esc(wl(sp)),cash(sp['actualUsd']),f"{sp['fixedStakeUnits']:+.3f}",esc(wl(sl)),cash(sl['actualUsd']),esc(no_loss),esc(f"paper {hp['losses']} actual/{hp['holdLosses']} settlement losses; live {hl['losses']} actual/{hl['holdLosses']} settlement losses")))
        heading+='<h3>Five-minute entry frames since 1 Nov</h3>'+table(['Entry frame','Paper W/L','Paper $','Paper units','Live W/L','Live $','November record','Losses since first observed setting'],slot_rows)
        heading+='<details><summary>Every loss and conflicting settlement outcome</summary>'+table(['Entry time EAT','Ledger','Frame','Side','Actual P/L','Exit reason','Hold-to-settlement units'],[(esc(x['entryEat']),esc(x['ledger']),esc(x['slot']),esc(x['side']),cash(x['actualUsd']),esc(x['exit']),f"{x['holdUnits']:+.3f}" if x['holdUnits'] is not None else 'unknown') for x in w['lossesSinceNov1']])+'</details>'
        heading+='<details><summary>Older losses after the first observed setting, before November</summary>'+table(['Entry time EAT','Ledger','Frame','Side','Actual P/L','Exit reason'],[(esc(x['entryEat']),esc(x['ledger']),esc(x['slot']),esc(x['side']),cash(x['actualUsd']),esc(x['exit'])) for x in w['olderLossesAfterFirstObservedSetting']])+'</details>'
        selected=next((c for c in w['ranges'] if c['range']==rec['range']),None)
        if selected:
            s=selected['sinceNov1']['paper'];h=selected['sinceFirstObservedSetting']['paper'];live=selected['sinceNov1']['live']
            heading+='<p class="note">Selected descriptive candidate: <b>'+esc(selected['range'])+'</b>. November: '+esc(wl(s))+' paper; '+esc(wl(live))+' live. Since first observed setting: '+esc(wl(h))+' paper. Unadjusted 95% lower bound on paper win rate '+f"{s['wilson95Lower']:.1%}"+'; break-even reference '+f"{s['fullLossBreakEven']:.1%}"+'. Selection and within-day correlation make this insufficient for a live-profit claim.</p>'
        parts.append(heading+'</section>')
    timeline=table(['Time EAT','Change / startup observation','Evidence'],[(esc(e['eat']),esc(e['change']),esc(e['source'])) for e in r['timeline'] if e['eat'][:10]>='2026-11-01'])
    summary=table(['Current window','Paper W/L','Paper $','Live W/L','Live $','Proposed research action'],[(esc(w['window']),esc(wl(w['sinceNov1']['paper'])),cash(w['sinceNov1']['paper']['actualUsd']),esc(wl(w['sinceNov1']['live'])),cash(w['sinceNov1']['live']['actualUsd']),esc(w['recommendation']['action'])+(' → '+esc(w['recommendation']['range']) if w['recommendation']['range'] else '')) for w in r['currentWindows']])
    historical=table(['Historical range','Paper W/L','Paper $','Paper units','Live W/L','Live $'],[(esc(x['window']),esc(wl(x['sinceNov1']['paper'])),cash(x['sinceNov1']['paper']['actualUsd']),f"{x['sinceNov1']['paper']['fixedStakeUnits']:+.3f}",esc(wl(x['sinceNov1']['live'])),cash(x['sinceNov1']['live']['actualUsd'])) for x in r['retiredOrWiderHistoricalWindows']])
    prefix='<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SAMMY window refresh · 17 November 2026</title><style>body{font:16px system-ui;background:#0f1721;color:#e5edf5;max-width:1450px;margin:30px auto;padding:20px}h1{font-size:28px}h2{font-size:22px}h3{font-size:16px}section{border:1px solid #304052;background:#15202d;padding:20px;border-radius:8px;margin:20px 0}p,li{line-height:1.6}.muted{color:#a3b5c7;font-size:13px}.note{border-left:3px solid #d2af61;padding-left:15px}a{color:#8ed0ff}table{border-collapse:collapse;width:100%;font-size:13px}td,th{text-align:left;padding:10px;border-bottom:1px solid #304052;vertical-align:top}th{color:#a3b5c7}.scroll{overflow:auto}summary{cursor:pointer;padding:15px 0}code{color:#9ddbb9}</style><h1>SAMMY · window refresh</h1><p><b>Review of every current window since 1 November EAT. Live settings unchanged.</b></p><p class="muted">Snapshot '+esc(r['snapshotAt'])+' UTC; entries grouped by actual entry time in Africa/Nairobi, start inclusive / end exclusive. Dollar sums preserve changing stakes. Fixed-stake units divide each recorded return by its own stake; they are not a bankroll replay.</p>'
    prefix+='<p class="note">The proposed reduced schedule is <code>'+esc(', '.join(r['paperCandidateRanges']) or 'none qualify')+'</code>. These are retrospective paper candidates. We screened '+str(r['screenedRangeCount'])+' contiguous ranges. Zero observed losses does not mean a frame cannot lose. Paper/live twins are correlated and are not pooled as independent successes.</p>'
    prefix+='<p><a href="slots.csv">All five-minute frames CSV</a> · <a href="losses.csv">Every loss CSV</a> · <a href="report.json">Full evidence JSON</a> · <a href="proposal.json">Proposed schedule</a></p><h2>Summary</h2>'+summary+'<h2>What changed since 1 November</h2>'+timeline
    suffix='<h2>Earlier or wider windows seen in the November history</h2>'+historical+'<h2>Interpretation</h2><ul><li>Recorded actual exits and current hold-to-settlement diagnostics are kept separate. An early-exit loss is still an actual loss even if holding would have won.</li><li>The early/later split is Nov 1–8 versus Nov 9 onward. Both periods were already observed; this is a stability check, not an untouched holdout.</li><li>Unknown original activation times remain unknown. First observed configuration evidence cannot establish that a range never lost before the export.</li><li>Controls such as stake, daily loss cap, exit behavior, sides and arming state are outside this proposed change.</li><li>An empty live window list means unrestricted entry. Removing all windows safely requires disarming live entries, not clearing the list.</li></ul></html>'
    (OUT/'report.html').write_text(prefix+''.join(parts)+suffix,encoding='utf-8');print(str(OUT/'report.html'))


if __name__=='__main__':main()

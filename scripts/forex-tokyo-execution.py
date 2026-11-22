"""Causal tick-snapshot execution, independent of the original next-tick replay.

No broker APIs. Future quotes never set a fill at an earlier execution time.
"""
import numpy as np


def replay(ticks,start_ms,plan,cost):
    if ticks is None or not len(ticks):return dict(status='no_quotes')
    ts=ticks['time_msc'];bid=ticks['bid'];ask=ticks['ask']
    if np.any(np.diff(ts)<0):return dict(status='invalid_order')
    if np.any(~np.isfinite(bid)|~np.isfinite(ask)|(bid<=0)|(ask<bid)):
        return dict(status='invalid_quotes')
    lag=cost['latencyMilliseconds'];fresh=plan['maxFillWaitSeconds']*1000
    pip=plan['pipSize'];slip=cost['adverseSlippagePipsPerFill']*pip
    window_end=start_ms+plan['entryWindowMinutes']*60000
    first=int(np.searchsorted(ts,start_ms,side='left'))
    previous=int(np.searchsorted(ts,start_ms,side='right'))-1
    # The upstream timer can use a recent pre-fix snapshot at the exact fix.
    if previous>=0 and start_ms-ts[previous]<=fresh and ask[previous]-bid[previous]<=plan['maxSignalSpreadPips']*pip+1e-9:
        signal=previous;signal_ms=start_ms
    else:
        eligible=np.flatnonzero((ts>=start_ms)&(ts<window_end)&((ask-bid)<=plan['maxSignalSpreadPips']*pip+1e-9))
        if not len(eligible):
            if first==len(ts) or ts[-1]<window_end:return dict(status='incomplete_entry_window')
            return dict(status='spread_skip')
        signal=int(eligible[0]);signal_ms=int(ts[signal])
        # Cannot infer that the first quote after a large opening gap is timely.
        if first==signal and ts[signal]-start_ms>fresh:return dict(status='missing_opening_coverage')
    entry_ms=signal_ms+lag
    if entry_ms>ts[-1]:return dict(status='incomplete_entry_fill')
    ei=int(np.searchsorted(ts,entry_ms,side='right'))-1
    if ei<0 or entry_ms-ts[ei]>fresh:return dict(status='entry_stale_rejection')
    stop=float(bid[signal]+plan['stopPips']*pip)
    if ask[ei]>=stop:return dict(status='entry_stop_invalid_rejection')
    entry=float(bid[ei]-slip)
    due=(signal_ms//1000)*1000+plan['holdMinutesFromSignal']*60000

    def executable(request_ms):
        when=request_ms+lag
        if when>ts[-1]:return None
        ix=int(np.searchsorted(ts,when,side='right'))-1
        delayed=False
        if ix<0 or when-ts[ix]>fresh:
            ix=int(np.searchsorted(ts,when,side='left'))
            if ix==len(ts):return None
            when=int(ts[ix])+lag
            if when>ts[-1]:return None
            ix=int(np.searchsorted(ts,when,side='right'))-1
            delayed=True
        return when,ix,delayed

    clock=executable(due)
    stop_begin=int(np.searchsorted(ts,entry_ms,side='left'))
    stop_end=int(np.searchsorted(ts,clock[0] if clock else ts[-1],side='right'))
    hits=np.flatnonzero(ask[stop_begin:stop_end]>=stop)
    stopped=None
    if len(hits):stopped=executable(int(ts[stop_begin+int(hits[0])]))
    if stopped is not None and (clock is None or stopped[0]<=clock[0]):
        exit_ms,xi,delayed=stopped;reason='stop'
    elif clock is not None:exit_ms,xi,delayed=clock;reason='clock'
    else:
        last_pnl=(entry-float(ask[-1])-slip)*plan['lots']*plan['contractUnitsPerLot']/float(bid[-1])-plan['lots']*cost['commissionRoundTripUsdPerLot']
        return dict(status='unresolved_open_position',lastKnownPnlUsd=last_pnl,signalRawMs=signal_ms,entryRawMs=entry_ms)
    # Stops can slip through their level; conservatively disallow a better fill.
    exit_price=float((max(stop,ask[xi]) if reason=='stop' else ask[xi])+slip)
    units=plan['lots']*plan['contractUnitsPerLot'];fee=plan['lots']*cost['commissionRoundTripUsdPerLot']
    gross_jpy=(entry-exit_price)*units
    conversion=float(ask[xi] if gross_jpy>=0 else bid[xi])
    pnl=gross_jpy/conversion-fee
    mark_start=ei
    mark_jpy=(entry-ask[mark_start:xi+1]-slip)*units
    marks=mark_jpy/np.where(mark_jpy>=0,ask[mark_start:xi+1],bid[mark_start:xi+1])-fee
    marks=np.r_[marks,pnl]
    gap=float(np.max(np.diff(ts[max(0,signal):xi+1]),initial=0)/1000)
    return dict(status='trade',signalRawMs=signal_ms,entryRawMs=int(entry_ms),exitRawMs=int(exit_ms),entryQuoteRawMs=int(ts[ei]),exitQuoteRawMs=int(ts[xi]),entryQuoteAgeMs=int(entry_ms-ts[ei]),exitQuoteAgeMs=int(exit_ms-ts[xi]),entry=entry,exit=exit_price,stop=stop,reason=reason,lots=plan['lots'],commissionUsd=fee,grossUsd=gross_jpy/conversion,pnlUsd=pnl,pips=(entry-exit_price)/pip,signalSpreadPips=float((ask[signal]-bid[signal])/pip),durationSeconds=(exit_ms-entry_ms)/1000,exitDelayedForFreshQuote=delayed,clockExitDelaySeconds=max(0,(exit_ms-due-lag)/1000) if reason=='clock' else 0,stopOvershootPips=max(0,(exit_price-stop)/pip) if reason=='stop' else 0,maxQuoteGapSeconds=gap,quoteGapFlag=gap>plan['maxAllowedQuoteGapSeconds'],minimumPositionEquityPnlUsd=float(marks.min()),maximumPositionEquityPnlUsd=float(max(marks.max(),0)),markPath=marks.tolist())

"""Compact source reconciliation for the public jjavi study."""
import collections
import csv
import json
import pathlib

root = pathlib.Path(__file__).resolve().parents[1] / 'data' / 'jjavi-study'
activity = json.loads((root / 'activity.json').read_text(encoding='utf-8'))
positions = list(csv.DictReader((root / 'positions.csv').open(encoding='utf-8-sig')))
summary = json.loads((root / 'summary.json').read_text(encoding='utf-8'))
tokens = {p['token_id'] for p in positions}
types = collections.defaultdict(list)
for a in activity:
    types[a['type']].append(a)
buy = [a for a in types['TRADE'] if a['side'] == 'BUY']
sell = [a for a in types['TRADE'] if a['side'] == 'SELL']
buy_cash = sum(a['usdc_size'] for a in buy)
sell_cash = sum(a['usdc_size'] for a in sell)
redeem_cash = sum(a['usdc_size'] for a in types['REDEEM'])
merge_cash = sum(a['usdc_size'] for a in types['MERGE'])
unknown = [a for a in activity if a['type'] == 'TRADE' and a['token_id'] not in tokens]
unknown_by_token = collections.defaultdict(list)
for a in unknown:
    unknown_by_token[a['token_id']].append(a)
print(json.dumps({'buy_cash': buy_cash, 'sell_cash': sell_cash, 'redeem_cash': redeem_cash, 'merge_cash': merge_cash,
                  'activity_trade_pnl': sell_cash + redeem_cash + merge_cash - buy_cash,
                  'buy_principal': sum(a['size'] * a['price'] for a in buy),
                  'sell_principal': sum(a['size'] * a['price'] for a in sell),
                  'unknown_position_activity': [{ 'token_id':token, 'title':aa[0]['title'], 'outcome':aa[0]['outcome'], 'rows':len(aa), 'buy_cash':sum(a['usdc_size'] for a in aa if a['side']=='BUY'), 'sell_cash':sum(a['usdc_size'] for a in aa if a['side']=='SELL')} for token,aa in unknown_by_token.items()]}, indent=2))
print('LARGEST POSITION CASH RECONCILIATION DIFFERENCES')
for p in sorted(positions, key=lambda p: abs(float(p['cash_vs_position_pnl'])), reverse=True)[:12]:
    print(json.dumps({k: p[k] for k in ['title','outcome','status','buy_cash','sell_cash','redeem_cash','pnl','cash_reconstruction_pnl','cash_vs_position_pnl']}))
print('BEST POSITIONS')
for p in summary['best_positions'][:7]:
    print(json.dumps({k:p[k] for k in ['title','outcome','buy_cash','weighted_buy_price','sell_cash','redeem_cash','pnl','first_buy_at']}))
print('WORST POSITIONS')
for p in summary['worst_positions'][:5]:
    print(json.dumps({k:p[k] for k in ['title','outcome','buy_cash','weighted_buy_price','sell_cash','redeem_cash','pnl','first_buy_at']}))

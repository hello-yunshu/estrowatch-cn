import unittest, datetime as dt
from engine.watch import recover_windows
class Recovery(unittest.TestCase):
    def test_backlog_advances_only_complete_window(self):
        today=dt.date(2026,12,11); state={}; prev={'sources':{'x':{'last_success':'2026-10-01'}}}; cfg={'lookback_days':14}
        result=recover_windows('x',cfg,today,state,prev,lambda c,d:{'state':'ok','coverage':'fixture'})
        self.assertEqual(result['state'],'partial'); self.assertEqual(state['recovery']['x']['start'],'2026-10-13')
    def test_partial_shrinks(self):
        state={}; today=dt.date(2026,12,11); cfg={'lookback_days':14}
        result=recover_windows('x',cfg,today,state,{},lambda c,d:{'state':'partial','coverage':'fixture'})
        self.assertEqual(state['recovery']['x']['span'],7); self.assertEqual(result['window'][0],'2026-11-28')
    def test_complete_clears_cursor(self):
        state={'recovery':{'x':{'start':'2026-12-11','span':1}}}
        self.assertEqual(recover_windows('x',{'lookback_days':14},dt.date(2026,12,11),state,{},lambda c,d:{'state':'ok','coverage':'fixture'})['state'],'ok'); self.assertEqual(state['recovery'],{})

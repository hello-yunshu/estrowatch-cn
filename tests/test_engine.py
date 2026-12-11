import sys, pathlib, unittest, datetime, tempfile, json, os
from unittest.mock import patch
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'engine'))
import watch, build
class Tests(unittest.TestCase):
    def test_dedup(self):
        c={}; i=dict(source='a',identity='b',fingerprint='c'); self.assertEqual(watch.add_candidate(c,i),watch.add_candidate(c,i)); self.assertEqual(len(c),1)
    def test_safe_js(self): self.assertNotIn('</script>',build.js({'x':'</script><img>'}))
    def test_budget(self):
        d=datetime.date(2026,12,11); state={'llm_usage':{str(d):2}}; cfg={'llm':{'daily_calls':2,'weekly_calls':8,'batch_size':4,'max_input_chars_per_call':6500,'max_output_tokens':700}}
        with patch.dict(os.environ,{'LLM_API_KEY':'fake','LLM_BASE_URL':'https://example.com','LLM_MODEL':'fake'}),patch.object(watch.SESSION,'post') as post:
            self.assertEqual(watch.llm_triage(cfg,state,{'x':{'state':'pending','source':'cninfo','title':'a','excerpt':'b'}},d)['calls'],0); post.assert_not_called()
    def test_no_key(self):
        with patch.dict(os.environ,{'LLM_API_KEY':''}): self.assertEqual(watch.llm_triage({}, {}, {}, datetime.date.today())['state'],'disabled')
    def test_page_failure(self):
        with patch.object(watch,'get',return_value=b'Access Denied'):
            with self.assertRaises(ValueError): watch.watch_page({'id':'x','url':'https://example.com'}, {}, {})
if __name__=='__main__': unittest.main()

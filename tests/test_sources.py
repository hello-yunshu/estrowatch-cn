import datetime as dt, pathlib, sys, unittest
from unittest.mock import patch
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'engine'))
import watch

LIST='''<ul>
<li><a href="/xxgk/gggs/2026/12/11/1.shtml">&middot; 关于公布雌二醇贴片挂网采购信息的通知<span>2026-12-11</span></a></li>
<li><a href="/xxgk/gggs/2026/12/10/2.shtml">&middot; 关于冠脉支架集中带量采购的通知<span>2026-12-10</span></a></li>
<li><a href="javascript:void(0)">没有日期的导航项</a></li>
<li><a href="/xxgk/gggs/2026/09/01/3.shtml">&middot; 关于雌二醇喷雾剂价格调整的通知<span>2026-09-01</span></a></li>
</ul>'''
CFG={'cninfo_keywords':['雌二醇'],'lookback_days':14}
TODAY=dt.date(2026,12,11)
SRC={'id':'smpaa','url':'https://www.smpaa.cn/xxgk/gggs/index.shtml','note':'fixture'}

class Sources(unittest.TestCase):
    def test_parse_listing_dates_and_urls(self):
        rows=watch.parse_listing(LIST,SRC['url'])
        self.assertEqual([str(r['date']) for r in rows],['2026-12-11','2026-12-10','2026-09-01'])
        self.assertEqual(rows[0]['url'],'https://www.smpaa.cn/xxgk/gggs/2026/12/11/1.shtml')
        self.assertTrue(rows[0]['title'].startswith('关于公布雌二醇'))

    def test_listing_scan_filters_window_and_keywords(self):
        c={}
        with patch.object(watch,'fetch_status',return_value=(200,LIST.encode())):
            out=watch.listing_scan(SRC,CFG,TODAY,c,set())
        self.assertEqual(out['state'],'ok'); self.assertEqual(out['candidates_seen'],1)
        pending=[v for v in c.values() if v['state']=='pending']
        self.assertEqual(len(pending),1); self.assertIn('雌二醇',pending[0]['title'])

    def test_listing_scan_skips_known_urls(self):
        c={}
        with patch.object(watch,'fetch_status',return_value=(200,LIST.encode())):
            out=watch.listing_scan(SRC,CFG,TODAY,c,{'https://www.smpaa.cn/xxgk/gggs/2026/12/11/1.shtml'})
        self.assertEqual(out['candidates_seen'],0)
        self.assertEqual([v for v in c.values() if v['state']=='pending'],[])

    def test_listing_scan_reports_blocked(self):
        with patch.object(watch,'fetch_status',return_value=(412,b'<html>\xe8\xae\xbf\xe9\x97\xae\xe9\xaa\x8c\xe8\xaf\x81</html>')):
            out=watch.listing_scan(SRC,CFG,TODAY,{},set())
        self.assertEqual(out['state'],'blocked'); self.assertEqual(out['http_status'],412)

    def test_official_probe_blocked(self):
        with patch.object(watch,'fetch_status',return_value=(202,b'<html>challenge</html>')):
            self.assertEqual(watch.official_probe({'id':'x','url':'https://example.com'})['state'],'blocked')

    def test_official_probe_reachable(self):
        with patch.object(watch,'fetch_status',return_value=(200,b'<html><body>ok</body></html>')):
            self.assertEqual(watch.official_probe({'id':'x','url':'https://example.com'})['state'],'reachable')


class Ambig:
    CFG={**CFG,'ambiguous_keywords':{'伊尔':['雌二醇','贴片','药品']}}
    def test_ambiguous_keyword_needs_drug_context(self):
        c={}
        with patch.object(watch,'fetch_status',return_value=(200,LIST.encode())):
            out=watch.listing_scan(SRC,self.CFG,TODAY,c,set())
        self.assertEqual(out['state'],'ok')
        self.assertEqual(out['candidates_seen'],1)  # 雌二醇 命中
        self.assertEqual(out['rejected'],0)

    def test_ambiguous_only_hit_is_rejected_with_reason(self):
        html=b'<ul><li><a href="/x/1.shtml">\xe4\xbc\x8a\xe5\xb0\x94\xe7\xa6\x8f\xe7\x89\xb9\xe5\x8c\xbb\xe9\x99\xa2\xe6\x8b\x9b\xe8\x81\x98\xe5\x85\xac\xe5\x91\x8a<span>2026-12-11</span></a></li></ul>'
        c={}
        with patch.object(watch,'fetch_status',return_value=(200,html)):
            out=watch.listing_scan(SRC,{**CFG,'cninfo_keywords':['\u4f0a\u5c14'],'ambiguous_keywords':{'\u4f0a\u5c14':['\u96cc\u4e8c\u9187','\u836f\u54c1']}},TODAY,c,set())
        self.assertEqual(out['candidates_seen'],0)
        self.assertEqual(out['rejected'],1)
        row=next(v for v in c.values() if v['state']=='rejected')
        self.assertIn('\u7f3a\u5c11\u836f\u54c1\u8bed\u5883',row['reason'])
        self.assertIn('rejected_at',row)

    def test_out_of_window_hit_is_rejected_with_reason(self):
        c={}
        with patch.object(watch,'fetch_status',return_value=(200,LIST.encode())):
            out=watch.listing_scan(SRC,CFG,TODAY,c,set())
        # 2026-09-01 的雌二醇条目早于窗口
        rows=[v for v in c.values() if v['state']=='rejected']
        self.assertTrue(any('\u65e9\u4e8e\u68c0\u7d22\u7a97\u53e3'==r['reason'] for r in rows))

    def test_rejected_trail_is_bounded(self):
        c={}
        for i in range(watch.MAX_REJECTED+30):
            watch.reject(c,{'source':'s','identity':str(i),'title':'t%d'%i,'url':'https://x/%d'%i},'r')
        self.assertLessEqual(sum(1 for v in c.values() if v['state']=='rejected'),watch.MAX_REJECTED)


class CninfoWindow(unittest.TestCase):
    def _resp(self,payload):
        class R:
            status_code=200
            def json(self_): return payload
        return R()

    def test_cninfo_drops_out_of_window_announcements(self):
        payload={'announcements':[
            {'announcementTitle':'\u4ed9\u742f\u5236\u836f\uff1a\u96cc\u4e8c\u9187\u7247\u6ce8\u518c\u7533\u8bf7\u53d7\u7406','announcementId':'1','adjunctUrl':'finalpage/2025-12-19/a.pdf','secName':'\u4ed9\u742f\u5236\u836f'},
            {'announcementTitle':'\u96cc\u4e8c\u9187\u5e16\u7247\u4f9b\u5e94\u53d8\u66f4','announcementId':'2','adjunctUrl':'finalpage/2026-12-10/b.pdf','secName':'\u67d0\u516c\u53f8'}],
            'hasMore':False,'totalAnnouncement':2}
        c={}
        with patch.object(watch.SESSION,'post',return_value=self._resp(payload)):
            out=watch.cninfo({**CFG,'cninfo_keywords':['\u96cc\u4e8c\u9187'],'max_pages_per_query':1,'request_interval':0},TODAY,c,{},[])
        self.assertEqual(out['state'],'ok')
        self.assertEqual(out['candidates_seen'],1)
        self.assertEqual(out['out_of_window'],1)
        self.assertTrue(any(v.get('reason')=='\u516c\u544a\u65e5\u671f\u4e0d\u5728\u68c0\u7d22\u7a97\u53e3' for v in c.values()))

if __name__=='__main__': unittest.main()

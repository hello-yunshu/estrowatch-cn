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
        self.assertEqual(len(c),1); self.assertIn('雌二醇',next(iter(c.values()))['title'])

    def test_listing_scan_skips_known_urls(self):
        c={}
        with patch.object(watch,'fetch_status',return_value=(200,LIST.encode())):
            out=watch.listing_scan(SRC,CFG,TODAY,c,{'https://www.smpaa.cn/xxgk/gggs/2026/12/11/1.shtml'})
        self.assertEqual(out['candidates_seen'],0); self.assertEqual(c,{})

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

if __name__=='__main__': unittest.main()

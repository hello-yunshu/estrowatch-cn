import sys, pathlib, unittest, html
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'engine'))
from finalize_html import finalize_probe

BASE='<!doctype html>\n<html lang="zh-CN"><head>\n<meta charset="utf-8">\n<meta name="robots" content="noindex,nofollow">\n<style>body{margin:0}</style>\n</head><body><script>/*ok*/</script></body></html>'

class Tests(unittest.TestCase):
    def test_adds_offline_csp(self):
        out=html.unescape(finalize_probe(BASE)) # 属性里的引号会被转义，浏览器读取时会还原
        self.assertIn('Content-Security-Policy',out)
        self.assertIn("default-src 'none'",out)
        self.assertIn("connect-src 'none'",out)
        self.assertIn("script-src 'sha256-",out)
    def test_stays_out_of_index(self):
        with self.assertRaises(ValueError): finalize_probe(BASE.replace('<meta name="robots" content="noindex,nofollow">\n',''))
    def test_refuses_external_script(self):
        with self.assertRaises(ValueError): finalize_probe(BASE.replace('<script>','<script src="/a.js">').replace('/*ok*/',''))
    def test_refuses_network_calls(self):
        for call in ("fetch('/x')","new WebSocket('wss://x/live')","new XMLHttpRequest()","navigator.sendBeacon('/x')"):
            with self.assertRaises(ValueError): finalize_probe(BASE.replace('/*ok*/',call))
    def test_requires_single_inline_script(self):
        with self.assertRaises(ValueError): finalize_probe(BASE.replace('</body>','<script>/*two*/</script></body>'))
if __name__=='__main__': unittest.main()

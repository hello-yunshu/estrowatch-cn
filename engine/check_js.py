"""Check generated scripts and the published CSP; no browser or network required."""
from pathlib import Path
from html.parser import HTMLParser
import base64, hashlib, html as htmllib, re, subprocess, tempfile
ROOT=Path(__file__).resolve().parents[1]
DIST=ROOT/'dist'

class Scripts(HTMLParser):
    active=False
    scripts=[]
    srcs=[]
    def __init__(self):
        super().__init__()
        # 类属性是共享的：每个实例必须拿到自己的容器，否则第二次 feed 会累加上一次的结果。
        self.scripts=[]; self.srcs=[]; self.active=False
    def handle_starttag(self,tag,attrs):
        if tag!='script': return
        d=dict(attrs)
        if d.get('src'):
            self.srcs.append(d['src']); self.active=False
        else:
            self.active=True; self.scripts.append('')
    def handle_endtag(self,tag):
        if tag=='script': self.active=False
    def handle_data(self,data):
        if self.active: self.scripts[-1]+=data

page=(DIST/'index.html').read_text()
p=Scripts(); p.feed(page)
if not p.scripts: raise ValueError('No scripts found')
if 'number-flow.js' not in p.srcs: raise ValueError('Missing self-hosted number-flow.js reference')
if not (DIST/'number-flow.js').is_file(): raise ValueError('Missing built number-flow.js')

with tempfile.TemporaryDirectory() as d:
    for i,s in enumerate(p.scripts):
        f=Path(d)/f'{i}.js'; f.write_text(s); subprocess.run(['node','--check',str(f)],check=True)
    subprocess.run(['node','--check',str(DIST/'number-flow.js')],check=True)

# The published CSP must hash exactly the inline scripts that shipped.
m=re.search(r'<meta http-equiv="Content-Security-Policy" content="([^"]+)"',page)
if not m: raise ValueError('Missing Content-Security-Policy')
policy=htmllib.unescape(m.group(1))
for s in p.scripts:
    digest=base64.b64encode(hashlib.sha256(s.encode('utf-8')).digest()).decode()
    if "'sha256-"+digest+"'" not in policy: raise ValueError('CSP hash mismatch for inline script')
if "script-src 'self'" not in policy: raise ValueError('CSP must allow same-origin scripts')
if "connect-src" not in policy: raise ValueError('CSP must declare connect-src')

# 触觉自检页：同样要过语法检查，且必须自己声明「不联网」的最严 CSP。
probe_file=DIST/'haptic.html'
if not probe_file.is_file(): raise ValueError('Missing built haptic.html')
probe=probe_file.read_text()
pp=Scripts(); pp.feed(probe)
if len(pp.scripts)!=1 or pp.srcs: raise ValueError('haptic.html must ship exactly one inline script and no external script')
if 'count.json' in probe or '/live' in probe or '/wishes' in probe: raise ValueError('haptic.html must not reference counting endpoints')
with tempfile.TemporaryDirectory() as d:
    f=Path(d)/'probe.js'; f.write_text(pp.scripts[0]); subprocess.run(['node','--check',str(f)],check=True)
pm=re.search(r'<meta http-equiv="Content-Security-Policy" content="([^"]+)"',probe)
if not pm: raise ValueError('haptic.html missing Content-Security-Policy')
ppol=htmllib.unescape(pm.group(1))
if "'sha256-"+base64.b64encode(hashlib.sha256(pp.scripts[0].encode('utf-8')).digest()).decode()+"'" not in ppol:
    raise ValueError('CSP hash mismatch for haptic.html')
for needle in ("default-src 'none'","connect-src 'none'","img-src 'none'"):
    if needle not in ppol: raise ValueError('haptic.html CSP must stay offline-only: '+needle)
print('probe ok: haptic.html inline script checked, offline CSP verified')
print('scripts ok:',len(p.scripts),'inline +',len(p.srcs),'external; CSP hashes verified')

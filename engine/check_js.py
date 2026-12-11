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
print('scripts ok:',len(p.scripts),'inline +',len(p.srcs),'external; CSP hashes verified')

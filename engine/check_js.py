"""Check generated inline scripts with Node.js; no browser or network required."""
from pathlib import Path
from html.parser import HTMLParser
import subprocess, tempfile
class Scripts(HTMLParser):
    active=False
    scripts=[]
    def handle_starttag(self,tag,attrs):
        if tag=='script': self.active=True; self.scripts.append('')
    def handle_endtag(self,tag):
        if tag=='script': self.active=False
    def handle_data(self,data):
        if self.active: self.scripts[-1]+=data
p=Scripts(); p.feed((Path(__file__).resolve().parents[1]/'dist/index.html').read_text())
if not p.scripts: raise ValueError('No scripts found')
with tempfile.TemporaryDirectory() as d:
    for i,s in enumerate(p.scripts):
        f=Path(d)/f'{i}.js'; f.write_text(s); subprocess.run(['node','--check',str(f)],check=True)

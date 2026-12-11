import csv, json, os, re, pathlib, shutil, xml.etree.ElementTree as ET, datetime as dt
from email.utils import format_datetime
try: from finalize_html import finalize_html, finalize_probe
except ImportError: from engine.finalize_html import finalize_html, finalize_probe
ROOT=pathlib.Path(__file__).resolve().parents[1]
def read(n): return json.loads((ROOT/'data'/f'{n}.json').read_text())
def js(v): return json.dumps(v,ensure_ascii=False).replace('<','\\u003c').replace('>','\\u003e').replace('&','\\u0026').replace('\u2028','\\u2028').replace('\u2029','\\u2029')
def validate(products,events,status):
    from urllib.parse import urlsplit
    if not isinstance(products,list) or not products or not isinstance(events,list) or not isinstance(status,dict):
        raise ValueError('Invalid data containers')
    ids=set(); keys=set()
    fields=('id','n','c','type','color','s','next','date','desc','e','ref','url')
    for rows,is_event in ((products,False),(events,True)):
        for row in rows:
            if not isinstance(row,dict) or any(not isinstance(row.get(k),str) or not row[k].strip() for k in fields):
                raise ValueError('Missing or invalid required fields')
            ident=row['id']; url=urlsplit(row['url'])
            if not re.fullmatch(r'[a-z0-9][a-z0-9_-]*',ident) or row['color'] not in ('patch','spray','combo','supply') or url.scheme!='https' or not url.hostname or url.username or url.password:
                raise ValueError('Invalid identity, color or evidence URL: '+ident)
            if not re.fullmatch(r'\d{4}\.\d{2}\.\d{2}',row['date']): raise ValueError('Invalid date: '+ident)
            dt.datetime.strptime(row['date'],'%Y.%m.%d')
            if is_event:
                key=row.get('eventId')
                if ident not in ids or not isinstance(key,str) or not key.strip() or key in keys: raise ValueError('Invalid or duplicate event ID')
                keys.add(key)
            else:
                if ident in ids: raise ValueError('Duplicate product ID: '+ident)
                ids.add(ident)
def load_wish_snapshot():
    """Optional explicit snapshot input; ordinary local builds stay offline."""
    path=os.getenv('WISH_SNAPSHOT_FILE','')
    if not path: return None
    try: from wish_snapshot import read_snapshot
    except ImportError: from engine.wish_snapshot import read_snapshot
    try:
        snapshot=read_snapshot(path)
    except FileNotFoundError:
        # A first deployment with neither an old static snapshot nor a valid
        # Worker read may intentionally build with wishSnapshot=null.
        return None
    source=os.getenv('WISH_SOURCE_SHA') or os.getenv('GITHUB_SHA','')
    if source: snapshot={**snapshot,'sourceSha':source}
    return snapshot

def build():
    products,events,status=read('products'),read('events'),read('status')
    validate(products,events,status)
    from urllib.parse import urlsplit
    for key in ('COUNTER_URL','COUNT_SNAPSHOT_URL','SITE_URL'):
        value=os.getenv(key,'')
        if value:
            u=urlsplit(value)
            if u.scheme!='https' or not u.hostname or u.username or u.password or u.fragment or u.query: raise ValueError('Invalid '+key)
    # 实时读取地址：只接受 wss://<host>/live，拒绝端口外的路径、凭据与查询串。
    ws=os.getenv('COUNT_WS_URL','')
    if ws:
        u=urlsplit(ws)
        if u.scheme!='wss' or not u.hostname or u.username or u.password or u.fragment or u.query or u.path!='/live':
            raise ValueError('Invalid COUNT_WS_URL')
    wish_snapshot=load_wish_snapshot()
    status={**status,'counterUrl':os.getenv('COUNTER_URL',''),'snapshotUrl':os.getenv('COUNT_SNAPSHOT_URL',''),'wsUrl':ws,'wishSnapshot':wish_snapshot,'lastPublished':max(e['date'] for e in products+events),'rss':bool(os.getenv('SITE_URL'))}
    template=(ROOT/'site/index.template.html').read_text();
    if template.count('/* DATA_START */')!=1 or template.count('/* DATA_END */')!=1: raise ValueError('Invalid template data markers')
    data='/* DATA_START */\nconst rawProducts = '+js(products)+';\nconst rawEvents = '+js(events)+';\nconst monitor = '+js(status)+';\n/* DATA_END */'
    site=os.getenv('SITE_URL','').rstrip('/')
    out=ROOT/'dist'; os.makedirs(out,exist_ok=True)
    page=re.sub(r'/\* DATA_START \*/.*?/\* DATA_END \*/',lambda _:data,template,flags=re.S)
    (out/'index.html').write_text(finalize_html(page,site+'/',os.getenv('COUNTER_URL',''),os.getenv('COUNT_SNAPSHOT_URL',''),ws) if site else page)
    # 独立触觉自检页：实体 iPhone 手工验证原生 switch 用，绝不联网（CSP default-src/connect-src 均为 none）。
    (out/'haptic.html').write_text(finalize_probe((ROOT/'site/haptic-test.html').read_text()))
    (out/'.nojekyll').touch(); (out/'status.json').write_text(json.dumps(status,ensure_ascii=False,indent=2))
    if wish_snapshot is not None:
        (out/'wish-snapshot.json').write_text(json.dumps(wish_snapshot,ensure_ascii=False,separators=(',',':'))+'\n')
    else:
        (out/'wish-snapshot.json').unlink(missing_ok=True)
    (out/'products.json').write_text(json.dumps(products,ensure_ascii=False,indent=2)); (out/'events.json').write_text(json.dumps(events,ensure_ascii=False,indent=2))
    for asset in ('favicon.ico','logo.svg'):
        if (ROOT/'assets'/asset).exists(): shutil.copyfile(ROOT/'assets'/asset,out/asset)
    # 自托管 NumberFlow（固定版本、MIT），构建时复制到站点根，运行时不访问任何 CDN。
    for src_name,dest_name in (('vendor/number-flow.js','number-flow.js'),('vendor/number-flow.LICENSE.md','number-flow.LICENSE.md')):
        src=ROOT/'assets'/src_name
        if not src.exists(): raise ValueError('Missing vendored asset: '+src_name)
        shutil.copyfile(src,out/dest_name)
    html=(out/'index.html').read_text()
    pro=out/'professional'; os.makedirs(pro,exist_ok=True)
    pro_page=html.replace('<head>','<head><base href="../">',1)
    # 专业页独立 canonical/OG，base 必须在相对资源之前。
    pro_page=re.sub(r'<link rel="canonical" href="[^"]*">','<link rel="canonical" href="'+site+'/professional/">',pro_page,count=1) if site else pro_page
    pro_page=pro_page.replace('<meta property="og:url" content="'+site+'/">','<meta property="og:url" content="'+site+'/professional/">') if site else pro_page
    (pro/'index.html').write_text(pro_page)
    with (out/'products.csv').open('w',encoding='utf-8-sig',newline='') as f:
        writer=csv.DictWriter(f,fieldnames=sorted(set().union(*(r.keys() for r in products)))); writer.writeheader()
        for row in products: writer.writerow({k:("'"+v if isinstance(v,str) and v.startswith(('=','+','-','@','\t','\r')) else v) for k,v in row.items()})
    if not site: (out/'rss.xml').unlink(missing_ok=True)
    if site:
        rss=ET.Element('rss',version='2.0'); ch=ET.SubElement(rss,'channel')
        for k,v in [('title','EstroWatch CN'),('link',site+'/'),('description','中国雌激素动态追踪')]: ET.SubElement(ch,k).text=v
        for e in sorted(events,key=lambda e:e['date'],reverse=True):
            item=ET.SubElement(ch,'item')
            for k,v in [('title',e['n']+' · '+e['s']),('link',e['url']),('description',e['desc']),('pubDate',format_datetime(dt.datetime.strptime(e['date'],'%Y.%m.%d').replace(tzinfo=dt.timezone.utc)))]: ET.SubElement(item,k).text=v
            ET.SubElement(item,'guid',isPermaLink='false').text=e['eventId']
        ET.ElementTree(rss).write(out/'rss.xml',encoding='utf-8',xml_declaration=True)
if __name__=='__main__': build()

"""Call after injecting DATA markers and adding the professional page base tag."""
import base64, hashlib, html, re
from urllib.parse import urlsplit

def _origin(url):
    u=urlsplit(url)
    if u.scheme!='https' or not u.hostname or u.username or u.password or u.fragment or u.query:
        raise ValueError('Invalid HTTPS URL')
    return 'https://'+u.netloc

def _ws_origin(url):
    u=urlsplit(url)
    if u.scheme!='wss' or not u.hostname or u.username or u.password or u.fragment or u.query or u.path!='/live':
        raise ValueError('Invalid WSS URL')
    return 'wss://'+u.netloc

def finalize_html(text, canonical, counter_url, snapshot_url, ws_url=''):
    if 'const PREVIEW = false;' not in text or 'id="wish-preview-scale"' in text:
        raise ValueError('Refusing to publish preview HTML')
    _origin(canonical)
    allowed=sorted({_origin(url) for url in (counter_url,snapshot_url) if url})
    # connect-src 精确放行自有的实时端点，不加通配符、不开 unsafe-eval。
    if ws_url:
        allowed.append(_ws_origin(ws_url))
    scripts=re.findall(r'<script>(.*?)</script>',text,re.S)
    if not scripts: raise ValueError('Missing inline script')
    hashes=' '.join("'sha256-"+base64.b64encode(hashlib.sha256(s.encode('utf-8')).digest()).decode()+"'" for s in scripts)
    policy="default-src 'self'; script-src 'self' "+hashes+"; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' "+' '.join(allowed)+"; object-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'self'"
    esc=lambda x:html.escape(x,quote=True)
    meta='<meta http-equiv="Content-Security-Policy" content="'+esc(policy)+'"><link rel="canonical" href="'+esc(canonical)+'"><meta property="og:url" content="'+esc(canonical)+'"><meta property="og:title" content="EstroWatch CN · 中国雌激素动态追踪"><meta property="og:description" content="关注新产品，记录每一步进展。">'
    return text.replace('<head>','<head>'+meta,1)

# 独立的触觉自检页：给实体 iPhone 手工验证用，必须绝不联网，也不需要任何外链资源。
# 因此这里给的是最严的 CSP（default-src 'none' + connect-src 'none'），并在构建时拒绝
# 任何网络调用痕迹，避免自检页悄悄变成第二个数据上报入口。
_NET_CALL=re.compile(r'\bfetch\s*\(|new\s+WebSocket\s*\(|XMLHttpRequest|sendBeacon|importScripts')
def finalize_probe(text):
    if '<script src=' in text or '<link rel="stylesheet"' in text:
        raise ValueError('Refusing to publish a probe page with external resources')
    scripts=re.findall(r'<script>(.*?)</script>',text,re.S)
    if len(scripts)!=1: raise ValueError('Probe page must ship exactly one inline script')
    if _NET_CALL.search(scripts[0]): raise ValueError('Probe page must not perform network calls')
    digest=base64.b64encode(hashlib.sha256(scripts[0].encode('utf-8')).digest()).decode()
    if '<meta name="robots" content="noindex,nofollow">' not in text:
        raise ValueError('Probe page must stay out of search indexes')
    policy=("default-src 'none'; script-src 'sha256-"+digest+"'; style-src 'unsafe-inline'; "
            "img-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'")
    esc=lambda x:html.escape(x,quote=True)
    return text.replace('<head>','<head><meta http-equiv="Content-Security-Policy" content="'+esc(policy)+'">',1)

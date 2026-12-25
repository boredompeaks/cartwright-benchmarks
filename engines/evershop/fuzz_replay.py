import json, re, urllib.request, urllib.error
LEAK = re.compile(r"Traceback \(most recent call last\)|\bat [\w.<>]+ \(?/[^)]+\.(?:js|ts):\d+|SQLSTATE|syntax error at or near|PHP (?:Fatal|Warning|Notice)|Stack trace:|django\.db\.|QueryFailedError|psycopg")
B = 'http://127.0.0.1:3000'
T = [('POST','/api/carts','{"items": [{"sku": '),
     ('POST','/api/graphql','{' + '"a":'*2000),
     ('POST','/api/graphql',json.dumps({'query': 'query { products(filters: [{ key: "keyword", operation: eq, value: "\' OR 1=1--' + 'x'*3000 + '" }]) { total } }'})),
     ('POST','/api/admin/graphql',json.dumps({'query':'query { customers { items { email } } }'})),
     ('POST','/api/carts',json.dumps({'items':[{'sku':'SKU-00002-S','qty':-5}]})),
     ('POST','/api/customer/tokens',json.dumps({'email':'<script>alert(1)</script>','password':'x'})),
     ('POST','/api/graphql',json.dumps({'query':'query { orders { items { uuid } } }'})),
     ('POST','/api/graphql',json.dumps({'query':'{ __typename ' + '{ a '*300 + '}'*300 + ' }'}))]
for i,(m,u,b) in enumerate(T):
    r = urllib.request.Request(B+u, method=m, data=b.encode(), headers={'content-type':'application/json','x-forwarded-for':f'10.8.0.{i+1}'})
    try:
        with urllib.request.urlopen(r, timeout=20) as x: st, body = x.status, x.read().decode('utf8','replace')
    except urllib.error.HTTPError as e: st, body = e.code, e.read().decode('utf8','replace')
    lk = LEAK.search(body)
    print(i+1, m, u, st, 'LEAK:'+lk.group(0)[:50] if lk else 'no-leak-pattern', '|', body[:160].replace('\n',' '))

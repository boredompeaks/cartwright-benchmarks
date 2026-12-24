import json, urllib.request
def mk():
    st = {'tok': None}
    def q(query, v=None):
        rq = urllib.request.Request('http://127.0.0.1:3000/shop-api', data=json.dumps({'query': query, 'variables': v or {}}).encode(),
             headers={'content-type': 'application/json', **({'authorization': 'Bearer ' + st['tok']} if st['tok'] else {})})
        r = urllib.request.urlopen(rq); t = r.headers.get('vendure-auth-token'); st['tok'] = t or st['tok']; return json.loads(r.read())
    return q
def gw(path):
    return json.loads(urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:9099' + path, data=b'{}', headers={'content-type': 'application/json'})).read())
vid = mk()('query { product(slug: "race-product-03") { variants { id sku stockLevel } } }')['data']['product']['variants'][0]
print('variant', vid)
a = {'fullName': 'A B', 'streetLine1': '1 MG Road', 'city': 'Mumbai', 'postalCode': '400001', 'countryCode': 'IN', 'province': 'Maharashtra', 'phoneNumber': '+919800000000'}
for n in range(7):
    q = mk()
    r = q('mutation A($v: ID!) { addItemToOrder(productVariantId: $v, quantity: 1) { ... on Order { code } ... on ErrorResult { errorCode message } } }', {'v': vid['id']})['data']['addItemToOrder']
    if 'errorCode' in r: print(n, 'add refused', r); continue
    q('mutation S($cu: CreateCustomerInput!, $a: CreateAddressInput!) { setCustomerForOrder(input: $cu) { ... on Order { id } } setOrderShippingAddress(input: $a) { ... on Order { id } } }', {'cu': {'emailAddress': f'seq{n}@bench.example', 'firstName': 'A', 'lastName': 'B'}, 'a': a})
    m = q('query { eligibleShippingMethods { id } }')['data']['eligibleShippingMethods'][0]['id']
    q('mutation M($m: [ID!]!) { setOrderShippingMethod(shippingMethodId: $m) { ... on Order { id } } }', {'m': [m]})
    t = q('mutation { t: transitionOrderToState(state: "ArrangingPayment") { ... on Order { state } ... on ErrorResult { errorCode message } } i: createBenchPaymentIntent { intentId } }')['data']
    if not t['i']: print(n, 'transition', t['t']); continue
    gw(f"/v1/intents/{t['i']['intentId']}/confirm")
    p = q('mutation F($i: String!) { addPaymentToOrder(input: { method: "bench-gateway", metadata: { intentId: $i } }) { ... on Order { code state } ... on ErrorResult { errorCode message } } }', {'i': t['i']['intentId']})['data']['addPaymentToOrder']
    st = mk()('query { product(slug: "race-product-03") { variants { stockLevel } } }')['data']['product']['variants'][0]['stockLevel']
    print(n, 'paid' if p.get('state') == 'PaymentSettled' else p, 'stockLevel after:', st)

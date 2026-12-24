"""Hand check of EverShop's stock and coupon behaviour, outside k6: plain HTTP, one request per step, no retries.
Run against a freshly restored smoke snapshot with the app and the mock gateway up:  python3 race_verification.py
Uses race items RACE-04 (one buyer at a time), RACE-05 (20 checkouts at once) and coupons ONCE0xx (single use)."""
import json, sys, threading, urllib.request, urllib.error

B = 'http://127.0.0.1:3000/api'; GW = 'http://127.0.0.1:9099'
ADDR = {'recipient': 'A B', 'telephone': '+919800000000', 'address_line_1': '1 MG Road', 'locality': 'Mumbai',
        'administrative_area': 'IN-MH', 'country': 'IN', 'postal_code': '400001'}

# each shopper has its own client address (EverShop limits /api to 120 requests a minute per address), as in the harness
_ip = threading.local()
def as_shopper(n): _ip.v = f'10.9.{(n // 250) % 250}.{n % 250 + 1}'

def req(method, url, body=None):
    r = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode(),
                               headers={'content-type': 'application/json', 'x-forwarded-for': getattr(_ip, 'v', '10.9.0.1')})
    try:
        with urllib.request.urlopen(r, timeout=30) as x: return x.status, json.loads(x.read() or b'null')
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b'null')

def uuid(h): return f'{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}'

def gql(q): return req('POST', B + '/graphql', {'query': q})[1]

def stock(sku):
    d = gql('query { products(filters: [{key: "sku", operation: in, value: "%s"}]) { items { sku inventory { isInStock } } } }' % sku)
    return d

def cart_ready(sku, n, coupon=None):
    """a guest cart with one unit of sku, addresses and shipping set, and the coupon if given; returns (cart id, notes)"""
    as_shopper(n)
    s, d = req('POST', B + '/carts', {'items': [{'sku': sku, 'qty': 1}]})
    if s != 200: return None, f'add refused {s} {d}'
    cid = uuid(d['data']['cartId'])
    for t in ('shipping', 'billing'): req('POST', f'{B}/carts/{cid}/addresses', {'type': t, 'address': ADDR})
    m = gql('query { cart(id: "%s") { availableShippingMethods { code } } }' % cid)['data']['cart']['availableShippingMethods'][0]['code']
    req('POST', f'{B}/carts/{cid}/shippingMethods', {'provider_code': 'core', 'method_code': m})
    note = ''
    if coupon:
        s, d = req('POST', f'{B}/carts/{cid}/coupons', {'coupon': coupon}); note = f'coupon {s}' + ('' if s == 200 else f" {d.get('error', {}).get('message', '')[:60]}")
    return cid, note

def checkout(cid, n):
    as_shopper(n)
    s, d = req('POST', f'{B}/carts/{cid}/checkout', {'cart_id': cid, 'paymentMethod': 'bench_gateway', 'customer': {'email': f'race{n}@bench.example'}})
    return (d['data'] if s == 200 else None), (s, (d or {}).get('error', {}).get('message', '')[:80])

def pay(order):
    as_shopper(int(order['order_id']))
    s, i = req('POST', B + '/bench/payment-intents', {'order_id': order['uuid']})
    if s != 200: return f'intent {s}'
    iid = i['data']['intentId']; req('POST', f'{GW}/v1/intents/{iid}/confirm', {})
    s, p = req('POST', B + '/bench/payment-confirm', {'order_id': order['uuid'], 'intent_id': iid})
    return (p.get('data') or {}).get('payment_status') or f'confirm {s} {p}'

def qty(sku, psql):
    return psql(f"select qty from product_inventory where product_inventory_product_id=(select product_id from product where sku='{sku}')")

def main(psql):
    print('== 1. one buyer at a time, RACE-04 (stock 5)')
    for n in range(7):
        cid, note = cart_ready('RACE-04', n)
        if not cid: print(n, note); continue
        o, why = checkout(cid, n)
        if not o: print(n, 'checkout refused', why); continue
        print(n, 'order', o['order_number'], pay(o), 'qty after:', qty('RACE-04', psql))
    print('== 2. 20 checkouts at the same moment, RACE-05 (stock 5), then each paid one at a time')
    carts = [cart_ready('RACE-05', 100 + n) for n in range(20)]
    print('carts made:', sum(1 for c, _ in carts if c), 'refused at add:', [w for c, w in carts if not c][:3])
    res = [None] * len(carts); go = threading.Barrier(len([c for c, _ in carts if c]))
    def run(k, cid):
        go.wait(); res[k] = checkout(cid, 100 + k)
    ts = [threading.Thread(target=run, args=(k, c)) for k, (c, _) in enumerate(carts) if c]
    for t in ts: t.start()
    for t in ts: t.join()
    made = [o for o, _ in (r for r in res if r) if o]
    print('orders made:', len(made), 'refused:', sorted({str(w) for o, w in (r for r in res if r) if not o})[:4], 'qty now:', qty('RACE-05', psql))
    print('paid:', sum(1 for o in made if pay(o) == 'bench_captured'), 'qty after paying:', qty('RACE-05', psql))
    print('== 2b. 20 checkouts 40 ms apart, RACE-06 (stock 5), so that order numbers do not collide, then each paid')
    import time
    carts = [cart_ready('RACE-06', 200 + n)[0] for n in range(20)]
    res = [None] * 20
    def run2(k, cid): time.sleep(0.04 * k); res[k] = checkout(cid, 200 + k)
    ts = [threading.Thread(target=run2, args=(k, c)) for k, c in enumerate(carts)]
    for t in ts: t.start()
    for t in ts: t.join()
    made = [o for o, _ in res if o]
    print('orders made:', len(made), 'refused:', sorted({str(w) for o, w in res if not o})[:3], 'qty now:', qty('RACE-06', psql))
    print('paid:', sum(1 for o in made if pay(o) == 'bench_captured'), 'qty after paying:', qty('RACE-06', psql))
    print('== 2c. one cart submitted twice at the same moment (double click)')
    cid, _ = cart_ready('SKU-00020-S', 400); two = [None, None]; g2 = threading.Barrier(2)
    def run3(k): g2.wait(); two[k] = checkout(cid, 400)
    ts = [threading.Thread(target=run3, args=(k,)) for k in (0, 1)]
    for t in ts: t.start()
    for t in ts: t.join()
    print('answers:', [('order ' + o['order_number']) if o else w for o, w in two], 'orders for this cart:',
          psql(f"select count(*) from \"order\" where cart_id=(select cart_id from cart where uuid='{cid}')"))
    print('== 2d. five carts, each submitted twice 30 ms apart')
    for j in range(5):
        cid, _ = cart_ready(f'SKU-000{40 + j}-M', 410 + j); two = [None, None]
        def run4(k): time.sleep(0.03 * k); two[k] = checkout(cid, 410 + j)
        ts = [threading.Thread(target=run4, args=(k,)) for k in (0, 1)]
        for t in ts: t.start()
        for t in ts: t.join()
        print('  cart', j + 1, [('order ' + o['order_number']) if o else str(w)[:70] for o, w in two], 'orders for this cart:',
              psql(f"select count(*) from \"order\" where cart_id=(select cart_id from cart where uuid='{cid}')"))
    print('== 3. a single-use coupon')
    a, na = cart_ready('SKU-00010-S', 300, 'ONCE003'); b, nb = cart_ready('SKU-00011-S', 301, 'ONCE003'); c, nc = cart_ready('SKU-00012-S', 302, 'ONCE003')
    print('applied to 3 open carts:', na, nb, nc)
    for k, cid in enumerate((a, b, c)):
        o, why = checkout(cid, 300 + k)
        print('  cart', k + 1, 'checkout', 'order ' + o['order_number'] + ' coupon=' + str(o.get('coupon')) + ' ' + pay(o) if o else why)
    print('  used_time:', psql("select used_time from coupon where coupon='ONCE003'"))
    d, nd = cart_ready('SKU-00013-S', 303, 'ONCE003'); print('  applied after the paid uses:', nd)
    print('== 3c. a single-use coupon on 10 carts, checked out 40 ms apart, then each paid')
    carts = [cart_ready(f'SKU-000{50 + n}-M', 500 + n, 'ONCE005') for n in range(10)]
    res = [None] * 10
    def run5(k, cid): time.sleep(0.04 * k); res[k] = checkout(cid, 500 + k)
    ts = [threading.Thread(target=run5, args=(k, c)) for k, (c, _) in enumerate(carts) if c]
    for t in ts: t.start()
    for t in ts: t.join()
    made = [o for o, _ in (r for r in res if r) if o]
    print('  orders made:', len(made), 'with the coupon:', sum(1 for o in made if o.get('coupon') == 'ONCE005'),
          'paid with it:', sum(1 for o in made if o.get('coupon') == 'ONCE005' and pay(o) == 'bench_captured'),
          'used_time:', psql("select used_time from coupon where coupon='ONCE005'"))
    print('== 3b. a single-use coupon on an order that is never paid')
    e, ne = cart_ready('SKU-00014-S', 304, 'ONCE004'); o, why = checkout(e, 304)
    print('  unpaid order', o and o['order_number'], 'used_time:', psql("select used_time from coupon where coupon='ONCE004'"))
    f, nf = cart_ready('SKU-00015-S', 305, 'ONCE004'); print('  another shopper applies it:', nf)

if __name__ == '__main__':
    import subprocess
    def psql(q):
        return subprocess.run(['docker', 'exec', '-i', 'bench-evershop-db-1', 'psql', '-X', '-At', '-U', 'evershop', '-d', 'evershop', '-c', q],
                              capture_output=True, text=True).stdout.strip()
    main(psql)

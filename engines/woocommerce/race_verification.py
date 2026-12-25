"""Hand check of WooCommerce's stock and coupon behaviour, outside k6: plain HTTP through the Store API, one request per
step, no retries. Run against a freshly restored smoke snapshot with the app and the mock gateway (port 9099) up:
python3 race_verification.py. Uses race items RACE-04/05/06 (stock 5) and coupons ONCE00x (single use)."""
import json, subprocess, threading, time, urllib.request, urllib.error

B = 'http://127.0.0.1:3000/wp-json/wc/store/v1'; GW = 'http://127.0.0.1:9099'
ADDR = {'first_name': 'A', 'last_name': 'B', 'address_1': '1 MG Road', 'city': 'Mumbai', 'state': 'MH', 'postcode': '400001',
        'country': 'IN', 'phone': '+919800000000'}

def sql(q):
    return subprocess.run(['docker', 'exec', '-i', 'bench-woocommerce-db-1', 'sh', '-c', 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -N -B -uroot wordpress'],
                          input=q, capture_output=True, text=True).stdout.strip()

def req(method, url, body=None, token=None):
    h = {'content-type': 'application/json', **({'Cart-Token': token} if token else {})}
    r = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode(), headers=h)
    try:
        with urllib.request.urlopen(r, timeout=30) as x: return x.status, json.loads(x.read() or b'null'), x.headers.get('Cart-Token')
    except urllib.error.HTTPError as e:
        try: d = json.loads(e.read() or b'null')
        except ValueError: d = None
        return e.code, d, None

VID = {}
def vid(sku):
    if sku not in VID: VID[sku] = int(sql(f"select post_id from wp_postmeta where meta_key='_sku' and meta_value='{sku}'"))
    return VID[sku]
def qty(sku): return sql(f"select meta_value from wp_postmeta where post_id={vid(sku)} and meta_key='_stock'")
def held(sku): return sql(f"select coalesce(sum(stock_quantity),0) from wp_wc_reserved_stock where product_id={vid(sku)} and expires > utc_timestamp()")
def err(d): return (d or {}).get('code') or str(d)[:60]

def cart_ready(sku, n, coupon=None):
    """a guest cart with one unit of sku, the address and shipping set, and the coupon if given; returns (token, note)"""
    s, d, t = req('GET', B + '/cart')
    s, d, _ = req('POST', B + '/cart/add-item', {'id': vid(sku), 'quantity': 1}, t)
    if s != 201 and s != 200: return None, f'add refused {s} {err(d)}'
    req('POST', B + '/cart/update-customer', {'billing_address': {**ADDR, 'email': f'race{n}@bench.example'}, 'shipping_address': ADDR}, t)
    note = ''
    if coupon:
        s, d, _ = req('POST', B + '/cart/apply-coupon', {'code': coupon}, t); note = f'coupon {s}' + ('' if s == 200 else ' ' + err(d))
    return t, note

def checkout(t, n):
    s, d, _ = req('POST', B + '/checkout', {'billing_address': {**ADDR, 'email': f'race{n}@bench.example'}, 'shipping_address': ADDR,
                                            'payment_method': 'bench_gateway', 'payment_data': []}, t)
    if s != 200 or not (d or {}).get('order_id'): return None, (s, err(d))
    iid = next((x['value'] for x in d['payment_result']['payment_details'] if x['key'] == 'intent_id'), None)
    return {'order_id': d['order_id'], 'order_key': d['order_key'], 'intent': iid}, None

def pay(o):
    req('POST', f"{GW}/v1/intents/{o['intent']}/confirm", {})
    s, d, _ = req('POST', 'http://127.0.0.1:3000/wp-json/bench/v1/payment-confirm', {'order_id': o['order_id'], 'order_key': o['order_key'], 'intent_id': o['intent']})
    return (d or {}).get('status') or f'confirm {s} {err(d)}'

def at_once(carts, n0, gap=0.0):
    res = [None] * len(carts); go = threading.Barrier(len(carts))
    def run(k, t):
        go.wait(); time.sleep(gap * k); res[k] = checkout(t, n0 + k)
    ts = [threading.Thread(target=run, args=(k, t)) for k, t in enumerate(carts)]
    for x in ts: x.start()
    for x in ts: x.join()
    return [o for o, _ in res if o], sorted({str(w) for o, w in res if not o})[:4]

def coupon_uses(code): return sql(f"select meta_value from wp_postmeta where meta_key='usage_count' and post_id=(select ID from wp_posts where post_type='shop_coupon' and post_title='{code.lower()}')")

def main():
    print('== 1. one buyer at a time, RACE-04 (stock 5)')
    for n in range(7):
        t, note = cart_ready('RACE-04', n)
        if not t: print(n, note); continue
        o, why = checkout(t, n)
        if not o: print(n, 'checkout refused', why); continue
        print(n, 'order', o['order_id'], pay(o), 'stock after:', qty('RACE-04'))
    for name, sku, gap, n0 in (('2. 20 checkouts at the same moment', 'RACE-05', 0, 100), ('2b. 20 checkouts 40 ms apart', 'RACE-06', 0.04, 200)):
        print(f'== {name}, {sku} (stock 5), then each paid one at a time')
        carts = [cart_ready(sku, n0 + n) for n in range(20)]
        made, refused = at_once([t for t, _ in carts if t], n0, gap)
        print('carts made:', sum(1 for t, _ in carts if t), 'orders made:', len(made), 'refused:', refused, 'stock now:', qty(sku), 'held:', held(sku))
        print('paid:', sum(1 for o in made if pay(o) in ('processing', 'completed')), 'stock after paying:', qty(sku))
    print('== 2c. one cart submitted twice at the same moment, then five carts submitted twice 30 ms apart')
    for j, gap in enumerate((0, .03, .03, .03, .03, .03)):
        t, _ = cart_ready(f'SKU-000{40 + j}-M', 410 + j)
        two = [None, None]; g = threading.Barrier(2)
        def run(k): g.wait(); time.sleep(gap * k); two[k] = checkout(t, 410 + j)
        ts = [threading.Thread(target=run, args=(k,)) for k in (0, 1)]
        for x in ts: x.start()
        for x in ts: x.join()
        ids = {o['order_id'] for o, _ in two if o}
        paid = [pay(o) for o, _ in two if o]
        print('  cart', j + 1, 'gap', gap, [('order %s' % o['order_id']) if o else str(w)[:60] for o, w in two], 'distinct orders:', len(ids), 'paid:', paid)
    print('== 3. a single-use coupon on 3 open carts, checked out one at a time')
    cs = [cart_ready(f'SKU-000{10 + k}-S', 300 + k, 'ONCE003') for k in range(3)]
    print('applied:', [nt for _, nt in cs])
    for k, (t, _) in enumerate(cs):
        o, why = checkout(t, 300 + k); print('  cart', k + 1, ('order %s %s' % (o['order_id'], pay(o))) if o else why)
    print('  usage_count:', coupon_uses('ONCE003'))
    print('== 3c. a single-use coupon on 10 carts, checked out 40 ms apart, then each paid')
    cs = [cart_ready(f'SKU-000{50 + n}-M', 500 + n, 'ONCE005')[0] for n in range(10)]
    made, refused = at_once(cs, 500, 0.04)
    print('  orders made:', len(made), 'refused:', refused, 'paid:', sum(1 for o in made if pay(o) in ('processing', 'completed')))
    print('  orders with the coupon that are paid:', sql("select count(*) from wp_wc_orders o join wp_woocommerce_order_items i on i.order_id=o.id and i.order_item_type='coupon' where i.order_item_name='once005' and o.status in ('wc-processing','wc-completed')"), 'usage_count:', coupon_uses('ONCE005'))
    print('== 3b. a single-use coupon on an order that is never paid')
    t, _ = cart_ready('SKU-00014-S', 304, 'ONCE004'); o, why = checkout(t, 304)
    print('  unpaid order', o and o['order_id'], 'usage_count:', coupon_uses('ONCE004'), 'held stock of SKU-00014-S:', held('SKU-00014-S'))
    t, nt = cart_ready('SKU-00015-S', 305, 'ONCE004'); o2, why2 = checkout(t, 305)
    print('  another shopper applies it:', nt, 'checkout:', ('order %s' % o2['order_id']) if o2 else why2)

if __name__ == '__main__':
    main()

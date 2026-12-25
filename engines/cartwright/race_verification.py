"""Hand check of Cartwright's stock, coupon and double-submit behaviour, outside k6: plain HTTP, one request per step, no
retries, guest checkouts through the session cart. Run against a freshly restored smoke snapshot with the app and the
mock gateway (port 9099) up: python3 race_verification.py. Each shopper has its own client address, as in the harness
(Cartwright's rate limits count per address). Uses race items RACE-04/05/06 (stock 5) and coupons ONCE00x (single use)."""
import http.cookiejar, json, subprocess, threading, time, urllib.request, urllib.error

B = 'http://127.0.0.1:3000/api/v1/store'; GW = 'http://127.0.0.1:9099'
ADDR = {'full_name': 'A B', 'phone': '919800000000', 'address': '1 MG Road', 'city': 'Mumbai', 'state': 'MH', 'pincode': '400001'}


def sql(q):
    return subprocess.run(['docker', 'exec', '-i', 'bench-cartwright-db-1', 'psql', '-X', '-At', '-U', 'cartwright', '-d', 'cartwright'],
                          input=q, capture_output=True, text=True).stdout.strip()


class Shopper:
    def __init__(self, n):
        self.ip = f'10.9.{(n // 250) % 250}.{n % 250 + 1}'; self.jar = http.cookiejar.CookieJar()
        self.op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def csrf(self):
        return next((c.value for c in self.jar if c.name == 'csrftoken'), '')

    def req(self, method, url, body=None, headers=None):
        h = {'content-type': 'application/json', 'X-Forwarded-For': self.ip, 'X-CSRFToken': self.csrf(), **(headers or {})}
        r = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode(), headers=h)
        try:
            with self.op.open(r, timeout=30) as x: return x.status, json.loads(x.read() or b'null')
        except urllib.error.HTTPError as e:
            try: return e.code, json.loads(e.read() or b'null')
            except ValueError: return e.code, None


PID = {}
def ids(sku):
    if sku not in PID: PID[sku] = tuple(int(x) for x in sql(f"select product_id, id from products_productvariant where sku='{sku}'").split('|'))
    return PID[sku]
def qty(sku): return sql(f"select stock from products_productvariant where sku='{sku}'")
def held(sku): return sql(f"select coalesce(sum(quantity),0) from products_stockreservation where variant_id={ids(sku)[1]} and status='active'")
def err(d): return (d or {}).get('error', str(d))[:70]


def cart_ready(sku, n, coupon=None):
    s = Shopper(n); s.req('GET', B + '/cart/')
    p, v = ids(sku)
    st, d = s.req('POST', B + '/cart/', {'product_id': p, 'variant_id': v, 'quantity': 1})
    if st not in (200, 201): return None, f'add refused {st} {err(d)}'
    note = ''
    if coupon:
        st, d = s.req('POST', B + '/cart/coupon/', {'code': coupon}); note = f'coupon {st}' + ('' if st == 200 else ' ' + err(d))
    s.key = f'race-{n}-{time.time()}'
    return s, note


def checkout(s, n, key=None):
    st, d = s.req('POST', B + '/orders/checkout/', {**ADDR, 'guest_email': f'race{n}@bench.example', 'shipping_method': 'standard'},
                  {'Idempotency-Key': key or s.key})
    if st not in (200, 201) or not (d or {}).get('id'): return None, (st, err(d))
    return {'id': d['id'], 'number': d['order_number'], 'token': d.get('guest_token'), 'coupon': d.get('coupon')}, None


def pay(s, o):
    g = {'X-Guest-Order-Token': o['token'] or ''}
    st, p = s.req('POST', B + '/orders/payment/', {'order_id': o['id']}, g)
    if st != 200: return f'payment {st} {err(p)}'
    iid = p['razorpay_order_id']
    c = urllib.request.Request(f'{GW}/v1/intents/{iid}/confirm', method='POST', data=b'{}', headers={'content-type': 'application/json'})
    secret = json.loads(urllib.request.urlopen(c, timeout=30).read()).get('client_secret', '')
    st, v = s.req('POST', B + '/orders/payment/verify/', {'order_id': o['id'], 'razorpay_order_id': iid, 'razorpay_payment_id': iid, 'razorpay_signature': secret}, g)
    time.sleep(0.5)
    return sql(f"select payment_status || case when held_for_refund_at is not null then '+held' else '' end from orders_order where id={o['id']}")


def at_once(shoppers, n0, gap=0.0, same_key=False):
    res = [None] * len(shoppers); go = threading.Barrier(len(shoppers))
    def run(k, s):
        go.wait(); time.sleep(gap * k); res[k] = checkout(s, n0 + k)
    ts = [threading.Thread(target=run, args=(k, s)) for k, s in enumerate(shoppers)]
    for x in ts: x.start()
    for x in ts: x.join()
    return [(shoppers[k], o) for k, (o, _) in enumerate(res) if o], sorted({str(w) for o, w in res if not o})[:4]


def main():
    print('== 1. one buyer at a time, RACE-04 (stock 5)')
    for n in range(7):
        s, note = cart_ready('RACE-04', n)
        if not s: print(n, note); continue
        o, why = checkout(s, n)
        if not o: print(n, 'checkout refused', why); continue
        print(n, 'order', o['number'], pay(s, o), 'stock after:', qty('RACE-04'))
    for name, sku, gap, n0 in (('2. 20 checkouts at the same moment', 'RACE-05', 0, 100), ('2b. 20 checkouts 40 ms apart', 'RACE-06', 0.04, 200)):
        print(f'== {name}, {sku} (stock 5), then each paid one at a time')
        carts = [cart_ready(sku, n0 + n) for n in range(20)]
        shoppers = [s for s, _ in carts if s]
        made, refused = at_once(shoppers, n0, gap)
        print('carts made:', len(shoppers), 'orders made:', len(made), 'refused:', refused, 'stock now:', qty(sku), 'held:', held(sku))
        res = [pay(sh, o) for sh, o in made]
        print('paid:', res, 'stock after paying:', qty(sku))
    print('== 2c. one cart submitted twice: same Idempotency-Key at the same moment, then a new key 30 ms later (a client that mints a key per click)')
    for j, (gap, same) in enumerate(((0, True), (0.03, True), (0, False), (0.03, False), (0.03, False))):
        s, _ = cart_ready(f'SKU-000{40 + j}-M', 410 + j)
        two = [None, None]; g = threading.Barrier(2)
        def run(k):
            g.wait(); time.sleep(gap * k); two[k] = checkout(s, 410 + j, None if same else f'{s.key}-{k}')
        ts = [threading.Thread(target=run, args=(k,)) for k in (0, 1)]
        for x in ts: x.start()
        for x in ts: x.join()
        ids_ = {o['id'] for o, _ in two if o}
        print('  cart', j + 1, 'same key' if same else 'new key', 'gap', gap, [('order %s' % o['number']) if o else str(w)[:60] for o, w in two],
              'distinct orders:', len(ids_), 'paid:', [pay(s, o) for o in {o['id']: o for o, _ in two if o}.values()])
    print('== 3. a single-use coupon on 3 open carts, checked out one at a time')
    cs = [cart_ready(f'SKU-000{10 + k}-S', 300 + k, 'ONCE003') for k in range(3)]
    print('applied:', [nt for _, nt in cs])
    for k, (s, _) in enumerate(cs):
        o, why = checkout(s, 300 + k); print('  cart', k + 1, ('order %s coupon=%s %s' % (o['number'], o['coupon'], pay(s, o))) if o else why)
    print('  used_count:', sql("select used_count from orders_coupon where code='ONCE003'"))
    print('== 3c. a single-use coupon on 10 carts, checked out 40 ms apart, then each paid')
    cs = [cart_ready(f'SKU-000{50 + n}-M', 500 + n, 'ONCE005')[0] for n in range(10)]
    made, refused = at_once(cs, 500, 0.04)
    res = [pay(sh, o) for sh, o in made]
    print('  orders made:', len(made), 'with the coupon:', sum(1 for _, o in made if o['coupon'] == 'ONCE005'), 'refused:', refused, 'paid:', res)
    print('  paid orders with the coupon:', sql("select count(*) from orders_order o join orders_coupon c on c.id=o.coupon_id where c.code='ONCE005' and o.payment_status='captured' and o.held_for_refund_at is null"),
          'used_count:', sql("select used_count from orders_coupon where code='ONCE005'"))
    print('== 3b. a single-use coupon on an order that is never paid')
    s, _ = cart_ready('SKU-00014-S', 304, 'ONCE004'); o, why = checkout(s, 304)
    print('  unpaid order', o and o['number'], 'used_count:', sql("select used_count from orders_coupon where code='ONCE004'"), 'held stock of SKU-00014-S:', held('SKU-00014-S'))
    s2, nt = cart_ready('SKU-00015-S', 305, 'ONCE004'); o2, why2 = checkout(s2, 305)
    print('  another shopper applies it:', nt, 'checkout:', ('order %s coupon=%s' % (o2['number'], o2['coupon'])) if o2 else why2)


if __name__ == '__main__':
    main()

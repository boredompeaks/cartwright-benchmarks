# EverShop race findings, checked by hand

`race_verification.py` talks to EverShop 2.4 over plain HTTP: one request per step, no retries, each simulated shopper with
its own client address (EverShop limits /api to 120 requests a minute per address). It ran against a freshly restored
smoke snapshot with the mock gateway. `output.txt` is the last full run. Timing-dependent parts vary between runs.

| Check | Result |
|---|---|
| One buyer at a time, 5-unit item | Correct. The 6th buyer is refused when adding to the cart (with a 500). |
| 20 checkouts 40 ms apart, 5-unit item | 6 orders made and all 6 paid; stock -1. The stock is checked by reading it, the database trigger takes it off afterwards, and nothing stops it going below 0. |
| 20 checkouts at the same instant | 18 fail with `ORDER_NUMBER_UNIQUE` (500): order numbers are 10000 + max(order_id) + 1, read before the insert. |
| One cart submitted twice 30 ms apart, 5 carts | Run 2: 2 of 5 carts became two orders each. Run 3: 0 of 5. At the same instant the second submit fails on the order number. |
| Single-use coupon, one at a time | Correct. It is checked again at checkout; the 2nd and 3rd carts were checked out without it, silently, at full price. |
| Single-use coupon, 10 carts checked out 40 ms apart | 2 orders paid with it (`used_time` 2). |
| Single-use coupon on an order never paid | The use is counted when checkout makes the order, so the coupon is gone for everyone; the stock stays held too. EverShop releases neither for a non-Stripe method. |

Run 2, the double-submit lines as printed:

```
== 2d. five carts, each submitted twice 30 ms apart
  cart 1 ['order 12533', '(500, 'duplicate key value violates unique constraint "ORDER_NUMBER_UN'] orders for this cart: 1
  cart 2 ['order 12535', '(500, 'duplicate key value violates unique constraint "ORDER_NUMBER_UN'] orders for this cart: 1
  cart 3 ["(400, 'Cart id is required')", "(400, 'Cart id is required')"] orders for this cart:
  cart 4 ['order 12537', 'order 12539'] orders for this cart: 2
  cart 5 ['order 12540', 'order 12541'] orders for this cart: 2
```

(Run 2's cart 3 used an inactive product, so no cart was made; run 3 uses other products.)

The k6 race run on the same data (`evershop-a-knee-races-t1-...`) showed the same three things: 16 paid orders for a
5-unit item (stock -11), a single-use coupon on 2 paid orders, and one cart that became two orders.

Dec 25 rerun of the k6 race waves (webhooks from 12 sender addresses): 16 paid orders for a 5-unit item (stock -11), a
single-use coupon on 2 paid orders, and two carts that each became two orders.

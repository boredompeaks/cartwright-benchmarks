# Vendure race findings, checked by hand (Dec 24)

Stack: the benchmark's Vendure 3.6.0 snapshot (smoke data), the mock gateway with faults off, Python's urllib, one HTTP
request per step and no retries. Each buyer is a separate guest session with one unit in its cart.

| Test | Result |
|---|---|
| 7 buyers one after another (add, address, shipping, pay) for a 5-unit item | 5 paid; the 6th and 7th were refused at add (INSUFFICIENT_STOCK_ERROR). Correct. |
| 7 carts filled first, then each moved to payment and paid one after another | 5 paid; the 6th and 7th were refused at the move to payment. Correct. |
| 20 filled carts send the move to payment at the same moment (thread barrier), then pay one after another | all 20 moves accepted, all 20 paid; stockOnHand 5, stockAllocated 5, 20 paid order lines. Oversold by 15. |
| single-use coupon applied, paid, then applied again on new carts | the 2nd and 3rd were refused (COUPON_CODE_LIMIT_ERROR). Correct. |
| the same coupon applied on 3 open carts before any was paid, then each paid | all 3 orders settled with the coupon. Over-used by 2, with no concurrency. |

Reading: Vendure checks stock at add and at the move to ArrangingPayment, but that check is not atomic across orders, and
nothing checks again when payment settles. The coupon limit is checked only when the code is applied. The race-wave
numbers (104 units for 5, one coupon on 100 orders) follow from these two behaviours.

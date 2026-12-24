# Saleor smoke: two loose ends, inspected (Dec 24)

## 1. The one checkout that was charged but had no order (faults run)
- Payment intent `pi_00000035`, checkout `b8fea71d-82bf-4ee0-a27b-e4509ed0c32a`, 1 line, total 9,629.98 INR.
- Events (Saleor DB, `payment_transactionevent`): charge_request 07:01:07.49, charge_action_required 07:01:07.56,
  charge_success 07:01:19.91 (gateway event `evt_00000044`, after the seeded bad_signature fault and a retry).
- Checkout row at 14:08: charge_status `full`, authorize_status `full`, completing_started_at null, no order.
- Channel: automatically_complete_fully_paid_checkouts = true, automatic_completion_delay = 1 min.
- Saleor's beat checks once a minute for eligible checkouts; the completion task last ran 07:00:18. The checkout became
  eligible at 07:02:20 and the harness tore the stack down at 07:02:51, before the next tick.
- Proof: with only the worker and scheduler started again at 14:10, Saleor turned it into order
  `6dde6451-d409-40b1-a8cc-df9f807ba483` (status unfulfilled, charge_status full, 9,629.98, origin checkout) within 20 s.
- Verdict: a harness bug, not a Saleor bug. Fixed: Saleor's backlog now counts fully paid checkouts without an order, and the
  end drain waits up to 180 s, so a run cannot end while Saleor still has paid checkouts to complete. The same cause explains
  the one "charged, no order" checkout in smoke3.

## 2. The nested-query 500 (contract test and smoke fuzz)
- Request: `nested-query-request.json`, a query with 300 nested selections (`{ __typename { a { a ... } } }`).
- Response: HTTP 500, Django's HTML "Server Error (500)" page (`nested-query-response-*`), 0.16 s, worker stays healthy.
- Cause (`nested-query-traceback.txt`): `RecursionError: maximum recursion depth exceeded` inside graphql-core's parser
  (`graphql/language/parser.py` / `lexer.py`), before Saleor's own query-cost and depth checks run.
- Threshold, measured live: depth 239 and below gets a proper 400 GraphQL error; depth 240 and above gets the 500.
- Verdict: a real Saleor finding (unhandled parser recursion on hostile input). No stack text reaches the client, so it is a
  5xx, not a leak. Reported as a correctness finding in Tables A and D; not counted against the headline knee.

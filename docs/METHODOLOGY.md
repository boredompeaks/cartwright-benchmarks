# Methodology: how the spec is implemented, and where it was tightened

## Spec coverage

| Spec item | Where | Status |
|---|---|---|
| Two tiers (2c/2G, 4c/8G), separate loadgen and gateway hosts | `bench.yaml` tiers, `scripts/topology.sh` (vm, cgroup) | built; vm path untested here |
| RTT < 1 ms, clock skew < 50 ms | `scripts/netcheck.py` + `gates.py` (vm topology) | wired; unverified until the first VM campaign |
| Identical edge | `edge/*.template`, rendered per run, `nginx -t` checked | built |
| Identical PG 17 / MySQL 8 config, durability on | `common/postgresql.conf`, `common/my.cnf`; settings captured per run and shown in Table C/E | built |
| Production configs | per adapter `compose.yml` | adapters pending |
| Canonical dataset, exact cardinalities, Zipf 1.1 | `dataset/generate.py` + tests | built |
| Checkout parity steps | ARCHITECTURE §5; enforced per adapter + contract test | contract built; adapters pending |
| Mock gateway p50 120 / p95 350, 3 % faults incl. webhooks | `mock-gateway/` + 13 tests | built |
| Warmup 2 min, 15 min window, 3 trials, median + range | `bench.yaml`, `run.sh`, `report.py` | built |
| One command per engine | `make run`, `make campaign` | built |
| Open model for funnel, closed + barrier for races | `k6/funnel.js`, `k6/races.js` | built |
| Journey tree | `bench.yaml` journey, `funnel.js` | built |
| Traffic mix sums to 100 % | one arrival-rate scenario per bucket, calibrated, realized mix gated at ±2 pp | built |
| Knee and defense modes | `MODE=knee | defense-native | defense-edge`, adapter `limits on|off` | built |
| Tables A–E | `report.py` | built, tested on synthetic and fake-engine runs |
| Knee definition | `report.py passes()`; conservative knee across trials | built |
| Per-metric ranking of all engines | `report.py leaders`; no engine is favoured | built |

## Where the spec was tightened (and why)

1. **Dropped iterations are a result, not an invalid run.** They count in true-failure %. A run is INVALID only when the
   harness failed: generator CPU > 80 % for > 10 s, k6 crash or OOM, restored counts ≠ canonical, background backlog at
   window start, payments referencing intents the gateway never created, or realized mix off by > 2 pp on a sustained plateau.
2. **Unexpected 4xx is reported on its own** (`fail_4xx`, Table A column) instead of being silently ok or silently counted
   as 5xx. The spec's true-failure rate stays 5xx + timeouts + network errors + dropped.
3. **Webhooks are real.** The gateway signs and retries; engines verify and dedupe. Faults: timeout, 500, duplicate,
   delayed, out of order, bad signature. Recovery rate in Table D comes from the gateway's log joined with the engine DB.
4. **Same fault sequence for every engine**: faults are drawn from a seeded PRNG over the intent sequence, not over engine ids.
5. **Admin stock writes go to an admin pool** of 100 cold products that checkout never buys, so the stock-ledger
   invariant stays exact while bulk price writes still hit the hot rows storefront traffic reads. Contention on hot stock
   rows is tested where it can be judged: the `restock_vs_buy` race wave restocks a nearly sold-out item at the same instant
   60 buyers check it out, and checks no negative stock, sales ≤ initial + restock, and the ledger with the restock in it.
6. **Calibration**: each bucket's arrival rate is divided by that adapter's measured requests per iteration, so an engine
   whose checkout needs three calls still gets 8 % checkout requests, not 24 %.
7. **Conservative knee across trials**: the headline knee is the highest step every trial passed; numbers at the knee are
   medians at that step. Per-trial knees are kept.
8. **Organic payment webhooks count in the checkout bucket**; the 5 % webhook bucket is replays and fault traffic.
   Only first deliveries count toward the mix: gateway retries (an engine answering 5xx under load draws them) are reported
   as their own number (Table A webhook row: retries, retry %) and can neither move the mix nor fail the ±2 pp gate.
   Calibration uses the same counting rule, so the checkout bucket's shopper confirm and organic webhooks are inside its 8 %.
   Unit tests cover both: 3,000 retries leave the mix unchanged; organic webhooks land in checkout, not in the webhook bucket.
9. **The headline knee leaves fuzz traffic out (owner's decision, Dec 24; a fixed rule in report.py, not a setting).** Under the spec's
   rule one deterministic 5xx on hostile input sank every step for Saleor. Fuzz 5xx and leaks are now correctness findings:
   the fuzzer row of Table A and the "Fuzz 5xx/leaks" column of Table D. The spec's all-traffic knee is still shown beside it.
10. **The mix gate is judged over the whole window**, not per plateau: buckets with few, large operations are noisy per
   plateau. An uncalibrated Saleor smoke failed it (admin at 12 %); after `make calibrate` the same run passed (0.7 pp).
11. **Unknown-coupon and wrong-password refusals are tested** by the contract, so an adapter cannot skip validation.

## Spec inconsistencies found, and the choice made

- **Zipf s = 1.1 over ~2,000 products puts ~79 % of traffic on the top 10 %, not ~60 %.** s is kept at 1.1 (the stated
  parameter); the realized share is printed. `bench.yaml zipf_s` can change it for every engine at once.
- **The journey tree's branch probabilities (90 % × 75 % × 28 % × 20 %) give ~3.8 % of journeys reaching checkout, not 7 %,
  and its request shares do not reproduce the mix table.** The mix table wins for request shares (it is what the tables
  report); the tree decides which step comes next inside each bucket.
- **"5-minute plateau" knee vs "15-minute window"**: the window is three 5-minute plateaus around the probed knee.

## Self-test results (fake engine)

`make test` runs a clean funnel, the contract, the race waves, and the same waves with planted defects
(oversell, coupon over-burn, double capture, 5xx/stack-trace leak on bad input). Each defect must show up in Table D or
the fuzz leak count, or the test fails.

## Not done yet

- Saleor's, Medusa's, Vendure's, EverShop's and WooCommerce's adapters are built and smoke-tested.
- VM topology has not run yet. Its gates (RTT p95 ≤ 1 ms, clock skew ≤ 50 ms) are wired, and reports carry a
  "harness validity check, not for publication" banner until a reviewed `vm-validation.json` is committed after a reviewed
  VM campaign passes every gate. The first VM campaign is that check, not a publishable result.
- Tier B in cgroup mode needs 6+ cores (4 SUT + 1 loadgen + 1 gateway).


## Dec 24 additions
- **Adapter crashes fail the contract.** An exception inside an adapter method used to abort the k6 iteration with every
  check so far passing; contract.js now records a failing "contract ran to the end" check.
- **Fuzz findings are counted on held steps only.** A timeout while an engine collapses under load is a capacity result
  (already in the knee), not a finding about hostile input.
- **Async order completion is backlog.** Saleor (auto-complete timer) and Medusa (webhook-driven completion) both count paid
  checkouts without an order as backlog, and the end drain waits up to 180 s, so a run cannot end before the engine finishes.
- **App processes per CPU.** Saleor's upstream command runs 2 uvicorn workers and Medusa runs `medusa start --cluster`
  (one process per CPU in the SUT cgroup). Both match Tier A's 2 CPUs; before Tier B, Saleor's worker count must follow
  the tier's CPUs as well.
- **One command.** `make bench` prepares each engine (dataset, image, seed, contract), calibrates from an uncalibrated probe,
  probes again calibrated, and runs trials, races and the report. Nothing is tuned by hand between steps.
- **Mix gate on held steps.** The ±2 pp window mix is judged on the steps where the engine met the SLO. Past the knee,
  slow journeys complete fewer requests and the mix drifts because of the engine, which is a result.
- **One customer per VU for signed-in checkout,** and a cart line id is kept once when a repeat variant merges into it
  (both were harness bugs that only Vendure's one-active-order model exposed).
- **App processes follow the tier.** Saleor's uvicorn workers = the tier's SUT CPUs; Medusa uses its cluster mode;
  Vendure runs one server process (it has no cluster flag; see its engine.yaml).
- **One journey per iteration.** Cart, checkout and auth journeys each run inside one k6 iteration. Carried across
  iterations in per-VU state, a journey's speed depended on how many VUs k6 had pre-allocated: with the probe ladder up to
  256 req/s, no checkout reached payment below 32 req/s. An auth session is a login plus follow-ups (reuse 0.8, so about
  one login per five auth requests); a cart session ends when the shopper leaves (the remainder of the cart weights).
- **Percentiles need samples.** p95 is judged from 100 requests in a step, p99 from 500 (five samples beyond the
  percentile); below that the value is reported but does not decide the knee. Failure and drop rates always do.
- **Calibration on held steps.** Requests per iteration are measured on the steps the engine held, not on collapse.
- **Admin stays at 2 % of requests (owner, Dec 24),** so load steps, mix gates and p99 sample sizes stay comparable.
  Every step and run records `admin_requests`, `admin_ops`, `p99_sample_count` and whether p95/p99 were judged (Table E).
- **Fixed-work admin check (`make admin-fixed`, not gated):** admin alone at the same operations per minute on every
  engine (default 30), with latency per operation and per request side by side. It answers whether an engine holds up
  under another engine's batch volume; it never feeds the headline tables.
- **Single-bucket runs are diagnostics:** the mix and drift gates apply only when every bucket runs.

## Dec 25 additions
- **The mix gate allows for uneven journey sizes.** Each iteration now records how many requests it made
  (`journey_requests`). A bucket's request share is a compound Poisson sum, so its variance under the planned mix is
  share^2 x E[X^2] / (E[X]^2 x expected journeys), with E[X^2]/E[X]^2 from the recorded journey sizes and the expected
  journey count from the calibration. Before, every journey of a bucket was taken to be the same size, which is right for
  checkout but not for admin, where one operation is 1 request (an order list) or 100 (a 100-SKU batch on EverShop). An
  EverShop calibrated probe that held every step to 64 req/s was rejected for that reason alone. Runs without
  `journey_requests` keep the old equal-size estimate. The calibration drift test is unchanged.
- **EverShop's built-in limiter stays on in every mode** (it is hardcoded). Its 429 answers are counted as shed. In the
  fixed-work admin check it refuses most of a 100-request batch sent at 30 operations a minute from one client.
- **Webhooks come from 12 sender addresses.** The mock gateway names a sender in X-Forwarded-For on each delivery, in turn
  from 12 addresses in TEST-NET-3 (203.0.113.10-21), as payment providers send from a small published set. From one
  address, EverShop's per-address limit refused 80% of deliveries. Engines that ignore the client address are unaffected.
  Virtual users keep one private address each (10.64-10.79.x.x), forwarded by the edge.
- **A browse visit runs inside one iteration**, like every other journey. It used to take one page per iteration from
  per-VU state, so a fresh VU always started at the home page, and requests per iteration depended on how many VUs k6
  rotated through, which differs between a probe and a trial. On WooCommerce, whose home is 2 requests, the trial then
  drifted from its calibration. Browse calibrations change from about 1 to about 5 requests per journey.
- **Calibration repeats.** If the calibrated probe fails only the mix gate or the drift test, the bench calibrates again
  from all its probes pooled and probes again, at most twice. A probe that fails for any other reason still stops the run.
- **Admin is sized by kind of operation.** A probe finishes only a handful of admin operations on its held steps, and an
  operation is 1 request (order list, export) or up to 100 (a batch), so their mean size was mostly luck. Each admin
  journey now names its kind: the kind's share is counted when it is chosen (over the whole probe), and its size is the
  mean of finished journeys of that kind on the held steps (on every step if fewer than 3).
- **Fuzz 5xx are counted apart from leaks.** A 5xx on hostile input with nothing internal in its body is `fail_500`
  (Table D "Fuzz 5xx/timeouts"); a stack trace, SQL or error internals in the body, whatever the status, is a leak
  (Table D "Fuzz leaks"). Runs before Dec 25 recorded every fuzz 5xx as a leak.
- **The knee mode switches native limiters off where an engine allows it.** With Cartwright's limiters on, every probe step
  to 256 req/s offered met the SLO, because 94% of requests were refused fast and shed is not an SLO failure. That number
  would be a limiter setting, not capacity. Shedding is measured in the defense-native mode and shown as shed % and goodput.
  EverShop's limiter is hardcoded and stays on in every mode.
- **The mix and drift gates leave out steps that shed 1% or more.** A refused request ends its journey early, so the mix of
  a shedding step drifts from the plan by design. Those steps are still judged on the SLO and reported with their shed share.

- **Webhook refusals under load count as shed.** The mock gateway now records each delivery's Retry-After. A delivery
  answered 429, or 503 with Retry-After, is shed for the webhook class too, and the gateway retries it on its fixed
  provider schedule. Each step also reports how many payment events were never delivered after every retry. Deliveries
  recorded before Dec 25 have no Retry-After, so their 503s stay failures.

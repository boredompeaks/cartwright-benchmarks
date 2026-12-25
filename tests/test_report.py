import gzip, json, os, shutil, sys, tempfile, unittest, datetime as dt
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
import report, yaml
CFG = yaml.safe_load(open(os.path.join(os.path.dirname(__file__), "..", "bench.yaml")))

def iso(t): return dt.datetime.fromtimestamp(t, dt.timezone.utc).isoformat().replace("+00:00", "Z")

def make_run(root, name, step_lat, step_drop=(0, 0), exit_code=0, mix=None, engine="x", trial=1, retries=0, organic=0, fuzz_leak=False):
    d = os.path.join(root, name); os.makedirs(d)
    T0 = 1_800_000_000.0; man = {"engine": engine, "tier": "a", "mode": "knee", "trial": trial, "suite": "funnel", "ladder": [10, 20],
        "plateau_s": 60, "warmup_s": 10, "ramp_s": 5, "bench": CFG, "db_kind": "pg"}
    json.dump(man, open(os.path.join(d, "manifest.json"), "w"))
    mix = mix or CFG["mix"]
    lines = [json.dumps({"type": "Point", "metric": "vus", "data": {"time": iso(T0), "value": 1, "tags": {}}})]
    for i, rate in enumerate([10, 20]):
        a = T0 + 10 + 60 * i + 5
        for s in range(55):
            for b, sh in mix.items():
                if b == "webhook": continue
                for k in range(round(rate * sh * 10)):          # 10x so shares are exact
                    lines.append(json.dumps({"type": "Point", "metric": "lat", "data": {"time": iso(a + s + k / 1000), "value": step_lat[i],
                        "tags": {"svc": "internal", "outcome": "fail_leak" if (fuzz_leak and b == "fuzz" and k % 4 == 0) else "ok", "bucket": b, "cls": "c_" + b}}}))
        if step_drop[i]:
            lines.append(json.dumps({"type": "Point", "metric": "dropped_iterations", "data": {"time": iso(a + 10), "value": step_drop[i], "tags": {"scenario": "browse"}}}))
    with gzip.open(os.path.join(d, "k6.json.gz"), "wt") as f: f.write("\n".join(lines))
    open(os.path.join(d, "k6_exit"), "w").write(str(exit_code))
    wh = [{"at": (T0 + 10 + 60 * i + 5 + s) * 1000, "status": 200, "ms": 5, "replay": True, "attempt": 0} for i, rate in enumerate([10, 20]) for s in range(55) for _ in range(round(rate * mix["webhook"] * 10))]
    wh += [{"at": (T0 + 16 + s % 50) * 1000, "status": 500, "ms": 5, "replay": False, "attempt": 1 + s % 5} for s in range(retries)]
    wh += [{"at": (T0 + 16 + s % 50) * 1000, "status": 200, "ms": 5, "replay": False, "attempt": 0} for s in range(organic)]
    json.dump({"deliveries": wh, "events": [{"type": "payment_intent.succeeded", "created": (T0 + 20) * 1000, "data": {"intent_id": "pi_1"}},
               {"type": "payment_intent.succeeded", "created": (T0 + 21) * 1000, "data": {"intent_id": "pi_2"}}],
               "intents": [{"id": "pi_1", "fault": "delayed", "status": "succeeded"}, {"id": "pi_2", "fault": "duplicate", "status": "succeeded"}]},
              open(os.path.join(d, "gateway_events.json"), "w"))
    json.dump([{"id": "o1", "created_at": T0 + 20, "paid_at": T0 + 25, "intent": "pi_1"}, {"id": "o2", "created_at": T0 + 21, "paid_at": None, "intent": "pi_2"}],
              open(os.path.join(d, "orders.json"), "w"))
    return d

class T(unittest.TestCase):
    def setUp(self): self.root = tempfile.mkdtemp()
    def tearDown(self): shutil.rmtree(self.root)
    def test_knee_and_passing(self):
        m = report.run(make_run(self.root, "r1", (100, 900)))
        self.assertTrue(m["valid"]); self.assertEqual(m["knee_offered_rps"], 10)
        self.assertTrue(m["stages"][0]["passes_slo"]); self.assertFalse(m["stages"][1]["passes_slo"])
    def test_dropped_is_a_result_not_invalid(self):
        m = report.run(make_run(self.root, "r2", (100, 100), step_drop=(0, 500)))
        self.assertTrue(m["valid"], m["invalid_reasons"])
        s = m["stages"][1]["aggregate"]; self.assertEqual(s["dropped"], 500); self.assertGreater(s["true_fail_pct"], 1)
        self.assertEqual(m["knee_offered_rps"], 10)
    def test_k6_exit(self):
        self.assertTrue(report.run(make_run(self.root, "r3", (100, 100), exit_code=99))["valid"])
        self.assertFalse(report.run(make_run(self.root, "r4", (100, 100), exit_code=107))["valid"])
    def test_mix_gate(self):
        bad = dict(CFG["mix"]); bad["browse"] = 0.70; bad["cart"] = 0.07
        m = report.run(make_run(self.root, "r5", (100, 100), mix=bad))
        self.assertFalse(m["valid"]); self.assertIn("mix", " ".join(m["invalid_reasons"]))
        m2 = report.run(make_run(self.root, "r6", (100, 100)))
        self.assertTrue(m2["valid"]); self.assertLess(m2["stages"][0]["mix_max_dev_pp"], 0.5)
    def test_retries_do_not_move_mix(self):
        base = report.run(make_run(self.root, "q1", (100, 100)))["stages"][0]["mix_pct"]
        m = report.run(make_run(self.root, "q2", (100, 100), retries=3000))
        self.assertTrue(m["valid"], m["invalid_reasons"])
        self.assertEqual(m["stages"][0]["mix_pct"], base)
        self.assertEqual(m["stages"][0]["by_cls"]["webhook"]["retries"], 3000)
    def test_organic_webhooks_count_in_checkout_and_calibration(self):
        m = report.run(make_run(self.root, "q3", (100, 100), organic=500))
        s0 = m["stages"][0]["mix_pct"]
        self.assertGreater(s0["checkout"], 100 * CFG["mix"]["checkout"])       # uncalibrated: checkout grows by the webhooks
        self.assertAlmostEqual(s0["webhook"], 100 * CFG["mix"]["webhook"], delta=0.5)   # replay bucket unchanged
    def test_fuzz_5xx_is_a_finding_not_the_knee(self):
        m = report.run(make_run(self.root, "z1", (100, 100), fuzz_leak=True))
        self.assertEqual(m["knee_offered_rps"], 20)            # headline excludes fuzz
        self.assertIsNone(m["knee_all_traffic_rps"])           # spec's all-traffic rule fails at every step
        self.assertGreater(m["fuzz_findings"]["leaks"], 0)
        T = report.aggregate(self.root, os.path.join(self.root, "_o"))
        self.assertGreater(T["D"][0]["fuzz_leaks"], 0)
    def test_percentiles_need_samples_beyond_them(self):
        slo = {"p95_ms": 500, "p99_ms": 1500, "true_fail_pct": 0.5, "dropped_pct": 1.0}
        base = {"p95": 400, "p99": 2000, "true_fail_pct": 0, "dropped_pct": 0}
        self.assertTrue(report.passes({**base, "n": 120}, slo))       # p99 of 120 samples is one request: not judged
        self.assertFalse(report.passes({**base, "n": 600}, slo))      # 6 samples beyond p99: judged, fails
        self.assertFalse(report.passes({**base, "p95": 900, "n": 150}, slo))
        self.assertFalse(report.passes({**base, "p99": 100, "n": 50, "true_fail_pct": 2}, slo))   # failures always count
    def test_recovery(self):
        m = report.run(make_run(self.root, "r7", (100, 100)))
        self.assertEqual(m["webhook_recovery"]["faulted"], 2); self.assertEqual(m["webhook_recovery"]["rate_pct"], 50.0)
    def test_aggregate_conservative_knee(self):
        for t, lat in ((1, (100, 100)), (2, (100, 900)), (3, (100, 100))):
            report.run(make_run(self.root, f"x{t}", lat, trial=t))
        T = report.aggregate(self.root, os.path.join(self.root, "_out"))
        a = [r for r in T["A"] if r["class"] == "aggregate"][0]
        self.assertEqual(a["trials"], 3); self.assertEqual(a["knee_offered_rps"]["median"], 20); self.assertEqual(a["knee_offered_rps"]["min"], 10)
        self.assertAlmostEqual(a["p95"]["median"], 100)       # numbers come from the step every trial passed
        self.assertTrue(os.path.exists(os.path.join(self.root, "_out", "REPORT.md")))
    def test_percentile(self):
        self.assertEqual(report.pct([1, 2, 3, 4], 0.5), 2.5); self.assertIsNone(report.pct([], .5))

if __name__ == "__main__": unittest.main()


def test_webhook_shed_needs_retry_after_on_503():
    from report import wh_shed, undelivered
    assert wh_shed({"status": 429})
    assert wh_shed({"status": 503, "retry_after": "1"})
    assert not wh_shed({"status": 503})                       # older records: no header recorded, stays a failure
    assert not wh_shed({"status": 500, "retry_after": "1"})
    assert not wh_shed({"status": 429, "bad_signature": True})
    d = [{"event_id": "a", "attempt": 0, "status": 503, "retry_after": "1"}, {"event_id": "a", "attempt": 1, "status": 200},
         {"event_id": "b", "attempt": 0, "status": 503, "retry_after": "1"}]
    assert undelivered(d, d) == 1

import json, unittest, hashlib, generate as g
class T(unittest.TestCase):
    def test_deterministic_and_counts(self):
        a = json.dumps(g.build(42), sort_keys=True); b = json.dumps(g.build(42), sort_keys=True)
        self.assertEqual(hashlib.sha256(a.encode()).hexdigest(), hashlib.sha256(b.encode()).hexdigest())
        d = json.loads(a); c = d["meta"]["counts"]
        self.assertEqual((len(d["products"]), sum(len(p["variants"]) for p in d["products"])), (2000, 10000))
        self.assertEqual((len(d["customers"]), len(d["orders"]), len(d["coupons"]), len(d["categories"]), len(d["brands"])), (5000, 50000, 100, 50, 200))
        self.assertEqual(sum(1 for x in d["coupons"] if x["usage_limit"] == 1), 10)
        self.assertEqual(c["variants"], 10000)
    def test_zipf_skew(self):
        d = g.build(42); hot = d["hot_rank"]; top = set(hot[: len(hot) // 10])
        prod = {v["sku"]: p["id"] for p in d["products"] for v in p["variants"]}
        lines = [l for o in d["orders"] for l in o["lines"]]
        share = sum(1 for l in lines if prod[l["sku"]] in top) / len(lines)
        n = len(hot); w = [1 / (k + 1) ** 1.1 for k in range(n)]
        expect = sum(w[: n // 10]) / sum(w)   # ~0.79 for n~2000: the spec's "~60 %" does not follow from s=1.1
        self.assertAlmostEqual(share, expect, delta=0.02)
    def test_seed_changes_data(self):
        self.assertNotEqual(g.build(1)["hot_rank"][:5], g.build(2)["hot_rank"][:5])
    def test_inactive_never_hot(self):
        d = g.build(42); inactive = {p["id"] for p in d["products"] if not p["active"]}
        self.assertTrue(inactive); self.assertFalse(inactive & set(d["hot_rank"]))
if __name__ == "__main__": unittest.main()

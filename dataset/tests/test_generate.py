"""Tests for dataset/generate.py (stdlib unittest)."""

from __future__ import annotations

import hashlib
import sys
import unittest
from pathlib import Path

DATASET_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DATASET_DIR))

import generate  # noqa: E402


class GenerateTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        # One canonical build (with orders) shared by the count/shape tests.
        cls.canonical = generate.build_dataset(include_orders=True)

    # -- counts -----------------------------------------------------------
    def test_canonical_counts(self) -> None:
        data = self.canonical
        counts = data["manifest"]["counts"]
        self.assertEqual(counts["categories"], 50)
        self.assertEqual(counts["brands"], 200)
        self.assertEqual(counts["attributes"], 20)
        self.assertEqual(counts["products"], 2000)
        self.assertEqual(counts["variants"], 10000)
        self.assertEqual(counts["customers"], 5000)
        self.assertEqual(counts["addresses"], 10000)
        self.assertEqual(counts["staff"], 64)
        self.assertEqual(counts["coupons"], 102)
        self.assertEqual(counts["shipping_methods"], 3)
        self.assertEqual(counts["historical_orders"], 50000)
        self.assertEqual(len(data["orders"]), 50000)
        self.assertEqual(data["meta"]["currency"], "INR")
        self.assertEqual(data["meta"]["seed"], 42)

    def test_quick_counts(self) -> None:
        data = generate.build_dataset(
            counts=generate.QUICK_COUNTS, include_orders=True, profile="quick"
        )
        counts = data["manifest"]["counts"]
        self.assertEqual(counts["products"], 200)
        self.assertEqual(counts["variants"], 1000)
        self.assertEqual(counts["customers"], 100)
        self.assertEqual(counts["historical_orders"], 500)
        self.assertEqual(counts["coupons"], 12)
        self.assertEqual(data["manifest"]["profile"], "quick")

    # -- determinism ------------------------------------------------------
    def test_determinism_same_hash_twice(self) -> None:
        first = generate.build_dataset(counts=generate.QUICK_COUNTS, include_orders=True)
        second = generate.build_dataset(counts=generate.QUICK_COUNTS, include_orders=True)
        self.assertEqual(generate.serialize(first), generate.serialize(second))
        self.assertEqual(first["manifest"]["sha256"], second["manifest"]["sha256"])

    def test_determinism_canonical_without_orders(self) -> None:
        first = generate.build_dataset(include_orders=False)
        second = generate.build_dataset(include_orders=False)
        self.assertEqual(
            hashlib.sha256(generate.serialize(first).encode()).hexdigest(),
            hashlib.sha256(generate.serialize(second).encode()).hexdigest(),
        )

    def test_manifest_hash_covers_content_without_manifest(self) -> None:
        data = generate.build_dataset(counts=generate.QUICK_COUNTS, include_orders=False)
        manifest = data["manifest"]
        content = {key: value for key, value in data.items() if key != "manifest"}
        digest = hashlib.sha256(generate.serialize(content).encode("utf-8")).hexdigest()
        self.assertEqual(manifest["sha256"], digest)
        self.assertTrue(manifest["orders_omitted"])
        self.assertEqual(data["orders"], [])

    # -- zipf -------------------------------------------------------------
    def test_zipf_sum(self) -> None:
        zipf = self.canonical["zipf"]
        self.assertEqual(zipf["n"], 2000)
        self.assertAlmostEqual(zipf["s"], 1.1)
        self.assertAlmostEqual(sum(zipf["weights"]), 1.0, delta=1e-6)
        self.assertEqual(len(zipf["cumulative"]), 2000)
        self.assertEqual(zipf["cumulative"][-1], 1.0)
        for prev, cur in zip(zipf["cumulative"], zipf["cumulative"][1:]):
            self.assertLessEqual(prev, cur)
        # Rank 1 is the most popular and the tail is much smaller.
        self.assertGreater(zipf["weights"][0], zipf["weights"][-1] * 100)

    # -- coupons ----------------------------------------------------------
    def test_coupon_scheme(self) -> None:
        coupons = self.canonical["coupons"]
        once = [c for c in coupons if c["role"] == "single_use"]
        pct = [c for c in coupons if c["role"] == "percentage"]
        fixed = [c for c in coupons if c["role"] == "fixed"]
        expired = [c for c in coupons if c["expired"]]

        self.assertEqual(len(once), 10)
        self.assertEqual(len(pct), 80)
        self.assertEqual(len(fixed), 10)
        self.assertEqual(len(expired), 2)
        self.assertEqual(once[0]["code"], "BENCH-ONCE-01")
        self.assertEqual(once[-1]["code"], "BENCH-ONCE-10")
        self.assertEqual(pct[0]["code"], "BENCH-PCT10-01")
        self.assertEqual(pct[-1]["code"], "BENCH-PCT10-80")
        self.assertEqual(fixed[0]["code"], "BENCH-FIXED100-01")
        self.assertEqual(fixed[-1]["code"], "BENCH-FIXED100-10")
        self.assertEqual(
            sorted(c["code"] for c in expired), ["BENCH-EXPIRED-1", "BENCH-EXPIRED-2"]
        )
        for coupon in once:
            self.assertEqual(coupon["usage_limit"], 1)
            self.assertEqual(coupon["discount_value"], "10.00")
        for coupon in pct:
            self.assertIsNone(coupon["usage_limit"])
            self.assertEqual(coupon["discount_value"], "10.00")
        for coupon in fixed:
            self.assertEqual(coupon["discount_value"], "100.00")

    # -- identity ---------------------------------------------------------
    def test_product_and_variant_ids(self) -> None:
        products = self.canonical["products"]
        first = products[0]
        self.assertEqual(first["id"], 1)
        self.assertEqual(first["slug"], "bench-product-00001")
        self.assertEqual(first["name"], "Bench Product 00001")
        self.assertEqual(first["category_id"], 1)
        self.assertEqual(first["brand_id"], 1)
        self.assertEqual(
            [v["sku"] for v in first["variants"]],
            [
                "bench-product-00001-s",
                "bench-product-00001-l",
                "bench-product-00001-v3",
                "bench-product-00001-v4",
                "bench-product-00001-v5",
            ],
        )
        self.assertEqual(
            [v["price"] for v in first["variants"]],
            ["19.99", "24.99", "19.99", "19.99", "19.99"],
        )
        # Category and brand wrap independently.
        self.assertEqual(products[1]["category_id"], 2)
        self.assertEqual(products[1]["brand_id"], 2)
        self.assertEqual(products[50]["category_id"], 1)
        self.assertEqual(products[50]["brand_id"], 51)
        # Hot/cold stock.
        self.assertEqual(first["variants"][0]["stock"], 10000)
        self.assertEqual(products[199]["variants"][0]["stock"], 10000)
        self.assertEqual(products[200]["variants"][0]["stock"], 1000000)

    def test_customer_staff_and_order_ids(self) -> None:
        self.assertEqual(
            self.canonical["customers"][0]["username"], "bench-customer-00001"
        )
        self.assertEqual(
            self.canonical["customers"][0]["email"],
            "bench-customer-00001@example.invalid",
        )
        self.assertEqual(len(self.canonical["customers"][0]["addresses"]), 2)
        self.assertTrue(self.canonical["customers"][0]["addresses"][0]["is_default"])
        self.assertEqual(self.canonical["staff"][0]["username"], "bench-staff-0001")
        self.assertTrue(self.canonical["staff"][0]["totp_secret"])
        self.assertNotEqual(
            self.canonical["staff"][0]["totp_secret"],
            self.canonical["staff"][1]["totp_secret"],
        )
        # TOTP secrets are unpadded base32.
        self.assertNotIn("=", self.canonical["staff"][0]["totp_secret"])

        first = self.canonical["orders"][0]
        self.assertEqual(first["order_number"], "ORD-2024-00000001")
        self.assertEqual(first["gateway_order_id"], "order_bench_hist_00000001")
        self.assertTrue(first["payment_id"].startswith("pay_bench_"))
        self.assertEqual(first["total_amount"], "68.99")
        self.assertEqual(first["shipping_amount"], "49.00")
        self.assertEqual(first["status"], "delivered")
        self.assertEqual(first["payment_status"], "captured")
        self.assertEqual(first["items"][0]["sku"], "bench-product-00001-s")
        # Hex order suffix follows dataset.yaml's :08X convention.
        self.assertEqual(
            self.canonical["orders"][9]["order_number"], "ORD-2024-0000000A"
        )

    def test_order_references_wrap(self) -> None:
        orders = self.canonical["orders"]
        self.assertEqual(orders[0]["customer_id"], 1)
        self.assertEqual(orders[0]["items"][0]["product_id"], 1)
        self.assertEqual(orders[4999]["customer_id"], 5000)
        self.assertEqual(orders[4999]["items"][0]["product_id"], 1000)
        self.assertEqual(orders[5000]["customer_id"], 1)
        # Payment ids are unique because they derive from the gateway order id.
        self.assertEqual(len({o["payment_id"] for o in orders}), len(orders))

    # -- shipping ---------------------------------------------------------
    def test_shipping_methods(self) -> None:
        methods = {m["code"]: m for m in self.canonical["shipping_methods"]}
        self.assertEqual(methods["bench-standard"]["amount"], "49.00")
        self.assertEqual(methods["bench-express"]["amount"], "149.00")
        self.assertEqual(methods["bench-economy"]["amount"], "29.00")


if __name__ == "__main__":
    unittest.main(verbosity=2)

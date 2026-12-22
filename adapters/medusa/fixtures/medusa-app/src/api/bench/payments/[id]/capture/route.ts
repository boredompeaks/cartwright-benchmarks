/**
 * Benchmark-only storefront capture seam.
 *
 * Medusa 2.24 has no Store API capture endpoint; the only core route is the
 * Admin API (`POST /admin/payments/:id/capture`). Using admin credentials for a
 * customer payment would be a privilege shortcut, so this benchmark-only route
 * runs the same official `capturePaymentWorkflow` inside Medusa, driven by the
 * mock-gateway payment provider (which confirms the intent at the gateway).
 *
 * It is not an admin API and it never fabricates a captured state: the
 * workflow's capture row exists only if the provider confirm succeeded.
 *
 * Guard: `x-bench-payment-seam: $BENCH_PAYMENT_SEAM_TOKEN`. The seam is
 * disabled (503) when the token is unset.
 */

import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { capturePaymentWorkflow } from "@medusajs/core-flows"

export async function POST(req: MedusaRequest, res: MedusaResponse): Promise<void> {
  const expected = process.env.BENCH_PAYMENT_SEAM_TOKEN
  if (!expected) {
    res.status(503).json({ message: "benchmark payment seam is disabled: BENCH_PAYMENT_SEAM_TOKEN is unset" })
    return
  }
  if (req.headers["x-bench-payment-seam"] !== expected) {
    res.status(401).json({ message: "invalid benchmark payment seam token" })
    return
  }

  const paymentId = req.params.id
  if (!paymentId) {
    res.status(400).json({ message: "payment id is required" })
    return
  }

  try {
    const { result } = await capturePaymentWorkflow(req.scope).run({
      input: { payment_id: paymentId },
    })
    res.status(200).json({ payment: result })
  } catch (error) {
    // A gateway fault/timeout is a real failed capture: report it and keep the
    // payment module's rollback (no capture row) intact.
    res.status(502).json({ message: error instanceof Error ? error.message : String(error) })
  }
}

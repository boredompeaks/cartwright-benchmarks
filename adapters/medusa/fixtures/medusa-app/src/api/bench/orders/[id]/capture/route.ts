/**
 * Benchmark-only storefront capture seam, resolved by order id.
 *
 * Medusa's API layer strips every `payment_collection` field path from
 * responses, so a storefront client can never read the payment id of a
 * completed order. This route resolves the order's payment server-side with
 * query.graph (no admin credentials, no direct database writes) and then runs
 * the same official `capturePaymentWorkflow` as POST /bench/payments/:id/capture
 * with the mock-gateway payment provider.
 *
 * It never fabricates a captured state: Medusa writes the capture row only if
 * the provider confirm succeeded, and the response carries the workflow's real
 * payment result (including captured_at). An already-captured payment is
 * returned idempotently with `already_captured: true` and is not captured twice.
 *
 * Guard: `x-bench-payment-seam: $BENCH_PAYMENT_SEAM_TOKEN`. The seam is
 * disabled (503) when the token is unset.
 */

import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { capturePaymentWorkflow } from "@medusajs/core-flows"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

type SeamPayment = {
  id: string
  provider_id?: string | null
  captured_at?: string | null
  amount?: unknown
  currency_code?: string | null
}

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

  const orderId = req.params.id
  if (!orderId) {
    res.status(400).json({ message: "order id is required" })
    return
  }

  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data: orders } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "payment_status",
      "payment_collections.id",
      "payment_collections.payments.id",
      "payment_collections.payments.provider_id",
      "payment_collections.payments.captured_at",
      "payment_collections.payments.amount",
      "payment_collections.payments.currency_code",
    ],
    filters: { id: orderId },
  })

  const order = orders?.[0] as
    | { id: string; payment_collections?: Array<{ payments?: SeamPayment[] }> }
    | undefined
  if (!order) {
    res.status(404).json({ message: `order ${orderId} not found` })
    return
  }

  const payments = (order.payment_collections ?? []).flatMap((collection) => collection.payments ?? [])
  const alreadyCaptured = payments.find((payment) => payment.captured_at)
  if (alreadyCaptured) {
    res.status(200).json({ payment: alreadyCaptured, already_captured: true })
    return
  }

  const payment = payments[0]
  if (!payment?.id) {
    res.status(409).json({ message: `order ${orderId} has no payment to capture` })
    return
  }

  try {
    const { result } = await capturePaymentWorkflow(req.scope).run({
      input: { payment_id: payment.id },
    })
    res.status(200).json({ payment: result, already_captured: false })
  } catch (error) {
    // A gateway fault/timeout is a real failed capture: report it and keep the
    // payment module's rollback (no capture row) intact.
    res.status(502).json({ message: error instanceof Error ? error.message : String(error) })
  }
}

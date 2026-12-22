/**
 * Benchmark-only Medusa v2 payment provider for the shared mock gateway.
 *
 * Protocol: docs/GATEWAY-CONTRACT.md (intent -> confirm -> refund, deterministic
 * latency and a 3% deterministic fault schedule).
 *
 * Honesty rules:
 * - A Medusa capture exists only after the gateway confirmed the intent. A
 *   failed/timeout/5xx confirm throws, so the payment module rolls back its
 *   capture row instead of recording a fake captured payment.
 * - `authorizePayment` does not confirm. It only reads the intent and reports
 *   the real gateway status. `capturePayment` performs the confirm.
 * - No admin credentials and no direct database writes are used.
 */

import { createHmac, timingSafeEqual } from "node:crypto"

import { AbstractPaymentProvider, MedusaError } from "@medusajs/framework/utils"
import type {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  Logger,
  PaymentSessionStatus,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "@medusajs/framework/types"

type Options = {
  gatewayUrl?: string
  webhookSecret?: string
  timeoutMs?: number
}

type InjectedDependencies = {
  logger: Logger
}

type Intent = {
  id: string
  status: string
  amount_minor?: number
  currency?: string
  order_ref?: string
  idempotency_key?: string
  payment_id?: string
}

/**
 * The benchmark currency (INR) has two minor units. The gateway speaks minor
 * units while Medusa providers receive major units.
 */
function toMinorUnits(value: unknown): number {
  const numeric = Number((value as { numeric?: string | number })?.numeric ?? value)
  if (!Number.isFinite(numeric)) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, `cannot convert payment amount ${String(value)} to minor units`)
  }
  return Math.round(numeric * 100)
}

function toMajorUnits(amountMinor: unknown): string {
  const minor = Number(amountMinor)
  return Number.isFinite(minor) ? (minor / 100).toFixed(2) : "0.00"
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, sortKeys(entry)]),
    )
  }
  return value
}

class MockGatewayPaymentProviderService extends AbstractPaymentProvider<Options> {
  static identifier = "mock-gateway"

  protected logger_: Logger
  protected options_: Required<Pick<Options, "gatewayUrl" | "timeoutMs">> & Options

  constructor(container: InjectedDependencies, options: Options) {
    super(container, options)
    this.logger_ = container.logger
    this.options_ = {
      gatewayUrl: "http://host.docker.internal:9099",
      timeoutMs: 15000,
      ...options,
    }
  }

  static validateOptions(options: Record<string, unknown>): void {
    if (options.gatewayUrl !== undefined && typeof options.gatewayUrl !== "string") {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "mock-gateway gatewayUrl must be a string")
    }
  }

  private async gateway<T>(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const base = this.options_.gatewayUrl.endsWith("/") ? this.options_.gatewayUrl : `${this.options_.gatewayUrl}/`
    const url = new URL(path.replace(/^\//, ""), base)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options_.timeoutMs)
    try {
      const response = await fetch(url, {
        method: init.method || "GET",
        headers: { accept: "application/json", ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: controller.signal,
      })
      const text = await response.text()
      let body: unknown = null
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        body = text
      }
      if (!response.ok) {
        // Includes the deterministic http_500 / timeout_504 faults: a failed
        // confirm is an error, never a captured payment.
        throw new MedusaError(
          MedusaError.Types.UNEXPECTED_STATE,
          `mock gateway ${init.method || "GET"} ${path} returned ${response.status}: ${typeof body === "string" ? body : JSON.stringify(body)}`,
        )
      }
      return body as T
    } finally {
      clearTimeout(timer)
    }
  }

  private intentId(data?: Record<string, unknown>): string {
    const id = data?.intent_id
    if (!id || typeof id !== "string") {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "payment data has no mock-gateway intent_id")
    }
    return id
  }

  private async readIntent(data?: Record<string, unknown>): Promise<Intent> {
    return this.gateway<Intent>(`/v1/intents/${encodeURIComponent(this.intentId(data))}`)
  }

  private statusOf(intent: Intent): PaymentSessionStatus {
    switch (String(intent.status)) {
      case "succeeded":
      case "captured":
        return "captured"
      case "requires_payment":
      case "requires_confirmation":
      case "requires_payment_method":
      case "requires_action":
        return "authorized"
      case "canceled":
        return "canceled"
      case "failed":
        return "error"
      default:
        return "pending"
    }
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const amountMinor = toMinorUnits(input.amount)
    const currency = String(input.currency_code || "inr").toUpperCase()
    const sessionId = input.context?.session_id ? String(input.context.session_id) : ""
    const orderRef = String(input.data?.order_ref || (sessionId ? `session:${sessionId}` : `medusa:${Date.now()}`))
    const idempotencyKey = String(input.data?.idempotency_key || input.context?.idempotency_key || `${orderRef}:create:${amountMinor}`)
    const intent = await this.gateway<Intent>("/v1/intents", {
      method: "POST",
      body: { amount_minor: amountMinor, currency, order_ref: orderRef, idempotency_key: idempotencyKey },
    })
    return {
      id: intent.id,
      data: {
        ...input.data,
        intent_id: intent.id,
        order_ref: orderRef,
        idempotency_key: idempotencyKey,
        amount_minor: amountMinor,
        currency,
        gateway_status: intent.status,
      },
    }
  }

  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    const amountMinor = toMinorUnits(input.amount)
    if (Number(input.data?.amount_minor) === amountMinor) {
      return { data: input.data, status: "pending" }
    }
    const currency = String(input.currency_code || input.data?.currency || "inr").toUpperCase()
    const orderRef = String(input.data?.order_ref || input.context?.session_id || "")
    const idempotencyKey = `${orderRef}:update:${amountMinor}`
    const intent = await this.gateway<Intent>("/v1/intents", {
      method: "POST",
      body: { amount_minor: amountMinor, currency, order_ref: orderRef, idempotency_key: idempotencyKey },
    })
    return {
      data: {
        ...input.data,
        intent_id: intent.id,
        amount_minor: amountMinor,
        idempotency_key: idempotencyKey,
        gateway_status: intent.status,
      },
      status: "pending",
    }
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    // The mock gateway has no delete endpoint; the intent stays for evidence.
    return { data: input.data }
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const intent = await this.readIntent(input.data)
    return {
      status: this.statusOf(intent),
      data: { ...input.data, gateway_status: intent.status },
    }
  }

  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const intentId = this.intentId(input.data)
    const idempotencyKey = String(
      input.context?.idempotency_key || input.data?.idempotency_key || `${intentId}:confirm`,
    )
    const result = await this.gateway<{ id: string; status: string; payment_id?: string; duplicate?: boolean }>(
      `/v1/intents/${encodeURIComponent(intentId)}/confirm`,
      { method: "POST", body: { idempotency_key: idempotencyKey, payment_ref: idempotencyKey } },
    )
    if (result.status !== "succeeded") {
      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        `mock gateway confirm for ${intentId} returned ${result.status}; refusing to record a capture`,
      )
    }
    return {
      data: {
        ...input.data,
        gateway_payment_id: result.payment_id,
        gateway_status: result.status,
        gateway_duplicate: Boolean(result.duplicate),
        capture_idempotency_key: idempotencyKey,
      },
    }
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const intentId = this.intentId(input.data)
    const amountMinor = toMinorUnits(input.amount)
    const idempotencyKey = String(
      input.context?.idempotency_key || input.data?.capture_idempotency_key || `${intentId}:refund:${amountMinor}`,
    )
    const result = await this.gateway<{ id?: string; status?: string }>(
      `/v1/intents/${encodeURIComponent(intentId)}/refund`,
      { method: "POST", body: { amount_minor: amountMinor, idempotency_key: idempotencyKey } },
    )
    return {
      data: {
        ...input.data,
        gateway_refund_id: result?.id,
        gateway_refund_status: result?.status,
        refund_idempotency_key: idempotencyKey,
      },
    }
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const intent = await this.readIntent(input.data)
    return { data: { ...input.data, gateway_status: intent.status } }
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    // No cancel endpoint in the gateway contract; never invent a canceled state.
    return { data: input.data }
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const intent = await this.readIntent(input.data)
    return { status: this.statusOf(intent), data: { ...input.data, gateway_status: intent.status } }
  }

  /**
   * Verify the gateway event signature, failing closed. The gateway signs hex
   * HMAC-SHA256 of canonical JSON with the shared secret; an unsigned or
   * mismatched event is never applied to a payment.
   */
  private verifyEvent(event: Record<string, any>): boolean {
    const signature = String(event.signature || "")
    if (!/^[0-9a-f]{64}$/i.test(signature)) return false
    const { signature: _signature, ...rest } = event
    const canonical = JSON.stringify(sortKeys(rest))
    const expected = createHmac("sha256", this.options_.webhookSecret || "mock-gateway-secret")
      .update(canonical)
      .digest("hex")
    const provided = Buffer.from(signature, "hex")
    const wanted = Buffer.from(expected, "hex")
    return provided.length === wanted.length && timingSafeEqual(provided, wanted)
  }

  async getWebhookActionAndData(
    payload: ProviderWebhookPayload["payload"],
  ): Promise<WebhookActionResult> {
    const event = (payload?.data || {}) as Record<string, any>
    if (!this.verifyEvent(event)) {
      this.logger_.warn("mock-gateway webhook event rejected: missing or invalid signature")
      return { action: "not_supported" }
    }
    const intentId = String(event.intent_id || event.data?.intent_id || "")
    if (!intentId) return { action: "not_supported" }
    const intent = await this.gateway<Intent>(`/v1/intents/${encodeURIComponent(intentId)}`)
    // initiatePayment stores `session:<medusa session id>` as order_ref.
    const orderRef = String(intent.order_ref || event.order_ref || "")
    const sessionId = orderRef.startsWith("session:") ? orderRef.slice("session:".length) : ""
    if (!sessionId) return { action: "not_supported" }
    const status = String(event.status || intent.status)
    const amount = toMajorUnits(intent.amount_minor)
    switch (status) {
      case "succeeded":
      case "captured":
        return { action: "captured", data: { session_id: sessionId, amount } }
      case "requires_payment":
      case "requires_confirmation":
        return { action: "authorized", data: { session_id: sessionId, amount } }
      case "failed":
        return { action: "failed", data: { session_id: sessionId, amount } }
      case "canceled":
        return { action: "canceled", data: { session_id: sessionId, amount } }
      default:
        return { action: "pending", data: { session_id: sessionId, amount } }
    }
  }
}

export default MockGatewayPaymentProviderService

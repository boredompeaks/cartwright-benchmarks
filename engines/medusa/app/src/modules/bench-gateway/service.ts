/**
 * Medusa 2.24 payment provider for the benchmark's mock gateway (Stripe-shaped intents, signed webhooks).
 *
 *  initiatePayment   creates the intent server-side (idempotency key = Medusa's payment session id) and hands the
 *                    shopper the intent id + client secret, exactly as a Stripe provider does.
 *  authorizePayment  reads the intent: succeeded -> "captured" (the gateway captures on confirm), else "pending".
 *                    It never confirms on the shopper's behalf, so Medusa records money only after the gateway took it.
 *  getWebhookActionAndData  verifies the gateway's HMAC signature (t=..,v1=hmac(secret, t.body), 300 s tolerance);
 *                    payment_intent.succeeded -> SUCCESSFUL. Medusa's processPaymentWorkflow then authorizes, captures
 *                    and completes the cart if the shopper never did (the counterpart of Saleor's auto-completion).
 */
import { createHmac, timingSafeEqual } from "node:crypto"
import { AbstractPaymentProvider, MedusaError, PaymentActions } from "@medusajs/framework/utils"
import type {
  AuthorizePaymentInput, AuthorizePaymentOutput, CancelPaymentInput, CancelPaymentOutput, CapturePaymentInput,
  CapturePaymentOutput, DeletePaymentInput, DeletePaymentOutput, GetPaymentStatusInput, GetPaymentStatusOutput,
  InitiatePaymentInput, InitiatePaymentOutput, ProviderWebhookPayload, RefundPaymentInput, RefundPaymentOutput,
  RetrievePaymentInput, RetrievePaymentOutput, UpdatePaymentInput, UpdatePaymentOutput, WebhookActionResult,
} from "@medusajs/framework/types"

type Options = { gatewayUrl?: string; webhookSecret?: string; publicUrl?: string; timeoutMs?: number }
type Intent = { id: string; status: string; amount_minor: number; currency: string; client_secret?: string; metadata?: Record<string, unknown> }

const minor = (v: unknown) => {
  const n = Number((v as { numeric?: unknown })?.numeric ?? v)
  if (!Number.isFinite(n)) throw new MedusaError(MedusaError.Types.INVALID_DATA, `bad amount ${String(v)}`)
  return Math.round(n * 100)
}

class BenchGatewayProvider extends AbstractPaymentProvider<Options> {
  static identifier = "bench-gateway"
  protected o: Required<Options>

  constructor(container: Record<string, unknown>, options: Options) {
    super(container, options)
    this.o = {
      gatewayUrl: options.gatewayUrl || "http://127.0.0.1:9099",
      webhookSecret: options.webhookSecret || "bench-webhook-secret",
      publicUrl: options.publicUrl || "http://127.0.0.1:9000",
      timeoutMs: options.timeoutMs || 15000,
    }
  }

  private async gw<T>(path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), this.o.timeoutMs)
    try {
      const r = await fetch(this.o.gatewayUrl + path, {
        method, signal: ac.signal,
        headers: { "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const j = (await r.json().catch(() => null)) as T
      if (!r.ok) throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `gateway ${method} ${path} -> ${r.status}`)
      return j
    } finally {
      clearTimeout(t)
    }
  }

  private id(data?: Record<string, unknown>): string {
    const id = data?.intent_id
    if (typeof id !== "string" || !id) throw new MedusaError(MedusaError.Types.INVALID_DATA, "no intent_id in payment data")
    return id
  }

  private status(i: Intent) {
    return i.status === "succeeded" ? "captured" : i.status === "canceled" ? "canceled" : "pending"
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    const session = String(input.data?.session_id || input.context?.idempotency_key || "")
    const i = await this.gw<Intent>("/v1/intents", "POST", {
      amount_minor: minor(input.amount), currency: String(input.currency_code).toUpperCase(), reference: session,
      webhook_url: `${this.o.publicUrl}/hooks/payment/${BenchGatewayProvider.identifier}_gateway`,
      metadata: { session_id: session },
    }, { "idempotency-key": `medusa-${session}` })
    return { id: i.id, data: { intent_id: i.id, client_secret: i.client_secret, session_id: session } }
  }

  // an amount change after the intent exists (cart edited after payment started): a fresh intent, keyed on the amount
  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    const session = String(input.data?.session_id || "")
    const i = await this.gw<Intent>("/v1/intents", "POST", {
      amount_minor: minor(input.amount), currency: String(input.currency_code).toUpperCase(), reference: session,
      webhook_url: `${this.o.publicUrl}/hooks/payment/${BenchGatewayProvider.identifier}_gateway`,
      metadata: { session_id: session },
    }, { "idempotency-key": `medusa-${session}-${minor(input.amount)}` })
    return { data: { ...input.data, intent_id: i.id, client_secret: i.client_secret } }
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const i = await this.gw<Intent>(`/v1/intents/${encodeURIComponent(this.id(input.data))}`)
    return { status: this.status(i), data: { ...input.data, gateway_status: i.status } }
  }

  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const i = await this.gw<Intent>(`/v1/intents/${encodeURIComponent(this.id(input.data))}/capture`, "POST", {})
    return { data: { ...input.data, gateway_status: i.status } }
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const i = await this.gw<Intent>(`/v1/intents/${encodeURIComponent(this.id(input.data))}/refund`, "POST", { amount_minor: minor(input.amount) })
    return { data: { ...input.data, gateway_status: i.status } }
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const i = await this.gw<Intent>(`/v1/intents/${encodeURIComponent(this.id(input.data))}`)
    return { status: this.status(i), data: input.data }
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    return { data: { ...(await this.gw<Intent>(`/v1/intents/${encodeURIComponent(this.id(input.data))}`)) } }
  }

  // the gateway has no cancel; an unconfirmed intent simply expires, so these only clear Medusa's side
  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> { return { data: input.data } }
  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> { return { data: input.data } }

  async getWebhookActionAndData(payload: ProviderWebhookPayload["payload"]): Promise<WebhookActionResult> {
    const raw = Buffer.isBuffer(payload.rawData) ? payload.rawData.toString("utf8") : String(payload.rawData ?? "")
    const sig = String((payload.headers as Record<string, unknown>)?.["x-mock-signature"] ?? "")
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig)
    const fresh = m && Math.abs(Date.now() / 1000 - Number(m[1])) <= 300
    const want = m ? createHmac("sha256", this.o.webhookSecret).update(`${m[1]}.${raw}`).digest("hex") : ""
    if (!m || !fresh || !timingSafeEqual(Buffer.from(want), Buffer.from(m[2]))) {
      return { action: PaymentActions.NOT_SUPPORTED }     // a bad signature is dropped, as Medusa's Stripe provider does
    }
    const ev = JSON.parse(raw) as { type: string; data: { intent_id: string; amount_minor: number; metadata?: { session_id?: string } } }
    const session_id = ev.data?.metadata?.session_id
    if (ev.type === "payment_intent.succeeded" && session_id) {
      return { action: PaymentActions.SUCCESSFUL, data: { session_id, amount: ev.data.amount_minor / 100 } }
    }
    return { action: PaymentActions.NOT_SUPPORTED }
  }
}

export default BenchGatewayProvider

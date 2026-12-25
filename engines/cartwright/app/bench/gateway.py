"""A ProviderAdapter (orders/provider.py) for the benchmark's mock gateway.

The mock gateway has one object per payment, the intent (pi_...), so the gateway order id, the payment id and the
refund target are all the intent id. Cartwright's verify step sends the gateway order id, the payment id and a
signature; with this gateway the shopper's client gets the intent's client secret when it confirms, and that is the
signature, checked against the intent read back from the gateway. Cartwright's core then reads the payment again and
binds its id, order id, amount (integer minor units) and captured status, exactly as with Razorpay.
"""
import hashlib
import hmac
import json
import os
import urllib.error
import urllib.request

from django.conf import settings

from orders.provider import (
    PaymentRecord,
    ProviderPaymentNotFound,
    ProviderRefundNotFound,
    ProviderRefundRefused,
    ProviderSignatureRejected,
    ProviderUnavailable,
    RefundRecord,
    WEBHOOK_SIGNATURE_HEX_LENGTH,
)

GATEWAY = os.environ.get("GATEWAY_URL", "http://127.0.0.1:9099").rstrip("/")
PUBLIC = os.environ.get("BENCH_PUBLIC_URL", "http://127.0.0.1:3000").rstrip("/")
TIMEOUT = float(os.environ.get("BENCH_GATEWAY_TIMEOUT", "10"))
STATUS = {"succeeded": "captured", "requires_confirmation": "created", "failed": "failed"}


def _call(method, path, body=None, idempotency_key=None):
    data = None if body is None else json.dumps(body).encode()
    headers = {"content-type": "application/json"}
    if idempotency_key:
        headers["idempotency-key"] = idempotency_key
    req = urllib.request.Request(GATEWAY + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"null")
        except ValueError:
            return e.code, None
    except Exception as exc:  # connection refused, timeout: the provider cannot be read
        raise ProviderUnavailable(f"{type(exc).__name__}: {exc}") from exc


def _intent(intent_id):
    st, it = _call("GET", f"/v1/intents/{intent_id}")
    if st == 404:
        raise ProviderPaymentNotFound(intent_id)
    if st != 200 or not isinstance(it, dict):
        raise ProviderUnavailable(f"gateway {st}")
    return it


def _record(it):
    return PaymentRecord(id=it["id"], gateway_order_id=it["id"], amount_minor=it["amount_minor"],
                         currency=it["currency"], status=STATUS.get(it["status"], it["status"]), raw=it)


class BenchAdapter:
    def verify_payment_signature(self, payload):
        order_id = payload.get("razorpay_order_id")
        payment_id = payload.get("razorpay_payment_id")
        signature = payload.get("razorpay_signature") or ""
        if not order_id or order_id != payment_id:
            raise ProviderSignatureRejected("payment does not name its intent")
        it = _intent(payment_id)
        if not hmac.compare_digest(str(it.get("client_secret") or ""), str(signature)):
            raise ProviderSignatureRejected("client secret does not match the intent")

    def fetch_payment_record(self, payment_id):
        return _record(_intent(payment_id))

    def create_order_intent(self, amount_minor, currency, receipt):
        # the receipt is Cartwright's own order reference: with the amount it makes the idempotency key
        st, it = _call("POST", "/v1/intents", {"amount_minor": amount_minor, "currency": currency, "reference": receipt,
                                               "metadata": {"receipt": receipt},
                                               "webhook_url": PUBLIC + "/api/v1/webhooks/bench/"},
                       idempotency_key=f"cw-{receipt}-{amount_minor}")
        if st != 200 or not isinstance(it, dict) or not it.get("id"):
            raise ProviderUnavailable(f"gateway {st}")
        return it["id"]

    def fetch_order_intent_by_receipt(self, receipt, amount_minor, currency):
        # the gateway's idempotency key returns the same intent for the same receipt and amount
        return self.create_order_intent(amount_minor, currency, receipt)

    def list_payments_for_order(self, gateway_order_id):
        return [_record(_intent(gateway_order_id))]

    def create_refund(self, payment_id, amount_minor, idempotency_key):
        st, r = _call("POST", f"/v1/intents/{payment_id}/refund", {"amount_minor": amount_minor}, idempotency_key=idempotency_key)
        if st == 400:
            raise ProviderRefundRefused(str(r))
        if st != 200 or not isinstance(r, dict):
            raise ProviderUnavailable(f"gateway {st}")
        return r.get("refund_id") or r.get("id") or f"{payment_id}-refund"

    def fetch_refund(self, payment_id, refund_id):
        raise ProviderRefundNotFound(refund_id)

    def list_refunds_for_payment(self, payment_id):
        return []

    def verify_webhook_signature(self, raw_body, signature):
        # the bridge in bench/webhook.py signs what it hands Cartwright's webhook with Cartwright's own secret
        try:
            candidate = signature.encode("ascii")
        except (UnicodeEncodeError, AttributeError):
            return False
        if len(candidate) != WEBHOOK_SIGNATURE_HEX_LENGTH:
            return False
        expected = hmac.new(settings.RAZORPAY_WEBHOOK_SECRET.encode(), raw_body, hashlib.sha256).hexdigest()
        return hmac.compare_digest(expected.encode("ascii"), candidate)

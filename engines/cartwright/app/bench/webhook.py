"""The mock gateway's webhook, bridged into Cartwright's own provider webhook.

The mock gateway signs its deliveries its own way (X-Mock-Signature: t=..,v1=hmac(secret, t.body), 300 s window) and
sends its own event shape. This view checks that signature on the raw body, rewrites the event in the provider shape
Cartwright's webhook reads (payment.captured with payload.payment.entity), signs that body with Cartwright's own
webhook secret and calls Cartwright's webhook view in the same process, with the delivery's event id and sender
address. Recording, de-duplication, the order lock and the capture all run in Cartwright's code; this file only
translates the wire format, as a real provider integration would.
"""
import hashlib
import hmac
import json
import os
import re
import time

from django.conf import settings
from django.http import JsonResponse
from django.test.client import RequestFactory
from django.views.decorators.csrf import csrf_exempt

from orders.webhooks import WEBHOOK_EVENT_ID_HEADER, WEBHOOK_SIGNATURE_HEADER, razorpay_webhook

MOCK_SECRET = os.environ.get("MOCK_WEBHOOK_SECRET", "bench-webhook-secret").encode()
SIG = re.compile(r"^t=(\d+),v1=([0-9a-f]{64})$")
_factory = RequestFactory()


def _mock_signature_ok(raw, header):
    m = SIG.match(header or "")
    if not m or abs(time.time() - int(m.group(1))) > 300:
        return False
    expected = hmac.new(MOCK_SECRET, m.group(1).encode() + b"." + raw, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, m.group(2))


def _provider_event(ev):
    d = ev.get("data") or {}
    if ev.get("type") == "payment_intent.succeeded":
        entity = {"id": d.get("intent_id"), "order_id": d.get("intent_id"), "amount": d.get("amount_minor"),
                  "currency": d.get("currency"), "status": "captured", "notes": d.get("metadata") or {}}
        return {"event": "payment.captured", "created_at": int((ev.get("created") or 0) / 1000),
                "payload": {"payment": {"entity": entity}}}
    # any other gateway event is recorded by Cartwright as an event it has no handler for
    return {"event": "bench." + str(ev.get("type") or "unknown"), "created_at": int((ev.get("created") or 0) / 1000),
            "payload": {"payment": {"entity": {"id": d.get("intent_id"), "order_id": d.get("intent_id")}}}}


@csrf_exempt
def bench_webhook(request):
    if request.method != "POST":
        return JsonResponse({"error": "method not allowed"}, status=405)
    raw = request.body
    if not _mock_signature_ok(raw, request.headers.get("X-Mock-Signature")):
        return JsonResponse({"error": "Invalid webhook signature"}, status=400)
    try:
        ev = json.loads(raw)
    except ValueError:
        return JsonResponse({"error": "Invalid webhook payload"}, status=400)
    body = json.dumps(_provider_event(ev), separators=(",", ":")).encode()
    sig = hmac.new(settings.RAZORPAY_WEBHOOK_SECRET.encode(), body, hashlib.sha256).hexdigest()
    meta = {"HTTP_" + WEBHOOK_SIGNATURE_HEADER.upper().replace("-", "_"): sig,
            "HTTP_" + WEBHOOK_EVENT_ID_HEADER.upper().replace("-", "_"): str(ev.get("id") or ""),
            "REMOTE_ADDR": request.META.get("REMOTE_ADDR", ""),
            "HTTP_X_FORWARDED_FOR": request.META.get("HTTP_X_FORWARDED_FOR", ""),
            "HTTP_HOST": request.get_host(), "wsgi.url_scheme": request.scheme}
    inner = _factory.post("/api/v1/webhooks/razorpay/", data=body, content_type="application/json", **meta)
    inner.request_id = getattr(request, "request_id", None)
    response = razorpay_webhook(inner)
    if hasattr(response, "render"):
        response.render()
    return response

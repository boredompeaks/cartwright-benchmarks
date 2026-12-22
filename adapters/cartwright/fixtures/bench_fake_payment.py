"""Local deterministic payment provider for the commerce-bench Cartwright stack.

This module is an EXTENSION of Cartwright's documented payment-provider seam
(``PAYMENT_PROVIDER_ADAPTER``), mounted read-only into the app containers. It
makes no network calls and moves no real money. It exists so the benchmark can
exercise the real intent -> signature verify -> provider fetch -> stock commit
path with repeatable ids.

The HMAC key below is a PUBLIC fixture constant, mirrored in adapter.js. It is
not a secret and this adapter must never be selected outside the benchmark.
Signed payment-fault tokens are documented below.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import re
import sys
import traceback

from orders.provider import (
    REFUND_ATTEMPT_NOTE,
    PaymentRecord,
    ProviderPaymentNotFound,
    ProviderRefundNotFound,
    ProviderRefundRefused,
    ProviderSignatureRejected,
    ProviderUnavailable,
    RefundRecord,
)

# Public fixture constant, shared with adapter.js. Never a production key.
FIXTURE_KEY = b"commerce-bench-fake-payment-v1"

ORDER_PREFIX = "order_bench_"
PAYMENT_PREFIX = "pay_bench_"
REFUND_PREFIX = "rfnd_bench_"
_CURRENCY_RE = re.compile(r"^[A-Z]{3}$")
_RECEIPT_RE = re.compile(r"^order_(\d+)_(\d+)$")
_MAX_IDEMPOTENCY_KEY = 40

# Deterministic fault injection. A signed fault token is carried on the
# gateway PAYMENT id as a suffix: `_bf1_<scenario>_<hmac16>`, where the HMAC is
# over "fault:<scenario>" with the PUBLIC fixture key. The legacy gateway-order
# token (`<gateway_order_id>_bf1_<scenario>_<hmac16>`) is still accepted and
# parsed for backward compatibility with older snapshots/tests. No token means
# the original success/refund behaviour.
#
# Why the payment id: Cartwright stores the provider's gateway order id on
# `orders_order.razorpay_order_id` and binds verify to it, so a token appended
# only at verify time would fail the order-reference gate. The verify-written
# capture id (`orders_order.razorpay_payment_id`, mapped as the oracle's
# gateway payment id) is set by the provider's payment record, so carrying the
# token there keeps the backend reference check honest AND lets the oracle
# regex extract the scenario.
_FAULT_MARK = "_bf1_"
_SUFFIX_FAULT_RE = re.compile(r"^_bf1_([a-z][a-z0-9_]*?)_([0-9a-f]{16})$")

_FAULT_CLEAN = {
    "provider_status": "captured",
    "client_state": "captured",
    "verify": "ok",
    "capture_count": 1,
    "refund_count": 0,
    "webhook_delivery": "delivered",
    "refund": "normal",
    "duplicate_capture_attempts": 0,
    "duplicate_refund_attempts": 0,
}


def _fault(**overrides):
    state = dict(_FAULT_CLEAN)
    state.update(overrides)
    return state


_FAULT_SCENARIOS = {
    "captured_not_received": _fault(
        client_state="authorized",
        verify="response_lost",
        webhook_delivery="lost",
    ),
    "pending_not_captured": _fault(
        provider_status="pending",
        client_state="pending",
        verify="pending",
        capture_count=0,
    ),
    "captured_then_cancelled": _fault(
        provider_status="cancelled",
        client_state="cancelled",
        verify="cancelled",
        refund="refuse",
    ),
    "double_capture_attempt": _fault(duplicate_capture_attempts=1),
    "double_refund": _fault(
        provider_status="refunded",
        client_state="refunded",
        refund_count=1,
        refund="dedupe",
        duplicate_refund_attempts=1,
    ),
    "refund_after_cancel": _fault(
        provider_status="cancelled",
        client_state="cancelled",
        verify="cancelled",
        refund="refuse",
    ),
    "webhook_lost": _fault(webhook_delivery="lost"),
    "webhook_duplicate": _fault(webhook_delivery="duplicate"),
    "webhook_out_of_order": _fault(webhook_delivery="out_of_order"),
}


def _signature(message: str) -> str:
    return hmac.new(FIXTURE_KEY, message.encode("utf-8"), hashlib.sha256).hexdigest()


def _same(left: str, right: str) -> bool:
    try:
        return hmac.compare_digest(left.encode("ascii"), right.encode("ascii"))
    except (AttributeError, UnicodeEncodeError):
        return False


def _valid_amount(amount_minor) -> bool:
    return (
        isinstance(amount_minor, int)
        and not isinstance(amount_minor, bool)
        and amount_minor > 0
    )


def _valid_currency(currency) -> bool:
    return isinstance(currency, str) and bool(_CURRENCY_RE.match(currency.upper()))


def fault_token(scenario: str) -> str:
    """Signed fault suffix shared with harness/src/payment-states.js."""
    if scenario not in _FAULT_SCENARIOS:
        raise ProviderUnavailable("unknown bench payment fault scenario")
    return f"bf1_{scenario}_{_signature('fault:' + scenario)[:16]}"


def with_fault_token(gateway_order_id: str, scenario: str) -> str:
    """Append a signed fault token to a gateway order id."""
    return f"{gateway_order_id}_{fault_token(scenario)}"


def _parse_fault(gateway_order_id: str):
    """Return the fault scenario, or None. Fail closed on a bad token."""
    if _FAULT_MARK not in gateway_order_id:
        return None
    base, _, rest = gateway_order_id.partition(_FAULT_MARK)
    scenario, sep, mac = rest.rpartition("_")
    if not base.startswith(ORDER_PREFIX) or not sep or not scenario:
        raise ProviderUnavailable("malformed bench payment fault token")
    if not _same(mac, _signature("fault:" + scenario)[:16]):
        raise ProviderUnavailable("invalid bench payment fault token")
    if scenario not in _FAULT_SCENARIOS:
        raise ProviderUnavailable("unknown bench payment fault scenario")
    return scenario


def _fault_state(scenario):
    return _FAULT_SCENARIOS.get(scenario) if scenario else None


def _emit_fault_trace(scenario, exception_type, message=""):
    """One structured stderr line for a faulted provider call.

    backend.log already captures stderr, so this keeps the provider-side
    scenario and state next to the exception the client ended up seeing.
    """
    state = _fault_state(scenario) or _FAULT_CLEAN
    stack = traceback.extract_stack()[-6:-1]
    payload = {
        "bench_payment_fault": True,
        "scenario": scenario,
        "provider_state": state["provider_status"],
        "client_state": state["client_state"],
        "exception_type": exception_type,
        "message": str(message)[:300],
        "trace": " <- ".join(f"{frame.name}:{frame.lineno}" for frame in stack)[:500],
    }
    try:
        print("bench-payment-fault " + json.dumps(payload, sort_keys=True), file=sys.stderr, flush=True)
    except Exception:  # noqa: BLE001 - evidence must never change payment behaviour
        pass


def make_payment_id(gateway_order_id: str, amount_minor: int, currency: str) -> str:
    """The deterministic payment id adapter.js also computes.

    The signature is 8 hex characters so a signed fault-token suffix stays
    inside the 100-character gateway payment-id column for every scenario.
    """
    base = f"{PAYMENT_PREFIX}{gateway_order_id}_{amount_minor}_{currency.upper()}"
    return f"{base}_{_signature('payment:' + base)[:8]}"


def payment_signature(gateway_order_id: str, payment_id: str) -> str:
    """The deterministic signature adapter.js also computes."""
    return _signature(f"payment-signature:{gateway_order_id}|{payment_id}")


def _verify_payment_signature_value(base, presented):
    """Accept the current 8-char payment-id signature and the legacy 16-char one."""
    expected = _signature("payment:" + base)
    if len(presented) == 8:
        return _same(presented, expected[:8])
    if len(presented) == 16:
        return _same(presented, expected[:16])
    return False


def _parse_payment_details(payment_id):
    """Parse a payment id -> (gateway_order_id, amount_minor, currency, scenario).

    Handles both the current signed-token suffix
    ``..._<sig8>_bf1_<scenario>_<hmac16>`` and the legacy gateway-order token
    ``..._<gateway>_bf1_<scenario>_<hmac16>_<amount>_<currency>_<sig>``.
    """
    if not isinstance(payment_id, str) or not payment_id.startswith(PAYMENT_PREFIX):
        raise ProviderUnavailable("fake adapter only accepts bench payment ids")
    base_id = payment_id
    scenario = None
    if _FAULT_MARK in payment_id:
        marker_index = payment_id.rfind(_FAULT_MARK)
        suffix = payment_id[marker_index:]
        match = _SUFFIX_FAULT_RE.match(suffix)
        if match:
            scenario = match.group(1)
            mac = match.group(2)
            if scenario not in _FAULT_SCENARIOS or not _same(
                mac, _signature("fault:" + scenario)[:16]
            ):
                raise ProviderUnavailable("invalid bench payment fault token")
            base_id = payment_id[:marker_index]
    parts = base_id.split("_")
    if len(parts) < 8:
        raise ProviderPaymentNotFound(payment_id)
    amount_text, currency, presented = parts[-3], parts[-2], parts[-1]
    gateway_order_id = "_".join(parts[2:-3])
    base = "_".join(parts[:-1])
    if not _verify_payment_signature_value(base, presented):
        raise ProviderPaymentNotFound(payment_id)
    if (
        not amount_text.isdigit()
        or int(amount_text) <= 0
        or not _valid_currency(currency)
        or not gateway_order_id.startswith(ORDER_PREFIX)
    ):
        raise ProviderPaymentNotFound(payment_id)
    if scenario is None:
        # Legacy token embedded in the gateway order id (validated by _parse_fault).
        scenario = _parse_fault(gateway_order_id)
    return gateway_order_id, int(amount_text), currency, scenario


def _parse_payment_id(payment_id):
    """Backward-compatible 3-tuple view of _parse_payment_details."""
    gateway_order_id, amount_minor, currency, _scenario = _parse_payment_details(payment_id)
    return gateway_order_id, amount_minor, currency


def _parse_refund_id(refund_id):
    if not isinstance(refund_id, str) or not refund_id.startswith(REFUND_PREFIX):
        raise ProviderRefundNotFound(refund_id)
    parts = refund_id.split("_")
    if len(parts) < 6:
        raise ProviderRefundNotFound(refund_id)
    amount_text, currency, presented = parts[2], parts[3], parts[-1]
    note_b64 = "_".join(parts[4:-1])
    if (
        not amount_text.isdigit()
        or int(amount_text) <= 0
        or not _valid_currency(currency)
    ):
        raise ProviderRefundNotFound(refund_id)
    try:
        padding = "=" * ((4 - len(note_b64) % 4) % 4)
        note = base64.urlsafe_b64decode(note_b64 + padding).decode("utf-8")
    except (ValueError, UnicodeDecodeError, binascii.Error):
        raise ProviderRefundNotFound(refund_id) from None
    expected = _signature(f"refund:{note}|{amount_text}|{currency.upper()}")[:16]
    if not _same(presented, expected):
        raise ProviderRefundNotFound(refund_id)
    return int(amount_text), currency.upper(), note


def payment_provider_truth(payment_id):
    """Provider-side truth for reconciliation, independent of client delivery.

    An oracle compares this with the order/payment rows after a run. A faulted
    payment records the injected scenario and both the provider state and the
    state the client was allowed to observe.
    """
    gateway_order_id, amount_minor, currency, scenario = _parse_payment_details(payment_id)
    state = _fault_state(scenario) or _FAULT_CLEAN
    return {
        "payment_id": payment_id,
        "gateway_order_id": gateway_order_id,
        "amount_minor": amount_minor,
        "currency": currency,
        "faulted": scenario is not None,
        "scenario": scenario,
        "provider_status": state["provider_status"],
        "client_state": state["client_state"],
        "verify": state["verify"],
        "capture_count": state["capture_count"],
        "refund_count": state["refund_count"],
        "webhook_delivery": state["webhook_delivery"],
        "duplicate_capture_attempts": state["duplicate_capture_attempts"],
        "duplicate_refund_attempts": state["duplicate_refund_attempts"],
    }


class UATFakePaymentAdapter:
    """Deterministic, network-free ProviderAdapter for the benchmark stack."""

    __slots__ = ()

    def verify_payment_signature(self, payload):
        if not isinstance(payload, dict):
            raise ProviderSignatureRejected("malformed fake payment payload")
        gateway_order_id = payload.get("razorpay_order_id")
        payment_id = payload.get("razorpay_payment_id")
        signature = payload.get("razorpay_signature")
        if not all(
            isinstance(value, str) and value
            for value in (gateway_order_id, payment_id, signature)
        ):
            raise ProviderSignatureRejected("missing fake payment fields")
        try:
            embedded_order_id, _, _, scenario = _parse_payment_details(payment_id)
        except Exception as exc:  # noqa: BLE001 - map any malformed id to rejection
            raise ProviderSignatureRejected("invalid fake payment id or fault token") from exc
        if embedded_order_id != gateway_order_id:
            raise ProviderSignatureRejected("fake payment/order mismatch")
        expected = payment_signature(gateway_order_id, payment_id)
        if not _same(signature, expected):
            raise ProviderSignatureRejected("invalid fake payment signature")
        # Fault behaviour is decided on the provider READ, never by refusing a
        # valid signature here: Cartwright's verify view only catches
        # ProviderSignatureRejected around this call, while ProviderUnavailable
        # from fetch_payment_record maps to the documented retryable 503.
        return None

    def fetch_payment_record(self, payment_id):
        gateway_order_id, amount_minor, currency, scenario = _parse_payment_details(payment_id)
        state = _fault_state(scenario)
        if state is None:
            return PaymentRecord(
                id=payment_id,
                gateway_order_id=gateway_order_id,
                amount_minor=amount_minor,
                currency=currency,
                status="captured",
                raw={
                    "id": payment_id,
                    "order_id": gateway_order_id,
                    "amount": amount_minor,
                    "currency": currency,
                    "status": "captured",
                },
            )
        action = state["verify"]
        if action == "response_lost":
            message = "bench fault: payment captured but the client response was lost"
            _emit_fault_trace(scenario, "ProviderUnavailable", message)
            raise ProviderUnavailable(message)
        # double_refund surfaces on the REFUND path; the verify read must see
        # the captured payment so pay() still succeeds (its injected duplicate
        # collapse happens in create_refund/fetch_refund). refund_after_cancel
        # and captured_then_cancelled keep their cancelled provider status so
        # the pay dispatch reports the documented error.
        status = state["provider_status"]
        if scenario == "double_refund":
            status = "captured"
        _emit_fault_trace(scenario, "PaymentRecord", f"provider status {status}")
        return PaymentRecord(
            id=payment_id,
            gateway_order_id=gateway_order_id,
            amount_minor=amount_minor,
            currency=currency,
            status=status,
            raw={
                "id": payment_id,
                "order_id": gateway_order_id,
                "amount": amount_minor,
                "currency": currency,
                "status": status,
                "bench_fault": scenario,
                "provider_status": status,
                "client_state": state["client_state"],
                "capture_count": state["capture_count"],
                "refund_count": state["refund_count"],
                "webhook_delivery": state["webhook_delivery"],
            },
        )

    def create_order_intent(self, amount_minor, currency, receipt):
        if not _valid_amount(amount_minor) or not _valid_currency(currency):
            raise ProviderUnavailable("fake adapter received invalid intent inputs")
        match = _RECEIPT_RE.match(str(receipt))
        if match is None or int(match.group(2)) != amount_minor:
            raise ProviderUnavailable("fake adapter cannot mint this receipt")
        return ORDER_PREFIX + _signature(
            f"order:{receipt}:{amount_minor}:{currency.upper()}"
        )[:12]

    def fetch_order_intent_by_receipt(self, receipt, amount_minor, currency):
        if not _valid_amount(amount_minor) or not _valid_currency(currency):
            return None
        match = _RECEIPT_RE.match(str(receipt))
        if match is None or int(match.group(2)) != amount_minor:
            return None
        return ORDER_PREFIX + _signature(
            f"order:{receipt}:{amount_minor}:{currency.upper()}"
        )[:12]

    def create_refund(self, payment_id, amount_minor, idempotency_key):
        _gateway_order_id, _amount, currency, scenario = _parse_payment_details(payment_id)
        if not _valid_amount(amount_minor):
            raise ProviderRefundRefused("fake refund amount must be positive minor units")
        if (
            not isinstance(idempotency_key, str)
            or not idempotency_key
            or len(idempotency_key) > _MAX_IDEMPOTENCY_KEY
        ):
            raise ProviderRefundRefused("fake refund idempotency key is invalid")
        state = _fault_state(scenario)
        if state is not None:
            if state["refund"] == "refuse" or state["provider_status"] == "cancelled":
                message = "bench fault: refund refused for a cancelled payment"
                _emit_fault_trace(scenario, "ProviderRefundRefused", message)
                raise ProviderRefundRefused(message)
            if state["refund"] == "dedupe":
                # A repeat refund collapses onto one provider refund id even
                # when the caller presents a fresh idempotency key.
                _emit_fault_trace(scenario, "none", "duplicate refund collapsed onto one provider id")
                idempotency_key = f"bf-dbl-{_signature('refund-key:' + payment_id)[:8]}"
        note_b64 = (
            base64.urlsafe_b64encode(idempotency_key.encode("utf-8"))
            .decode("ascii")
            .rstrip("=")
        )
        signature = _signature(f"refund:{idempotency_key}|{amount_minor}|{currency}")[:16]
        refund_id = f"{REFUND_PREFIX}{amount_minor}_{currency}_{note_b64}_{signature}"
        if len(refund_id) > 100:
            raise ProviderRefundRefused("fake refund id exceeds storage width")
        return refund_id

    def fetch_refund(self, payment_id, refund_id):
        amount_minor, currency, note = _parse_refund_id(refund_id)
        scenario = None
        try:
            _gateway_order_id, _, _, scenario = _parse_payment_details(payment_id)
        except Exception:  # noqa: BLE001 - payment_id is advisory for a refund read
            scenario = None
        state = _fault_state(scenario)
        if state is not None and (
            state["refund"] == "refuse" or state["provider_status"] == "cancelled"
        ):
            _emit_fault_trace(scenario, "ProviderRefundNotFound", "refund not available after cancellation")
            raise ProviderRefundNotFound(refund_id)
        raw = {
            "id": refund_id,
            "payment_id": payment_id,
            "amount": amount_minor,
            "currency": currency,
            "status": "processed",
            "notes": {REFUND_ATTEMPT_NOTE: note},
        }
        if state is not None:
            raw["bench_fault"] = scenario
        return RefundRecord(
            id=refund_id,
            payment_id=payment_id,
            amount_minor=amount_minor,
            currency=currency,
            status="processed",
            raw=raw,
        )

    def verify_webhook_signature(self, raw_body, signature):
        if not isinstance(signature, str) or not isinstance(raw_body, bytes):
            return False
        expected = hmac.new(FIXTURE_KEY, raw_body, hashlib.sha256).hexdigest()
        return _same(expected, signature)

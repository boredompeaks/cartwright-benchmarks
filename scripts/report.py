#!/usr/bin/env python3
"""report.py - Tables A-E from raw run directories.

Reads only the raw evidence written under results/<run-id>/ (never a
hand-entered number) and writes report.md plus tables/*.csv|json|md.

Python 3 standard library only.

Usage:
  python3 scripts/report.py --results results --out results/report
  python3 scripts/report.py --results results --out results/report --monthly-cost 120
  python3 scripts/report.py --self-test
"""

from __future__ import annotations

import argparse
import json
import math
import os
import statistics
import sys
import tempfile
from collections import Counter, OrderedDict
from datetime import datetime, timezone
from pathlib import Path

# ---------------------------------------------------------------------------
# constants
# ---------------------------------------------------------------------------

NA = 'N/A'

ENDPOINT_CLASSES = [
    'Browse Cached',
    'Browse Uncached',
    'Search',
    'Cart GET',
    'Cart Mutation',
    'Auth Login',
    'Checkout Internal',
    'Payment Gateway',
    'Webhook',
    'Admin Bulk',
    'Fuzzer',
    'Aggregate',
]

RAW_K6_CANDIDATES = ['k6-raw.jsonl', 'k6.json', 'k6-raw.json', 'k6-points.jsonl', 'k6-samples.jsonl']

# Canonical evidence file -> accepted names (first present wins).
EVIDENCE_FILES = OrderedDict([
    ('meta.json', ['meta.json']),
    ('k6-summary.json', ['k6-summary.json', 'k6-summary.raw.json']),
    ('k6-raw.jsonl', RAW_K6_CANDIDATES),
    ('resources.jsonl', ['resources.jsonl']),
    ('containers.jsonl', ['containers.jsonl']),
    ('db-before.json', ['db-before.json']),
    ('db-after.json', ['db-after.json']),
    ('invariants.json', ['invariants.json']),
    ('verdict.json', ['verdict.json']),
    ('gateway.json', ['gateway.json']),
    ('pg-capacity.json', ['pg-capacity.json']),
    ('manifest.json', ['manifest.json']),
    ('config.json', ['config.json']),
    ('status.json', ['status.json']),
    ('harness-summary.json', ['harness-summary.json']),
    ('resources-summary.json', ['resources-summary.json']),
])

# Percentiles need enough samples to mean anything; below the threshold the
# cell is N/A rather than a max disguised as a tail percentile.
PERCENTILE_MIN_SAMPLES = {0.50: 1, 0.95: 20, 0.99: 100, 0.999: 1000}

TIER_VCPU = {'A': 2, 'B': 4}

OUTCOME_UNEXPECTED = ('unexpected_error', 'transport_error', 'auth_error', 'timeout')

# Metric catalogue: (key, markdown label, digits).
A_METRICS = [
    ('sustained_rps', 'RPS', 2),
    ('orders_per_min', 'orders/min', 2),
    ('p50_ms', 'p50 ms', 1),
    ('p95_ms', 'p95 ms', 1),
    ('p99_ms', 'p99 ms', 1),
    ('p99_9_ms', 'p99.9 ms', 1),
    ('expected_reject_pct', 'expected rejects %', 2),
    ('shed_pct', 'shed %', 2),
    ('true_failure_pct', 'true failure %', 2),
]
A_METRIC_NAMES = [item[0] for item in A_METRICS]

# Knee metrics are run-level facts from verdict.json's `knee` object, not
# endpoint measurements. They ride on Table A's Aggregate row so RPS, latency
# and error rates stay next to the throughput they qualify, and the markdown
# renders them as a focused sub-table instead of widening every endpoint row.
# Rates are fractions in the verdict; the report converts them to percent.
A_KNEE_METRICS = [
    ('knee_rps', 'knee RPS', 2),
    ('knee_failure_rps', 'knee failure RPS', 2),
    ('knee_plateau_s', 'knee plateau s', 0),
    ('knee_p95_ms', 'knee p95 ms', 1),
    ('knee_p99_ms', 'knee p99 ms', 1),
    ('knee_5xx_timeout_pct', 'knee 5xx/timeout %', 3),
    ('knee_dropped_pct', 'knee dropped %', 2),
]
A_KNEE_TEXT_METRICS = [('knee_status', 'knee status')]
A_KNEE_NAMES = [item[0] for item in A_KNEE_METRICS] + [item[0] for item in A_KNEE_TEXT_METRICS]
A_TABLE_METRIC_NAMES = A_METRIC_NAMES + A_KNEE_NAMES

# A knee status is a label, never a number. Across trials the worst real
# status wins (invalid, then fail), and N/A ranks last because it means "not
# measured", not "failed": one determined trial is real evidence even when
# other trials could not find a knee.
KNEE_STATUS_ORDER = ['invalid', 'fail', 'pass', 'determined', NA]
_KNEE_STATUS_ALIASES = {
    'n/a': NA, 'na': NA, 'not_applicable': NA, 'not applicable': NA,
    'unavailable': NA, 'none': NA, 'no_knee': NA, 'no knee': NA,
}

B_METRICS = [
    ('idle_ram_mib', 'idle RAM MiB', 1),
    ('peak_rss_mib', 'peak RSS MiB', 1),
    ('avg_cpu_cores', 'avg CPU cores', 2),
    ('peak_cpu_cores', 'peak CPU cores', 2),
    ('avg_cpu_pct', 'avg CPU %', 1),
    ('peak_cpu_pct', 'peak CPU %', 1),
    ('pg_connections', 'PG conns', 0),
    ('wal_bytes_per_1000_orders', 'WAL B/1k orders', 0),
    ('orders_per_min_per_gb_ram', 'orders/min/GB', 2),
    ('monthly_cost_usd', 'monthly USD', 2),
    ('cost_per_100k_orders_usd', 'USD/100k orders', 2),
]
B_METRIC_NAMES = [item[0] for item in B_METRICS]

C_METRICS = [
    ('tuple_ins_total', 'ins', 0),
    ('tuple_upd_total', 'upd', 0),
    ('tuple_del_total', 'del', 0),
    ('tuple_total', 'tuples', 0),
    ('tuple_ins_per_1000_orders', 'ins/1k', 2),
    ('tuple_upd_per_1000_orders', 'upd/1k', 2),
    ('tuple_del_per_1000_orders', 'del/1k', 2),
    ('tuple_total_per_1000_orders', 'tuples/1k', 2),
    ('dead_tuples', 'dead tuples', 0),
    ('seq_scans', 'seq scans', 0),
    ('index_scans', 'index scans', 0),
    ('index_scan_pct', 'index scan %', 2),
    ('cache_hit_pct', 'cache hit %', 2),
    ('lock_waits', 'lock waits', 0),
    ('deadlocks', 'deadlocks', 0),
]
C_METRIC_NAMES = [item[0] for item in C_METRICS]

# (key, label, invariants.json aliases, kind)
INVARIANTS = [
    ('negative_stock', 'Negative stock rows',
     ['negative_stock', 'negative_stock_rows'], 'count'),
    ('oversold_units', 'Oversold units',
     ['oversold_orders', 'oversold_units', 'oversold'], 'count'),
    ('duplicate_captures', 'Duplicate captures',
     ['duplicate_captures', 'duplicate_capture'], 'count'),
    # Adapters emit the same check under several historical names
    # (coupon_over_burn from Cartwright's SQL, coupon_overburn from Saleor/
    # Vendure, coupon_over_burns from WooCommerce, coupon_reuse everywhere).
    ('coupon_overburns', 'Coupon over-burns',
     ['coupon_over_burn', 'coupon_overburn', 'coupon_overburns',
      'coupon_over_burns', 'coupon_reuse'], 'count'),
    ('orphan_reservations', 'Orphan active reservations',
     ['orphan_active_reservations', 'orphan_reservations',
      'orphan_active_reservation', 'orphan_reservation'], 'count'),
    ('ledger_stock_mismatch', 'Ledger/stock-movement mismatch',
     ['ledger_stock_mismatch', 'ledger_mismatch', 'stock_movement_mismatch',
      'stock_ledger_mismatch'], 'count'),
    ('webhook_recovery', 'Webhook/notification recovery %',
     ['webhook_recovery_rate', 'webhook_recovery', 'notification_recovery_rate',
      'payment_webhook_recovery', 'recovered_rate'], 'rate'),
]
INVARIANT_LABELS = {item[0]: item[1] for item in INVARIANTS}


# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------


def is_num(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def number(value):
    """Any finite number, including negatives (raw counters)."""
    if is_num(value):
        return float(value)
    if isinstance(value, str):
        try:
            parsed = float(value.strip())
        except (TypeError, ValueError):
            return None
        return parsed if math.isfinite(parsed) else None
    return None


def measurement(value):
    """A finite non-negative measurement; the runner's -1 sentinel is N/A."""
    parsed = number(value)
    if parsed is None or parsed < 0:
        return None
    return parsed


def pick(*values):
    for value in values:
        if value is not None and value != '':
            return value
    return None


def dig(value, path, default=None):
    """Traverse dotted ``path`` through dicts and lists."""
    current = value
    for part in str(path).split('.'):
        if current is None:
            return default
        if isinstance(current, dict):
            current = current.get(part)
        elif isinstance(current, list) and part.isdigit():
            index = int(part)
            current = current[index] if index < len(current) else None
        else:
            return default
    return default if current is None else current


def as_dict(value):
    return value if isinstance(value, dict) else {}


def as_list(value):
    return value if isinstance(value, list) else []


def pct(numerator, denominator):
    if numerator is None or denominator is None or denominator == 0:
        return None
    return numerator / denominator * 100.0


def safe_div(numerator, denominator):
    if numerator is None or denominator is None or denominator == 0:
        return None
    return numerator / denominator


def rate_pct(value):
    """A 0..1 rate as percent; a value already above 1 is left as percent."""
    rate = measurement(value)
    if rate is None:
        return None
    return rate * 100.0 if rate <= 1.0 else rate


def delta(before, after, path):
    first = number(dig(before, path))
    last = number(dig(after, path))
    if first is None or last is None:
        return None
    return last - first


def mib(value):
    return value / (1024.0 * 1024.0) if is_num(value) else None


def parse_time(text):
    if not isinstance(text, str) or not text:
        return None
    raw = text.strip()
    if raw.endswith('Z'):
        raw = raw[:-1] + '+00:00'
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def percentile(values, q):
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    index = (len(ordered) - 1) * q
    lower = math.floor(index)
    upper = math.ceil(index)
    if lower == upper:
        return float(ordered[lower])
    return ordered[lower] + (ordered[upper] - ordered[lower]) * (index - lower)


def tail_percentile(values, q):
    if len(values) < PERCENTILE_MIN_SAMPLES.get(q, 1):
        return None
    return percentile(values, q)


def summarize(values):
    numbers = [float(v) for v in values if is_num(v)]
    if not numbers:
        return {'median': None, 'min': None, 'max': None, 'n': 0}
    return {
        'median': _clean(statistics.median(numbers)),
        'min': _clean(min(numbers)),
        'max': _clean(max(numbers)),
        'n': len(numbers),
    }


def _clean(value):
    """Trim binary floating-point noise while keeping 12 significant digits."""
    if not is_num(value):
        return value
    return float(f'{value:.12g}')


def fmt(value, digits=2):
    if not is_num(value):
        return NA
    if abs(value) >= 10000:
        return f'{value:,.0f}'
    return f'{value:,.{digits}f}'


def fmt_agg(agg, digits=2):
    if not agg or agg.get('median') is None:
        return NA
    if agg.get('n', 0) > 1 and agg.get('min') != agg.get('max'):
        return f"{fmt(agg['median'], digits)} ({fmt(agg['min'], digits)}-{fmt(agg['max'], digits)})"
    return fmt(agg['median'], digits)


def normalize_tier(value):
    if value is None:
        return 'unknown'
    text = str(value).strip().lower()
    if not text:
        return 'unknown'
    text = text.replace('tier', '').strip(' -_:')
    if text in ('a', 'b'):
        return text.upper()
    return str(value).strip()


def normalize_mode(value):
    if value is None:
        return 'unknown'
    text = str(value).strip().lower()
    if not text:
        return 'unknown'
    if text in ('knee', 'open', 'open-loop', 'open_loop', 'ramp'):
        return 'knee'
    if text in ('defense', 'defence', 'closed', 'closed-loop', 'closed_loop', 'protected'):
        return 'defense'
    return str(value).strip()


def normalize_engine(value):
    if value is None:
        return 'unknown'
    text = str(value).strip().lower()
    return text or 'unknown'


def normalize_knee_status(doc):
    """Read verdict.knee.status, tolerating aliases and an absent field.

    ``available`` is only a fallback: an explicit status always wins, so a
    knee with ``available: true`` and ``status: "determined"`` is determined,
    and ``reason: null`` is never mistaken for N/A.
    """
    doc = as_dict(doc)
    raw = doc.get('status')
    text = str(raw).strip() if raw is not None else ''
    if text:
        return _KNEE_STATUS_ALIASES.get(text.lower(), text)
    available = doc.get('available')
    if available is True:
        return 'determined'
    if available is False:
        return NA
    return None


def json_safe(value):
    if is_num(value):
        return value
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(v) for v in value]
    return value


# ---------------------------------------------------------------------------
# endpoint classification
# ---------------------------------------------------------------------------

_OP_CLASSES = {
    'cataloglist': 'browse', 'productdetail': 'browse', 'productlist': 'browse',
    'categorylist': 'browse', 'collectionlist': 'browse', 'home': 'browse',
    'browse': 'browse', 'catalog': 'browse', 'products': 'browse',
    'search': 'search', 'productsearch': 'search', 'searchproducts': 'search',
    'cartget': 'cart_get', 'getcart': 'cart_get', 'cartread': 'cart_get',
    'cartadd': 'cart_mut', 'cartupdate': 'cart_mut', 'cartremove': 'cart_mut',
    'couponapply': 'cart_mut', 'cartclear': 'cart_mut', 'cartitemadd': 'cart_mut',
    'cartitemremove': 'cart_mut', 'cartitemupdate': 'cart_mut',
    'login': 'auth', 'refresh': 'auth', 'logout': 'auth', 'register': 'auth',
    'forgotpassword': 'auth', 'profile': 'auth', 'auth': 'auth',
    'authenticate': 'auth', 'token': 'auth',
    'checkout': 'checkout', 'orderread': 'checkout', 'ordercreate': 'checkout',
    'checkoutstart': 'checkout', 'ordercancel': 'checkout',
    'pay': 'payment', 'payment': 'payment', 'paymentconfirm': 'payment',
    'confirm': 'payment', 'createintent': 'payment', 'intent': 'payment',
    'refund': 'payment',
    'webhook': 'webhook', 'paymentwebhook': 'webhook', 'webhookreplay': 'webhook',
    'adminbulkprice': 'admin', 'adminbulkstock': 'admin', 'adminorderspage': 'admin',
    'adminexportcsv': 'admin', 'adminread': 'admin', 'adminmutate': 'admin',
    'admin': 'admin',
    'fuzz': 'fuzz', 'malformed': 'fuzz', 'wrongmethod': 'fuzz', 'boundary': 'fuzz',
    'injectionclasses': 'fuzz', 'raceoversell': 'fuzz', 'racecoupon': 'fuzz',
    'racedoublecapture': 'fuzz',
}

_FAMILY_CLASSES = {
    'catalog_reads': 'browse', 'catalog': 'browse', 'browse': 'browse',
    'search': 'search',
    'auth': 'auth', 'login': 'auth',
    'cart': 'cart',
    'checkout': 'checkout', 'checkout_hot': 'checkout',
    'payment': 'payment', 'gateway': 'payment',
    'webhook': 'webhook', 'webhooks': 'webhook',
    'admin': 'admin', 'admin_read': 'admin', 'admin_write': 'admin',
    'fuzz': 'fuzz', 'fuzzer': 'fuzz', 'negative': 'fuzz',
}

_CLASS_LABELS = {
    'browse': None,  # cached/uncached is decided separately
    'search': 'Search',
    'cart_get': 'Cart GET',
    'cart_mut': 'Cart Mutation',
    'auth': 'Auth Login',
    'checkout': 'Checkout Internal',
    'payment': 'Payment Gateway',
    'webhook': 'Webhook',
    'admin': 'Admin Bulk',
    'fuzz': 'Fuzzer',
}

_CACHE_KEYS = ('cache', 'cache_status', 'cache_hit', 'cached', 'cache_result', 'x_cache', 'cf_cache_status')


def _norm_token(value):
    return ''.join(ch for ch in str(value or '').lower() if ch.isalnum())


def _cache_state(tags, route):
    for key in _CACHE_KEYS:
        raw = tags.get(key)
        if raw is None:
            continue
        text = str(raw).strip().lower()
        if text in ('hit', 'true', '1', 'yes', 'cached'):
            return 'cached'
        if text in ('miss', 'false', '0', 'no', 'bypass', 'uncached', 'expired'):
            return 'uncached'
    haystack = f"{route} {tags.get('url', '')} {tags.get('name', '')}".lower()
    if 'cache' in haystack:
        if 'miss' in haystack or 'bypass' in haystack:
            return 'uncached'
        if 'hit' in haystack:
            return 'cached'
    return None


def classify_tags(tags):
    """Map one k6 sample's tags to a Table A endpoint class.

    Returns None when the sample cannot be attributed to an endpoint class;
    such samples still count toward the Aggregate row.
    """
    tags = {str(k).lower(): v for k, v in as_dict(tags).items()}
    route = str(pick(tags.get('route'), tags.get('url'), tags.get('name'), '') or '')
    operation = _norm_token(tags.get('operation'))
    family = _norm_token(tags.get('family'))
    method = str(tags.get('method') or '').upper()

    kind = _OP_CLASSES.get(operation)
    if kind is None and operation:
        for prefix, mapped in (('admin', 'admin'), ('race', 'fuzz'), ('fuzz', 'fuzz')):
            if operation.startswith(prefix):
                kind = mapped
                break
    if kind is None:
        kind = _FAMILY_CLASSES.get(family)
    route_lower = route.lower()
    if kind is None:
        if 'search' in route_lower:
            kind = 'search'
        elif 'webhook' in route_lower:
            kind = 'webhook'
        elif 'cart' in route_lower:
            kind = 'cart_get' if method in ('', 'GET', 'HEAD') else 'cart_mut'
        elif 'checkout' in route_lower:
            kind = 'checkout'
        elif 'payment' in route_lower or '/pay' in route_lower:
            kind = 'payment'
        elif 'login' in route_lower or 'auth' in route_lower or 'token' in route_lower:
            kind = 'auth'
        elif 'admin' in route_lower:
            kind = 'admin'
        elif 'malformed' in route_lower or 'fuzz' in route_lower:
            kind = 'fuzz'
        elif any(word in route_lower for word in ('product', 'catalog', 'collection', 'categor')):
            kind = 'browse'
    if kind == 'browse':
        # Cached is only claimed on positive evidence; unknown cache state is
        # counted as uncached (pessimistic, documented in the methodology).
        return 'Browse Cached' if _cache_state(tags, route) == 'cached' else 'Browse Uncached'
    if kind == 'cart':
        return 'Cart GET' if method in ('', 'GET', 'HEAD') else 'Cart Mutation'
    if kind:
        return _CLASS_LABELS.get(kind)
    return None


# ---------------------------------------------------------------------------
# file loading
# ---------------------------------------------------------------------------


def read_json_file(path):
    """Return (value, error). error is None only for a parsed document."""
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            return json.load(handle), None
    except FileNotFoundError:
        return None, 'missing'
    except (OSError, ValueError) as error:
        return None, f'unreadable: {error}'


def read_jsonl_file(path):
    """Return (rows, error). Torn/invalid lines are skipped and counted."""
    rows = []
    skipped = 0
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    rows.append(json.loads(line))
                except ValueError:
                    skipped += 1
    except FileNotFoundError:
        return [], 'missing'
    except OSError as error:
        return [], f'unreadable: {error}'
    if skipped and not rows:
        return [], f'unreadable: {skipped} invalid JSONL line(s)'
    return rows, None


def read_raw_points(path):
    """Parse a k6 ``--out json`` export into Point records.

    Accepts JSONL of Point objects (the normal export) and tolerates the
    summary-export shape (returns no points plus a reason).
    """
    points = []
    text_lines = 0
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                text_lines += 1
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(obj, dict):
                    continue
                if obj.get('type') not in (None, 'Point'):
                    continue
                data = obj.get('data')
                if not isinstance(data, dict):
                    continue
                value = number(data.get('value'))
                if value is None:
                    continue
                tags = data.get('tags') if isinstance(data.get('tags'), dict) else {}
                points.append({
                    'metric': str(obj.get('metric') or ''),
                    'time': data.get('time'),
                    'value': value,
                    'tags': {str(k).lower(): v for k, v in tags.items()},
                })
    except FileNotFoundError:
        return [], 'missing'
    except OSError as error:
        return [], f'unreadable: {error}'
    if not points:
        return [], f'no Point samples ({text_lines} line(s) read)'
    return points, None


def _first_existing(run_dir, names):
    for name in names:
        candidate = run_dir / name
        if candidate.is_file():
            return candidate
    return None


class Run:
    """One results/<run-id>/ directory and the raw evidence it contains."""

    def __init__(self, directory):
        self.dir = Path(directory)
        self.name = self.dir.name
        self.lost = set()
        self._cache = {}

        self.meta, self.meta_error = read_json_file(self.dir / 'meta.json')
        self.manifest, self.manifest_error = read_json_file(self.dir / 'manifest.json')
        self.config, self.config_error = read_json_file(self.dir / 'config.json')
        self.verdict, self.verdict_error = read_json_file(self.dir / 'verdict.json')
        self.status_doc, self.status_error = read_json_file(self.dir / 'status.json')
        self.k6, self.k6_error = read_json_file(self.dir / 'k6-summary.json')
        if self.k6 is None:
            self.k6, self.k6_error = read_json_file(self.dir / 'k6-summary.raw.json')
        self.resources, self.resources_error = read_jsonl_file(self.dir / 'resources.jsonl')
        self.containers, self.containers_error = read_jsonl_file(self.dir / 'containers.jsonl')
        self.db_before, self.db_before_error = read_json_file(self.dir / 'db-before.json')
        self.db_after, self.db_after_error = read_json_file(self.dir / 'db-after.json')
        self.invariants, self.invariants_error = read_json_file(self.dir / 'invariants.json')
        self.gateway, self.gateway_error = read_json_file(self.dir / 'gateway.json')
        self.pg_capacity, self.pg_capacity_error = read_json_file(self.dir / 'pg-capacity.json')
        self.resources_summary, _ = read_json_file(self.dir / 'resources-summary.json')
        self.harness, _ = read_json_file(self.dir / 'harness-summary.json')

        raw_path = _first_existing(self.dir, RAW_K6_CANDIDATES)
        self.raw_file = raw_path.name if raw_path else None
        if raw_path:
            self.raw_points, self.raw_error = read_raw_points(raw_path)
        else:
            self.raw_points, self.raw_error = [], 'missing'

        self.engine, self.tier, self.mode = self._identity()
        self.trial = self._trial()
        self.evidence, self.excluded_reason = self._evidence_state()
        self._collect_file_losses()

    # -- identity ----------------------------------------------------------

    def _identity(self):
        meta = as_dict(self.meta)
        manifest = as_dict(self.manifest)
        config = as_dict(self.config)
        verdict = as_dict(self.verdict)
        engine = pick(
            dig(meta, 'engine'), dig(meta, 'platform'), dig(meta, 'run.engine'),
            dig(meta, 'run.platform'), dig(manifest, 'platform'), dig(config, 'platform'),
            dig(verdict, 'platform'), dig(verdict, 'engine'),
        )
        tier = pick(
            dig(meta, 'tier.name'), dig(meta, 'tier.id'), dig(meta, 'tier'),
            dig(meta, 'run.tier'), dig(manifest, 'tier'), dig(config, 'tier'),
            dig(verdict, 'tier'), dig(verdict, 'run.tier'), dig(config, 'run.tier'),
            dig(self.status_doc, 'run.tier'),
        )
        if isinstance(tier, dict):
            tier = pick(tier.get('name'), tier.get('id'), tier.get('tier'))
        mode = pick(
            dig(meta, 'mode'), dig(meta, 'run.mode'), dig(manifest, 'mode'),
            dig(config, 'mode'), dig(verdict, 'mode'), dig(verdict, 'run.mode'),
            dig(config, 'run.mode'), dig(self.status_doc, 'run.mode'),
        )
        if isinstance(mode, dict):
            mode = pick(mode.get('name'), mode.get('id'))
        return normalize_engine(engine), normalize_tier(tier), normalize_mode(mode)

    def _trial(self):
        meta = as_dict(self.meta)
        verdict = as_dict(self.verdict)
        manifest = as_dict(self.manifest)
        return str(pick(
            dig(meta, 'trial'), dig(meta, 'trial_id'), dig(meta, 'run.trial'),
            dig(manifest, 'run_id'), dig(verdict, 'run_id'), self.name,
        ))

    def group(self):
        return (self.engine, self.tier, self.mode)

    def _evidence_state(self):
        verdict = as_dict(self.verdict)
        status = as_dict(self.status_doc) or as_dict(verdict.get('status'))
        state = pick(status.get('state'), status.get('status'), verdict.get('state'))
        reason = pick(status.get('reason'), verdict.get('reason'))
        if state in ('invalid', 'aborted', 'smoke', 'diagnostic'):
            return False, f'status {state}' + (f': {reason}' if reason else '')
        return True, None

    # -- aliases -----------------------------------------------------------

    def meta_value(self, *paths):
        for source in (self.meta, self.manifest, self.config, self.verdict, self.status_doc):
            for path in paths:
                value = dig(source, path)
                if value is not None:
                    return value
        return None

    def _collect_file_losses(self):
        loaded = {
            'meta.json': (self.meta, self.meta_error),
            'k6-summary.json': (self.k6, self.k6_error),
            'k6-raw.jsonl': (self.raw_points or None, self.raw_error),
            'resources.jsonl': (self.resources or None, self.resources_error),
            'db-before.json': (self.db_before, self.db_before_error),
            'db-after.json': (self.db_after, self.db_after_error),
            'invariants.json': (self.invariants, self.invariants_error),
            'verdict.json': (self.verdict, self.verdict_error),
            'gateway.json': (self.gateway, self.gateway_error),
        }
        fallback = {
            'meta.json': 'manifest/config/verdict provide identity instead',
            'verdict.json': 'tables still use the raw evidence files',
            'gateway.json': 'gateway evidence not needed by Tables A-D',
        }
        for name, (value, error) in loaded.items():
            if value is not None:
                continue
            if error == 'missing':
                note = f'{name}: missing'
                if name in fallback:
                    note += f' ({fallback[name]})'
                self.lost.add(note)
            else:
                self.lost.add(f'{name}: {error}')
        if self.pg_capacity is None and self.pg_capacity_error not in (None, 'missing'):
            self.lost.add(f'pg-capacity.json: {self.pg_capacity_error}')

    def note(self, text):
        self.lost.add(str(text))

    # -- core measurements -------------------------------------------------

    def duration_s(self):
        """Measured run duration. Actual k6 time first; plan config last."""
        if 'duration' in self._cache:
            return self._cache['duration']
        k6 = as_dict(self.k6)
        steps = as_list(as_dict(self.verdict).get('steps'))
        step = as_dict(steps[0]) if steps else {}
        values = [
            measurement(k6.get('duration_seconds')),
            measurement(dig(k6, 'state.testRunDurationMs') / 1000.0 if is_num(dig(k6, 'state.testRunDurationMs')) else None),
            measurement(step.get('duration_seconds')),
            measurement(dig(self.meta, 'duration_seconds')),
            measurement(dig(self.config, 'duration_seconds')),
        ]
        duration = next((v for v in values if v and v > 0), None)
        if duration is None:
            times = [parse_time(p.get('time')) for p in self.raw_points]
            times = [t for t in times if t is not None]
            if len(times) > 1 and max(times) > min(times):
                duration = max(times) - min(times)
        if duration is None:
            self.note('duration: no k6/plan duration and no raw sample span')
        self._cache['duration'] = duration
        return duration

    def orders(self):
        """(orders, source) from k6 evidence, then the exact DB order delta."""
        if 'orders' in self._cache:
            return self._cache['orders']
        k6 = as_dict(self.k6)
        steps = as_list(as_dict(self.verdict).get('steps'))
        step = as_dict(steps[0]) if steps else {}
        candidates = [
            (measurement(k6.get('orders_completed')), 'k6-summary.orders_completed'),
            (measurement(step.get('orders_completed')), 'verdict.steps[0].orders_completed'),
            (measurement(k6.get('orders_k6')), 'k6-summary.orders_k6'),
        ]
        before, after = as_dict(self.db_before), as_dict(self.db_after)
        exact = delta(before, after, 'data.order_count')
        if exact is not None and exact < 0:
            exact = None
        if exact is not None:
            candidates.append((float(exact), 'db order_count delta'))
        for value, source in candidates:
            if value is not None:
                self._cache['orders'] = (value, source)
                return value, source
        self.note('orders: k6 orders_completed and db order_count delta both unavailable')
        self._cache['orders'] = (None, None)
        return None, None

    def orders_per_min(self):
        orders, _ = self.orders()
        duration = self.duration_s()
        if orders is None or not duration:
            return None
        return orders / duration * 60.0

    def monthly_cost(self, cli_cost=None):
        if cli_cost is not None:
            return float(cli_cost), '--monthly-cost'
        meta = as_dict(self.meta)
        value = pick(
            measurement(meta.get('monthly_cost_usd')), measurement(meta.get('monthly_cost')),
            measurement(dig(meta, 'cost.monthly_usd')), measurement(dig(meta, 'infra.monthly_cost_usd')),
            measurement(dig(self.manifest, 'monthly_cost_usd')),
            measurement(dig(self.config, 'monthly_cost_usd')),
        )
        if value is None:
            return None, None
        return float(value), 'meta.json'

    # -- knee --------------------------------------------------------------

    def knee_metrics(self):
        """Normalize verdict.knee, ignoring unknown/new optional fields.

        Only the documented keys are read, so a knee object that grows more
        fields (or carries a nested object where a number was expected) can
        never crash the report; anything unreadable is N/A.
        """
        if 'knee' in self._cache:
            return self._cache['knee']
        doc = as_dict(as_dict(self.verdict).get('knee'))
        if not doc:
            self._cache['knee'] = None
            return None
        status = normalize_knee_status(doc)
        values = {
            'status': status,
            'rps': measurement(doc.get('rps')),
            'failure_rps': measurement(doc.get('failure_rps')),
            'plateau_s': measurement(doc.get('plateau_seconds')),
            'p95_ms': measurement(doc.get('p95_ms')),
            'p99_ms': measurement(doc.get('p99_ms')),
            'five_xx_timeout_pct': rate_pct(doc.get('five_xx_timeout_rate')),
            'dropped_pct': rate_pct(doc.get('dropped_fraction')),
        }
        if all(value is None for value in values.values()):
            values = None
        self._cache['knee'] = values
        return values

    # -- k6 summary helpers ------------------------------------------------

    def _k6_metric(self, names, keys):
        metrics = as_dict(as_dict(self.k6).get('metrics'))
        for name in names:
            entry = as_dict(metrics.get(name))
            values = as_dict(entry.get('values'))
            for key in keys:
                value = measurement(values.get(key))
                if value is not None:
                    return value
        return None

    def _k6_percentile(self, q, key):
        k6 = as_dict(self.k6)
        steps = as_list(as_dict(self.verdict).get('steps'))
        step = as_dict(steps[0]) if steps else {}
        field = {0.5: 'p50_ms', 0.95: 'p95_ms', 0.99: 'p99_ms'}.get(q)
        direct = measurement(k6.get(field)) if field else None
        if direct is None and field:
            direct = measurement(step.get(field))
        if direct is not None:
            return direct
        keys = [key, f'p({q * 100:g})', f'p{int(q * 100)}']
        return self._k6_metric(
            ['bench_op_duration_ms', 'bench_family_duration_ms', 'http_req_duration'],
            keys,
        )

    # -- Table A -----------------------------------------------------------

    def raw_stats(self):
        if 'raw' in self._cache:
            return self._cache['raw']
        points = self.raw_points
        if not points:
            self._cache['raw'] = None
            return None
        latency_priority = [
            'bench_op_duration_ms', 'bench_family_duration_ms',
            'bench_corrected_duration_ms', 'http_req_duration',
        ]
        available = Counter(p['metric'].split('{')[0] for p in points)
        latency_metric = next((name for name in latency_priority if available.get(name)), None)

        classes = {
            name: {'latencies': [], 'outcomes': Counter(), 'statuses': Counter(), 'orders': 0.0}
            for name in ENDPOINT_CLASSES[:-1]
        }
        all_latencies = []
        if latency_metric:
            for point in points:
                if point['metric'].split('{')[0] != latency_metric:
                    continue
                all_latencies.append(point['value'])
                endpoint = classify_tags(point['tags'])
                if endpoint in classes:
                    classes[endpoint]['latencies'].append(point['value'])

        outcome_available = Counter(
            p['metric'].split('{')[0] for p in points if 'outcome' in p['metric'].lower())
        outcome_metric = next(
            (name for name in ('bench_op_outcome', 'bench_family_outcome', 'bench_step_outcome')
             if outcome_available.get(name)),
            next(iter(sorted(outcome_available)), None) if outcome_available else None,
        )
        if outcome_metric:
            for point in points:
                if point['metric'].split('{')[0] != outcome_metric:
                    continue
                endpoint = classify_tags(point['tags'])
                if endpoint not in classes:
                    continue
                outcome = str(point['tags'].get('outcome') or 'unknown').lower()
                classes[endpoint]['outcomes'][outcome] += point['value'] if point['value'] > 0 else 1.0

        status_metric = None
        for candidate in ('http_reqs', 'http_req_duration'):
            if any(p['metric'].split('{')[0] == candidate and p['tags'].get('status') is not None for p in points):
                status_metric = candidate
                break
        if status_metric:
            for point in points:
                if point['metric'].split('{')[0] != status_metric:
                    continue
                status = str(point['tags'].get('status') or '').strip()
                endpoint = classify_tags(point['tags'])
                if status and endpoint in classes:
                    classes[endpoint]['statuses'][status] += 1.0

        order_metric = None
        for candidate in ('bench_orders_completed', 'orders_completed', 'checkout_completed'):
            if available.get(candidate):
                order_metric = candidate
                break
        if order_metric:
            for point in points:
                if point['metric'].split('{')[0] != order_metric:
                    continue
                endpoint = classify_tags(point['tags'])
                if endpoint in classes:
                    classes[endpoint]['orders'] += point['value']

        stats = {
            'latency_metric': latency_metric,
            'outcome_metric': outcome_metric,
            'status_metric': status_metric,
            'order_metric': order_metric,
            'all_latencies': all_latencies,
            'classes': classes,
        }
        if latency_metric is None:
            self.note('k6-raw: no latency metric (bench_op_duration_ms/bench_family_duration_ms/http_req_duration)')
        self._cache['raw'] = stats
        return stats

    @staticmethod
    def _outcome_rates(outcomes, statuses):
        total_outcomes = sum(v for k, v in outcomes.items() if k != 'capability_gap')
        if total_outcomes > 0:
            return {
                'expected_reject_pct': pct(outcomes.get('expected_negative', 0), total_outcomes),
                'shed_pct': pct(outcomes.get('rate_limited', 0), total_outcomes),
                'true_failure_pct': pct(sum(outcomes.get(k, 0) for k in OUTCOME_UNEXPECTED), total_outcomes),
            }
        total_statuses = sum(statuses.values())
        if total_statuses > 0:
            expected = 0
            shed = 0
            failure = 0
            for code, count in statuses.items():
                if code.isdigit():
                    parsed = int(code)
                    if parsed == 429:
                        shed += count
                    elif 400 <= parsed < 500 and parsed not in (401, 403, 408):
                        expected += count
                    elif parsed >= 500 or parsed in (408, 504):
                        failure += count
                elif code in ('timeout', 'transport_error'):
                    failure += count
            return {
                'expected_reject_pct': pct(expected, total_statuses),
                'shed_pct': pct(shed, total_statuses),
                'true_failure_pct': pct(failure, total_statuses),
            }
        return {'expected_reject_pct': None, 'shed_pct': None, 'true_failure_pct': None}

    def table_a_metrics(self):
        if 'a' in self._cache:
            return self._cache['a']
        k6 = as_dict(self.k6)
        raw = self.raw_stats()
        duration = self.duration_s()
        orders_pm = self.orders_per_min()
        rows = {}

        aggregate = {}
        aggregate['sustained_rps'] = pick(
            measurement(k6.get('achieved_rps')),
            measurement(k6.get('family_ops_per_s')),
            measurement(k6.get('iterations_per_s')),
            measurement(k6.get('http_req_rate')),
        )
        if aggregate['sustained_rps'] is None and raw and duration:
            aggregate['sustained_rps'] = len(raw['all_latencies']) / duration
        aggregate['orders_per_min'] = orders_pm
        aggregate['p50_ms'] = self._k6_percentile(0.5, 'med')
        aggregate['p95_ms'] = self._k6_percentile(0.95, 'p(95)')
        aggregate['p99_ms'] = self._k6_percentile(0.99, 'p(99)')
        aggregate['p99_9_ms'] = tail_percentile(raw['all_latencies'], 0.999) if raw else None
        if raw:
            for field, q in (('p50_ms', 0.5), ('p95_ms', 0.95), ('p99_ms', 0.99)):
                if aggregate.get(field) is None:
                    aggregate[field] = tail_percentile(raw['all_latencies'], q)

        errors = as_dict(k6.get('errors'))
        expected = measurement(errors.get('expected_negative_rate'))
        shed = measurement(errors.get('rate_limited_429_rate'))
        unexpected = measurement(errors.get('unexpected_error_rate'))
        five_xx = measurement(errors.get('http_5xx_rate'))
        aggregate['expected_reject_pct'] = expected * 100 if expected is not None else None
        aggregate['shed_pct'] = shed * 100 if shed is not None else None
        if unexpected is not None:
            aggregate['true_failure_pct'] = max(0.0, unexpected - (shed or 0.0)) * 100
        elif five_xx is not None:
            aggregate['true_failure_pct'] = five_xx * 100
        else:
            aggregate['true_failure_pct'] = None
        if raw and any(raw['classes'][name]['outcomes'] for name in raw['classes']):
            merged = Counter()
            statuses = Counter()
            for name in raw['classes']:
                merged.update(raw['classes'][name]['outcomes'])
                statuses.update(raw['classes'][name]['statuses'])
            rates = self._outcome_rates(merged, statuses)
            for key, value in rates.items():
                if aggregate.get(key) is None:
                    aggregate[key] = value
        knee = self.knee_metrics()
        if knee:
            for key, field in (
                    ('knee_rps', 'rps'), ('knee_failure_rps', 'failure_rps'),
                    ('knee_plateau_s', 'plateau_s'), ('knee_p95_ms', 'p95_ms'),
                    ('knee_p99_ms', 'p99_ms'),
                    ('knee_5xx_timeout_pct', 'five_xx_timeout_pct'),
                    ('knee_dropped_pct', 'dropped_pct')):
                aggregate[key] = knee.get(field)
            aggregate['knee_status'] = knee.get('status')
        rows['Aggregate'] = aggregate

        for name in ENDPOINT_CLASSES[:-1]:
            values = {metric: None for metric in A_METRIC_NAMES}
            if raw:
                entry = raw['classes'][name]
                latencies = entry['latencies']
                if latencies:
                    if duration:
                        values['sustained_rps'] = len(latencies) / duration
                    if entry['orders'] > 0 and duration:
                        values['orders_per_min'] = entry['orders'] / duration * 60.0
                    values['p50_ms'] = tail_percentile(latencies, 0.5)
                    values['p95_ms'] = tail_percentile(latencies, 0.95)
                    values['p99_ms'] = tail_percentile(latencies, 0.99)
                    values['p99_9_ms'] = tail_percentile(latencies, 0.999)
                rates = self._outcome_rates(entry['outcomes'], entry['statuses'])
                values.update(rates)
            rows[name] = values
        self._cache['a'] = rows
        return rows

    # -- Table B -----------------------------------------------------------

    def _resource_samples(self):
        return [sample for sample in self.resources if isinstance(sample, dict)]

    def table_b_metrics(self, monthly_cost_cli=None):
        cache_key = ('b', monthly_cost_cli)
        if cache_key in self._cache:
            return self._cache[cache_key]
        samples = self._resource_samples()

        def memory_current(sample):
            return number(pick(
                dig(sample, 'sut.memory.current'), dig(sample, 'memory.current'),
                sample.get('rss_bytes'), sample.get('memory_used_bytes'),
            ))

        currents = [memory_current(sample) for sample in samples]
        currents = [value for value in currents if value is not None]
        peaks = [number(dig(sample, 'sut.memory.peak')) for sample in samples]
        peaks = [value for value in peaks if value is not None]
        idle_ram = currents[0] if currents else None
        peak_rss = None
        if peaks or currents:
            peak_rss = max(peaks + currents) if (peaks or currents) else None

        service_peaks = {}
        container_totals = {}
        for row in self.containers:
            if not isinstance(row, dict):
                continue
            name = pick(row.get('service'), row.get('name'), row.get('container'), 'unknown')
            mem = number(pick(row.get('mem_used_bytes'), row.get('memory_used_bytes')))
            if mem is not None:
                service_peaks[name] = max(service_peaks.get(name, 0.0), mem)
                ts = row.get('ts') or row.get('time') or ''
                container_totals[ts] = container_totals.get(ts, 0.0) + mem
        container_peak = max(container_totals.values()) if container_totals else None
        if peak_rss is None and container_peak is not None:
            peak_rss = container_peak
        if idle_ram is None:
            first_stamp = min(container_totals) if container_totals else None
            idle_ram = container_totals.get(first_stamp) if first_stamp is not None else None

        cores = []
        previous = None
        for sample in samples:
            stamp = parse_time(sample.get('ts'))
            if stamp is None and is_num(sample.get('elapsed_s')):
                stamp = float(sample['elapsed_s'])
            usec = number(pick(dig(sample, 'sut.cpu_usage_usec'), sample.get('cpu_usage_usec')))
            if previous and stamp is not None and usec is not None:
                prev_stamp, prev_usec = previous
                if stamp > prev_stamp and usec >= prev_usec:
                    cores.append((usec - prev_usec) / 1e6 / (stamp - prev_stamp))
            previous = (stamp, usec)
        if not cores and self.containers:
            per_stamp = {}
            for row in self.containers:
                if not isinstance(row, dict):
                    continue
                stamp = row.get('ts') or row.get('time') or ''
                cpu = number(row.get('cpu_pct'))
                if cpu is not None:
                    per_stamp[stamp] = per_stamp.get(stamp, 0.0) + cpu / 100.0
            cores = list(per_stamp.values())

        vcpu = measurement(self.meta_value(
            'tier.vcpu', 'vcpu', 'cpus', 'limits.vcpu', 'run.vcpu', 'host.vcpu'))
        if vcpu is None and self.tier in TIER_VCPU:
            vcpu = float(TIER_VCPU[self.tier])
        avg_cpu = (sum(cores) / len(cores)) if cores else None
        peak_cpu = max(cores) if cores else None
        avg_cpu_pct = pct(avg_cpu, vcpu) if vcpu else None
        peak_cpu_pct = pct(peak_cpu, vcpu) if vcpu else None

        connections = measurement(dig(self.pg_capacity, 'sections.connections.used'))
        if connections is None:
            connections = measurement(dig(self.pg_capacity, 'connections.used'))
        if connections is None:
            candidates = [
                measurement(dig(self.db_before, 'data.db.numbackends')),
                measurement(dig(self.db_after, 'data.db.numbackends')),
            ]
            candidates = [value for value in candidates if value is not None]
            connections = max(candidates) if candidates else None

        wal = delta(self.db_before, self.db_after, 'data.wal.wal_bytes')
        if wal is not None and wal < 0:
            self.note('WAL delta is negative (stats reset); WAL per order is N/A')
            wal = None
        orders, _ = self.orders()
        wal_per_1000 = safe_div(wal, orders)
        if wal_per_1000 is not None:
            wal_per_1000 *= 1000.0

        orders_pm = self.orders_per_min()
        peak_gib = peak_rss / (1024.0 ** 3) if peak_rss else None
        orders_per_min_per_gb = safe_div(orders_pm, peak_gib)

        monthly_cost, _cost_source = self.monthly_cost(monthly_cost_cli)
        if monthly_cost is None:
            self.note('monthly cost: not configured (--monthly-cost or meta.monthly_cost_usd)')
        cost_per_100k = None
        if monthly_cost is not None and orders_pm:
            monthly_orders = orders_pm * 60 * 24 * 30
            cost_per_100k = safe_div(monthly_cost * 100000.0, monthly_orders)

        values = {
            'idle_ram_mib': mib(idle_ram),
            'peak_rss_mib': mib(peak_rss),
            'avg_cpu_cores': avg_cpu,
            'peak_cpu_cores': peak_cpu,
            'avg_cpu_pct': avg_cpu_pct,
            'peak_cpu_pct': peak_cpu_pct,
            'pg_connections': connections,
            'wal_bytes_per_1000_orders': wal_per_1000,
            'orders_per_min_per_gb_ram': orders_per_min_per_gb,
            'monthly_cost_usd': monthly_cost,
            'cost_per_100k_orders_usd': cost_per_100k,
        }
        service_text = None
        if service_peaks:
            service_text = '; '.join(
                f'{name}={mib(value):.1f} MiB' for name, value in sorted(service_peaks.items()))
        self._cache[cache_key] = (values, service_text)
        return values, service_text

    # -- Table C -----------------------------------------------------------

    def table_c_metrics(self):
        if 'c' in self._cache:
            return self._cache['c']
        before = as_dict(self.db_before)
        after = as_dict(self.db_after)
        data_before = as_dict(before.get('data'))
        data_after = as_dict(after.get('data'))
        values = {metric: None for metric in C_METRIC_NAMES}
        notes = []
        if not data_before or not data_after:
            reason = 'db-before.json and db-after.json data are both required'
            self.note(f'db: {reason}')
            self._cache['c'] = (values, notes)
            return values, notes

        engine = before.get('engine') or after.get('engine')
        orders, _ = self.orders()
        tuples = {'ins': None, 'upd': None, 'del': None}

        if engine == 'postgres':
            tables_before = {row.get('relname'): row for row in as_list(data_before.get('tables'))
                             if isinstance(row, dict) and row.get('relname')}
            tables_after = {row.get('relname'): row for row in as_list(data_after.get('tables'))
                            if isinstance(row, dict) and row.get('relname')}
            shared = sorted(set(tables_before) & set(tables_after))

            def sum_delta(field):
                total = 0.0
                found = False
                for name in shared:
                    first = number(tables_before[name].get(field))
                    last = number(tables_after[name].get(field))
                    if first is None or last is None:
                        continue
                    diff = last - first
                    if diff < 0:
                        return None, f'{field} counter reset in {name}'
                    total += diff
                    found = True
                return (total if found else None), None

            for key, field in (('ins', 'n_tup_ins'), ('upd', 'n_tup_upd'), ('del', 'n_tup_del')):
                tuples[key], reset_reason = sum_delta(field)
                if reset_reason:
                    notes.append(reset_reason)
            if all(value is None for value in tuples.values()):
                for key, field in (('ins', 'tup_inserted'), ('upd', 'tup_updated'), ('del', 'tup_deleted')):
                    tuples[key] = delta(before, after, f'data.db.{field}')
                    if tuples[key] is not None and tuples[key] < 0:
                        tuples[key] = None
            dead_values = [number(row.get('n_dead_tup')) for row in tables_after.values()]
            dead_values = [value for value in dead_values if value is not None]
            values['dead_tuples'] = sum(dead_values) if dead_values else None
            seq = 0.0
            idx = 0.0
            found_seq = found_idx = False
            for name in shared:
                first, last = tables_before[name], tables_after[name]
                s1, s2 = number(first.get('seq_scan')), number(last.get('seq_scan'))
                i1, i2 = number(first.get('idx_scan')), number(last.get('idx_scan'))
                if s1 is not None and s2 is not None and s2 >= s1:
                    seq += s2 - s1
                    found_seq = True
                if i1 is not None and i2 is not None and i2 >= i1:
                    idx += i2 - i1
                    found_idx = True
            values['seq_scans'] = seq if found_seq else None
            values['index_scans'] = idx if found_idx else None
            hit1, hit2 = number(dig(data_before, 'db.blks_hit')), number(dig(data_after, 'db.blks_hit'))
            read1, read2 = number(dig(data_before, 'db.blks_read')), number(dig(data_after, 'db.blks_read'))
            if None not in (hit1, hit2, read1, read2):
                hit_delta = hit2 - hit1
                read_delta = read2 - read1
                values['cache_hit_pct'] = pct(hit_delta, hit_delta + read_delta)
            deadlocks = delta(before, after, 'data.db.deadlocks')
            values['deadlocks'] = deadlocks if deadlocks is not None and deadlocks >= 0 else None
            statements = as_list(dig(self.pg_capacity, 'sections.statements'))
            slow = []
            for row in statements:
                if not isinstance(row, dict):
                    continue
                mean_ms = number(row.get('mean_exec_time'))
                if mean_ms is None or mean_ms <= 50:
                    continue
                slow.append({
                    'query': str(row.get('query') or '')[:160],
                    'calls': number(row.get('calls')),
                    'mean_ms': mean_ms,
                    'max_ms': number(row.get('max_exec_time')),
                    'total_ms': number(row.get('total_exec_time')),
                })
            slow.sort(key=lambda row: row['mean_ms'], reverse=True)
            if slow:
                notes.append('slow queries >50ms (top 3): ' + json.dumps(slow[:3], sort_keys=True))
            elif statements:
                notes.append('slow queries >50ms: none in pg_stat_statements top 50')
            locks = as_list(dig(self.pg_capacity, 'sections.locks'))
            if locks:
                values['lock_waits'] = float(sum(
                    number(row.get('n')) or 0 for row in locks
                    if isinstance(row, dict) and row.get('granted') in (False, 'f', 'false', 0)))
        elif engine == 'mysql':
            status_before = as_dict(data_before.get('status'))
            status_after = as_dict(data_after.get('status'))
            for key, field in (('ins', 'Innodb_rows_inserted'), ('upd', 'Innodb_rows_updated'), ('del', 'Innodb_rows_deleted')):
                first, last = number(status_before.get(field)), number(status_after.get(field))
                tuples[key] = (last - first) if (first is not None and last is not None and last >= first) else None
            requests = number(status_after.get('Innodb_buffer_pool_read_requests'))
            reads = number(status_after.get('Innodb_buffer_pool_reads'))
            first_req = number(status_before.get('Innodb_buffer_pool_read_requests'))
            first_reads = number(status_before.get('Innodb_buffer_pool_reads'))
            if None not in (requests, reads, first_req, first_reads):
                values['cache_hit_pct'] = pct(
                    (requests - first_req) - (reads - first_reads), requests - first_req)
            waits = number(status_after.get('Table_locks_waited'))
            first_waits = number(status_before.get('Table_locks_waited'))
            values['lock_waits'] = (waits - first_waits) if (waits is not None and first_waits is not None) else None
            deadlocks = delta(before, after, 'data.status.Innodb_deadlocks')
            values['deadlocks'] = deadlocks if deadlocks is not None and deadlocks >= 0 else None
            slow = delta(before, after, 'data.status.Slow_queries')
            if slow is not None:
                notes.append(f'Slow_queries delta: {slow:g} (MySQL does not retain per-query text here)')
        else:
            notes.append(f'db engine {engine or "unknown"} is not supported for Table C')

        total = None
        if all(value is not None for value in tuples.values()):
            total = sum(tuples.values())
        for key in ('ins', 'upd', 'del'):
            values[f'tuple_{key}_total'] = tuples[key]
            per_1000 = safe_div(tuples[key], orders)
            values[f'tuple_{key}_per_1000_orders'] = per_1000 * 1000 if per_1000 is not None else None
        values['tuple_total'] = total
        per_1000_total = safe_div(total, orders)
        values['tuple_total_per_1000_orders'] = per_1000_total * 1000 if per_1000_total is not None else None
        if values.get('seq_scans') is not None or values.get('index_scans') is not None:
            seq, idx = values.get('seq_scans') or 0, values.get('index_scans') or 0
            values['index_scan_pct'] = pct(idx, seq + idx)
        self._cache['c'] = (values, notes)
        return values, notes

    # -- Table D -----------------------------------------------------------

    def table_d_values(self):
        if 'd' in self._cache:
            return self._cache['d']
        invariants = as_dict(self.invariants)
        counters = as_dict(invariants.get('counters')) or invariants
        gateway = as_dict(self.gateway)
        values = {}
        for key, _label, aliases, kind in INVARIANTS:
            raw = None
            if isinstance(counters, dict):
                for alias in aliases:
                    if counters.get(alias) is not None:
                        raw = counters.get(alias)
                        break
            if raw is None and isinstance(invariants, dict):
                for alias in aliases:
                    if invariants.get(alias) is not None:
                        raw = invariants.get(alias)
                        break
            if kind == 'rate':
                injected = measurement(pick(
                    gateway.get('faults_injected'), gateway.get('webhooks_injected'),
                    gateway.get('duplicates_injected'), dig(gateway, 'faults.injected'),
                    dig(gateway, 'webhooks.injected')))
                reconciled = measurement(pick(
                    gateway.get('faults_reconciled'), gateway.get('webhooks_reconciled'),
                    gateway.get('duplicates_reconciled'), dig(gateway, 'faults.reconciled'),
                    dig(gateway, 'webhooks.reconciled')))
                if measurement(raw) is None and injected and reconciled is not None:
                    raw = reconciled / injected
                value = measurement(raw)
                if value is not None and value <= 1:
                    value *= 100.0
                status = 'N/A' if value is None else ('pass' if value >= 100.0 else 'fail')
            else:
                value = measurement(raw)
                status = 'N/A' if value is None else ('pass' if value == 0 else 'fail')
            values[key] = value
            values[f'{key}.status'] = status
        self._cache['d'] = values
        return values


# ---------------------------------------------------------------------------
# aggregation
# ---------------------------------------------------------------------------


def group_runs(runs):
    groups = {}
    for run in runs:
        groups.setdefault(run.group(), []).append(run)
    return sorted(groups.items(), key=lambda item: (item[0][0], item[0][1], item[0][2]))


class Table:
    """Per-trial values aggregated to median (min-max) per group and row."""

    def __init__(self, key, title, row_label, metric_names, row_order=None, label_order=None,
                 drop_empty=False, worst_of=None):
        self.key = key
        self.title = title
        self.row_label = row_label
        self.metric_names = list(metric_names)
        self.row_order = list(row_order or [])
        self.label_order = dict(label_order or {})
        self.drop_empty = drop_empty
        self.worst_of = dict(worst_of or {})
        self._rows = {}

    def add(self, group, label, values, notes=None):
        key = (tuple(group), str(label))
        entry = self._rows.setdefault(key, {'metrics': {}, 'notes': []})
        for name, value in (values or {}).items():
            if value is None:
                continue
            if is_num(value):
                entry['metrics'].setdefault(name, []).append(float(value))
            elif isinstance(value, str):
                entry['metrics'].setdefault(name, []).append(value)
        for note in notes or []:
            if note:
                entry['notes'].append(str(note))

    def _row_rank(self, label):
        try:
            return self.row_order.index(label)
        except ValueError:
            return len(self.row_order)

    def rows(self):
        out = []
        for (group, label) in sorted(
                self._rows,
                key=lambda key: (key[0][0], key[0][1], key[0][2], self._row_rank(key[1]), key[1])):
            entry = self._rows[(group, label)]
            metrics = {}
            for name in self.metric_names:
                values = entry['metrics'].get(name, [])
                numeric = [value for value in values if is_num(value)]
                labels = [value for value in values if isinstance(value, str)]
                if self.drop_empty and not numeric and not labels:
                    continue
                summary = summarize(numeric)
                if numeric and name in self.worst_of:
                    summary['worst'] = _clean(max(numeric) if self.worst_of[name] == 'max' else min(numeric))
                if labels:
                    order = self.label_order.get(name, [])
                    chosen = next((candidate for candidate in order if candidate in labels), labels[-1])
                    summary['label'] = chosen
                    summary['labels'] = dict(Counter(labels))
                metrics[name] = summary
            out.append({
                'engine': group[0],
                'tier': group[1],
                'mode': group[2],
                'row': label,
                'metrics': metrics,
                'notes': sorted(set(entry['notes'])),
            })
        return out


def table_payload(table, rows, source, run_count):
    return {
        'table': table.key,
        'title': table.title,
        'generated_at': utc_now(),
        'source': str(source),
        'runs': run_count,
        'row_label': table.row_label,
        'metrics': table.metric_names,
        'rows': rows,
    }


# ---------------------------------------------------------------------------
# Table E - provenance and where evidence was lost
# ---------------------------------------------------------------------------


def _string_list(value):
    out = []
    if isinstance(value, str):
        if value:
            out.append(value)
    elif isinstance(value, (list, tuple)):
        for item in value:
            if isinstance(item, str) and item:
                out.append(item)
            elif isinstance(item, dict):
                reference = pick(item.get('reference'), item.get('image'), item.get('name'))
                digest = pick(item.get('resolved_digest'), item.get('digest'), item.get('image_id'))
                if reference and digest:
                    out.append(f'{reference} @ {digest}')
                elif reference or digest:
                    out.append(str(reference or digest))
    return out


def provenance_of(run):
    meta = as_dict(run.meta)
    manifest = as_dict(run.manifest)
    verdict = as_dict(run.verdict)
    git_shas = []
    images = []
    host_modes = []
    gaps = []
    for source in (meta, manifest, verdict):
        for path in ('git_sha', 'git.sha', 'git.commit', 'commit', 'repo_sha', 'source_sha'):
            value = dig(source, path)
            if isinstance(value, str) and value:
                git_shas.append(value)
        git = as_dict(source.get('git'))
        for key in ('sha', 'short_sha', 'describe'):
            if isinstance(git.get(key), str) and git[key]:
                git_shas.append(git[key])
        for context in as_list(source.get('build_contexts')):
            sha = dig(context, 'git.sha')
            if isinstance(sha, str) and sha:
                git_shas.append(sha)
        for path in ('image_digests', 'images', 'pins.image_digests', 'stack.images'):
            images.extend(_string_list(dig(source, path)))
        host = as_dict(source.get('host'))
        for candidate in (host.get('mode'), source.get('host_mode')):
            if isinstance(candidate, str) and candidate:
                host_modes.append(candidate)
        if host:
            kernel = str(host.get('kernel') or '')
            if 'microsoft' in kernel.lower():
                host_modes.append('wsl2')
            elif host.get('platform'):
                host_modes.append(f"{host.get('platform')}/{host.get('arch') or 'unknown'}")
        for path in ('known_gaps', 'capabilities_gaps', 'limitations', 'quality_issues', 'gaps'):
            for item in as_list(dig(source, path)):
                if isinstance(item, str) and item:
                    gaps.append(item)
    return {
        'git_shas': sorted(set(git_shas)),
        'image_digests': sorted(set(images)),
        'host_modes': sorted(set(host_modes)),
        'known_gaps': sorted(set(gaps)),
        'dataset_hashes': sorted(set(
            str(value) for value in (
                dig(meta, 'dataset_hash'), dig(manifest, 'snapshot.dataset_hash'),
                dig(manifest, 'dataset.snapshot_hash'), dig(verdict, 'dataset_snapshot_sha256'),
            ) if value)),
        'config_hashes': sorted(set(
            str(value) for value in (
                dig(meta, 'config_hash'), dig(manifest, 'config_hash'),
                dig(verdict, 'config_hash'),
            ) if value)),
        'engine_versions': sorted(set(
            str(value) for value in (
                dig(verdict, 'version'), dig(manifest, 'platform_version'),
                dig(meta, 'engine_version'), dig(meta, 'version'),
            ) if value and str(value) != 'unknown')),
    }


def build_table_e(groups):
    rows = []
    for group, members in groups:
        provenance = {'runs': [], 'statuses': {}}
        merged = {'git_shas': set(), 'image_digests': set(), 'host_modes': set(),
                  'known_gaps': set(), 'dataset_hashes': set(), 'config_hashes': set(),
                  'engine_versions': set()}
        lost = Counter()
        for run in members:
            provenance['runs'].append(run.name)
            provenance['statuses'][run.name] = 'evidence' if run.evidence else run.excluded_reason
            info = provenance_of(run)
            for key, value in info.items():
                merged[key].update(value)
            lost.update(run.lost)
        rows.append({
            'engine': group[0],
            'tier': group[1],
            'mode': group[2],
            'runs': sorted(provenance['runs']),
            'statuses': provenance['statuses'],
            'git_shas': sorted(merged['git_shas']),
            'image_digests': sorted(merged['image_digests']),
            'host_modes': sorted(merged['host_modes']),
            'known_gaps': sorted(merged['known_gaps']),
            'dataset_hashes': sorted(merged['dataset_hashes']),
            'config_hashes': sorted(merged['config_hashes']),
            'engine_versions': sorted(merged['engine_versions']),
            'where_lost': [
                f'{count}/{len(members)} runs: {note}' for note, count in sorted(lost.items())
            ],
        })
    return rows


# ---------------------------------------------------------------------------
# methodology (Table E md sibling)
# ---------------------------------------------------------------------------


def source_coverage(runs):
    coverage = OrderedDict()
    for canonical, names in EVIDENCE_FILES.items():
        found = sum(1 for run in runs if any((run.dir / name).is_file() for name in names))
        coverage[canonical] = {'found': found, 'of': len(runs), 'accepted_names': names}
    return coverage


def methodology_payload(runs, results_dir, groups):
    return {
        'generated_at': utc_now(),
        'results_dir': str(results_dir),
        'runs': len(runs),
        'groups': len(groups),
        'source_coverage': source_coverage(runs),
        'definitions': {
            'trial': 'one results/<run-id> directory; a trial is never a hand-entered row',
            'group': 'engine x tier x mode; trials are pooled only inside a group',
            'aggregate': 'median across trials with min-max range; n is the trials contributing',
            'percentiles': 'linear interpolation on sorted samples, index=(n-1)*q',
            'percentile_min_samples': {str(q): n for q, n in PERCENTILE_MIN_SAMPLES.items()},
            'knee': 'verdict.knee is the highest sustained arrival rate whose plateau held the p95/p99/5xx-timeout/dropped limits; the Knee sub-table reads rps, failure_rps, plateau_seconds, p95_ms, p99_ms, five_xx_timeout_rate and dropped_fraction from verdict.json and shows N/A when a field or knee is absent',
            'knee_rates': 'five_xx_timeout_rate and dropped_fraction are fractions; the report multiplies them by 100 (a value already above 1 is treated as a percentage)',
            'endpoint_classes': ENDPOINT_CLASSES,
            'browse_cache_rule': 'Browse Cached only on positive cache evidence; unknown cache state counts as Browse Uncached',
            'expected_reject_pct': 'expected-negative operations / attempted operations (capability gaps excluded)',
            'shed_pct': 'rate-limited operations / attempted operations (429, or an outcome tagged rate_limited; a bare 503 counts as a true failure because Retry-After is not visible in raw k6 tags)',
            'true_failure_pct': 'unexpected + transport + auth + timeout operations / attempted operations (shed excluded)',
            'orders': 'k6 orders_completed, else the exact db order_count delta',
            'wal_bytes_per_1000_orders': 'pg_stat_wal wal_bytes delta / orders x 1000',
            'orders_per_min_per_gb_ram': 'orders/min / (peak RSS GiB)',
            'cost_per_100k_orders': 'monthly cost x 100000 / (orders/min x 60 x 24 x 30); 30-day month at the measured rate',
            'invariants': 'a group fails when any trial fails; max count and min recovery rate are shown',
            'na': 'N/A means not measured: never zero, never a failure',
        },
    }


def render_methodology(payload):
    lines = ['# Methodology and data sources', '']
    lines.append(f'Generated: {payload["generated_at"]}')
    lines.append('')
    lines.append(f'- Results directory: `{payload["results_dir"]}`')
    lines.append(f'- Run directories: {payload["runs"]}')
    lines.append(f'- Groups (engine x tier x mode): {payload["groups"]}')
    lines.append('')
    lines.append('## Source coverage')
    lines.append('')
    lines.append('| Canonical file | Found | Accepted names |')
    lines.append('|---|---:|---|')
    for canonical, info in payload['source_coverage'].items():
        names = ', '.join(f'`{name}`' for name in info['accepted_names'])
        lines.append(f'| `{canonical}` | {info["found"]}/{info["of"]} | {names} |')
    lines.append('')
    lines.append('## Definitions')
    lines.append('')
    for key, value in payload['definitions'].items():
        rendered = value
        if isinstance(value, (dict, list)):
            rendered = json.dumps(value)
        lines.append(f'- **{key}**: {rendered}')
    lines.append('')
    return '\n'.join(lines)


# ---------------------------------------------------------------------------
# markdown rendering
# ---------------------------------------------------------------------------


def md_cell(value):
    return str(value if value is not None else NA).replace('|', '\\|').replace('\n', ' ')


def md_table(headers, rows):
    lines = ['| ' + ' | '.join(md_cell(header) for header in headers) + ' |']
    lines.append('|' + '|'.join(['---'] * len(headers)) + '|')
    for row in rows:
        lines.append('| ' + ' | '.join(md_cell(cell) for cell in row) + ' |')
    return lines


def render_table_a(payload):
    headers = ['Engine', 'Tier', 'Mode', 'Endpoint class'] + [item[1] for item in A_METRICS]
    rows = []
    for row in payload['rows']:
        rows.append([
            row['engine'], row['tier'], row['mode'], row['row'],
        ] + [fmt_agg(row['metrics'].get(key), digits) for key, _label, digits in A_METRICS])
    return md_table(headers, rows)


def render_table_a_knee(payload):
    """Focused sub-table for run-level knee fields carried by Aggregate."""
    rows = []
    for row in payload['rows']:
        if row['row'] != 'Aggregate':
            continue
        metrics = row['metrics']
        status = metrics.get('knee_status', {}).get('label')
        measured = any(metrics.get(name, {}).get('median') is not None
                       for name in A_KNEE_NAMES if name != 'knee_status')
        if status or measured:
            rows.append(row)
    if not rows:
        return []
    headers = ['Engine', 'Tier', 'Mode'] + [item[1] for item in A_KNEE_METRICS] + ['Knee status']
    body = []
    for row in rows:
        metrics = row['metrics']
        cells = [row['engine'], row['tier'], row['mode']]
        cells += [fmt_agg(metrics.get(key), digits) for key, _label, digits in A_KNEE_METRICS]
        cells.append(metrics.get('knee_status', {}).get('label', NA))
        body.append(cells)
    return ['', 'Knee (from `verdict.json`):', ''] + md_table(headers, body)


def render_table_d(payload):
    rows = payload['rows']
    groups = OrderedDict()
    for row in rows:
        groups.setdefault((row['engine'], row['tier'], row['mode']), {})[row['row']] = row['metrics']
    headers = ['Engine', 'Tier', 'Mode'] + [INVARIANT_LABELS[item[0]] for item in INVARIANTS]
    body = []
    for (engine, tier, mode), metrics in groups.items():
        cells = [engine, tier, mode]
        for key, label, _aliases, kind in INVARIANTS:
            row_metrics = metrics.get(label, {})
            status = row_metrics.get(f'{key}.status', {}).get('label', NA)
            summary = row_metrics.get(key, {})
            value = summary.get('worst', summary.get('median'))
            digits = 1 if kind == 'rate' else 0
            cells.append(status if value is None else f'{status} ({fmt(value, digits)})')
        body.append(cells)
    return md_table(headers, body)


def render_table_e(payload):
    lines = []
    for row in payload['rows']:
        lines.append(f"### {row['engine']} / {row['tier']} / {row['mode']}")
        lines.append('')
        lines.append(f"- Runs: {', '.join(row['runs']) or NA}")
        statuses = '; '.join(f'{name}={state}' for name, state in sorted(row['statuses'].items()))
        lines.append(f'- Status: {statuses or NA}')
        lines.append(f"- Engine versions: {', '.join(row['engine_versions']) or NA}")
        lines.append(f"- Git SHAs: {', '.join(row['git_shas']) or NA}")
        lines.append(f"- Image digests: {', '.join(row['image_digests']) or NA}")
        lines.append(f"- Host modes: {', '.join(row['host_modes']) or NA}")
        lines.append(f"- Dataset hashes: {', '.join(row['dataset_hashes']) or NA}")
        lines.append(f"- Config hashes: {', '.join(row['config_hashes']) or NA}")
        lines.append(f"- Known gaps: {'; '.join(row['known_gaps']) or NA}")
        lines.append('- Where lost:')
        if row['where_lost']:
            for note in row['where_lost']:
                lines.append(f'  - {note}')
        else:
            lines.append(f'  - {NA}')
        lines.append('')
    return lines


# ---------------------------------------------------------------------------
# output
# ---------------------------------------------------------------------------


def utc_now():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def write_json(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, 'w', encoding='utf-8') as handle:
        json.dump(json_safe(payload), handle, indent=2, sort_keys=False)
        handle.write('\n')


def write_text(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, 'w', encoding='utf-8') as handle:
        handle.write(text)


def write_csv(path, rows):
    import csv
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, 'w', encoding='utf-8', newline='') as handle:
        writer = csv.writer(handle)
        writer.writerow(['engine', 'tier', 'mode', 'row', 'metric',
                         'median', 'min', 'max', 'n', 'label'])
        for row in rows:
            for metric, agg in row['metrics'].items():
                writer.writerow([
                    row['engine'], row['tier'], row['mode'], row['row'], metric,
                    NA if agg.get('median') is None else agg['median'],
                    NA if agg.get('min') is None else agg['min'],
                    NA if agg.get('max') is None else agg['max'],
                    agg.get('n', 0),
                    agg.get('label', ''),
                ])


# ---------------------------------------------------------------------------
# assembly
# ---------------------------------------------------------------------------

D_METRIC_NAMES = [name for item in INVARIANTS for name in (item[0], f'{item[0]}.status')]


def build_all(runs, results_dir, monthly_cost=None):
    groups = group_runs(runs)
    evidence = [run for run in runs if run.evidence]
    excluded = [
        {'run': run.name, 'engine': run.engine, 'tier': run.tier, 'mode': run.mode,
         'reason': run.excluded_reason}
        for run in runs if not run.evidence
    ]

    table_a = Table('A', 'Throughput and latency by endpoint class', 'endpoint_class',
                    A_TABLE_METRIC_NAMES, row_order=ENDPOINT_CLASSES,
                    label_order={'knee_status': KNEE_STATUS_ORDER})
    table_b = Table('B', 'Unit economics and resource use', 'row', B_METRIC_NAMES)
    table_c = Table('C', 'Database health from before/after snapshots', 'row', C_METRIC_NAMES)
    table_d = Table('D', 'Correctness invariants', 'invariant', D_METRIC_NAMES,
                    row_order=[item[1] for item in INVARIANTS],
                    label_order={f'{item[0]}.status': ['fail', 'pass', 'N/A'] for item in INVARIANTS},
                    drop_empty=True,
                    worst_of={**{item[0]: ('min' if item[3] == 'rate' else 'max') for item in INVARIANTS}})

    for run in evidence:
        for label, values in run.table_a_metrics().items():
            table_a.add(run.group(), label, values)
        b_values, b_service = run.table_b_metrics(monthly_cost)
        table_b.add(run.group(), 'unit economics', b_values,
                    notes=[f'peak RSS by service: {b_service}'] if b_service else None)
        c_values, c_notes = run.table_c_metrics()
        table_c.add(run.group(), 'database', c_values, notes=c_notes)
        d_values = run.table_d_values()
        for key, label, _aliases, _kind in INVARIANTS:
            table_d.add(run.group(), label, {
                key: d_values.get(key),
                f'{key}.status': d_values.get(f'{key}.status'),
            })

    tables = {}
    for table in (table_a, table_b, table_c, table_d):
        tables[table.key] = table_payload(table, table.rows(), results_dir, len(evidence))

    table_e = {
        'table': 'E',
        'title': 'Provenance, known gaps and where evidence was lost',
        'generated_at': utc_now(),
        'source': str(results_dir),
        'runs': len(runs),
        'rows': build_table_e(groups),
    }
    return {
        'tables': tables,
        'table_e': table_e,
        'methodology': methodology_payload(runs, results_dir, groups),
        'counts': {
            'runs': len(runs),
            'evidence': len(evidence),
            'excluded': len(excluded),
            'groups': len(groups),
        },
        'excluded': excluded,
        'monthly_cost': monthly_cost,
        'results_dir': str(results_dir),
    }


# ---------------------------------------------------------------------------
# report.md
# ---------------------------------------------------------------------------


def render_report(result):
    counts = result['counts']
    lines = ['# Cartwright benchmark report', '']
    lines.append(f"Generated: {utc_now()}")
    lines.append('')
    lines.append(f"- Results: `{result['results_dir']}`")
    lines.append(f"- Runs: {counts['runs']} ({counts['evidence']} evidence, {counts['excluded']} excluded from Tables A-D)")
    lines.append(f"- Groups: {counts['groups']} (engine x tier x mode)")
    cost = result['monthly_cost']
    lines.append(f"- Monthly infrastructure cost: {('$' + fmt(cost, 2)) if is_num(cost) else 'N/A (pass --monthly-cost or record meta.monthly_cost_usd)'}")
    lines.append('')
    lines.append('Every aggregate below is the median across trials of one group, with the min-max range in parentheses. '
                 '`N/A` means not measured; it is never zero and never a failure.')
    if result['excluded']:
        lines.append('')
        lines.append('Excluded runs (not evidence):')
        for item in result['excluded']:
            lines.append(f"- `{item['run']}` ({item['engine']}/{item['tier']}/{item['mode']}): {item['reason']}")
    lines.append('')

    lines.append('## Table A - Throughput and latency by endpoint class')
    lines.append('')
    if result['tables']['A']['rows']:
        lines.extend(render_table_a(result['tables']['A']))
        lines.extend(render_table_a_knee(result['tables']['A']))
    else:
        lines.append(f'No evidence runs; all values {NA}.')
    lines.append('')

    lines.append('## Table B - Unit economics and resource use')
    lines.append('')
    if result['tables']['B']['rows']:
        lines.extend(render_table_b(result['tables']['B']))
    else:
        lines.append(f'No evidence runs; all values {NA}.')
    lines.append('')

    lines.append('## Table C - Database health')
    lines.append('')
    if result['tables']['C']['rows']:
        lines.extend(render_table_c(result['tables']['C']))
    else:
        lines.append(f'No evidence runs; all values {NA}.')
    lines.append('')

    lines.append('## Table D - Correctness invariants')
    lines.append('')
    if result['tables']['D']['rows']:
        lines.extend(render_table_d(result['tables']['D']))
    else:
        lines.append(f'No evidence runs; all values {NA}.')
    lines.append('')

    lines.append('## Table E - Provenance, known gaps and where evidence was lost')
    lines.append('')
    if result['table_e']['rows']:
        lines.extend(render_table_e(result['table_e']))
    else:
        lines.append('No run directories found.')
    lines.append('')
    return '\n'.join(lines)


def render_table_b(payload):
    headers = ['Engine', 'Tier', 'Mode'] + [item[1] for item in B_METRICS] + ['Peak RSS by service']
    rows = []
    for row in payload['rows']:
        cells = [row['engine'], row['tier'], row['mode']]
        cells += [fmt_agg(row['metrics'].get(key), digits) for key, _label, digits in B_METRICS]
        cells.append('; '.join(row['notes']) or NA)
        rows.append(cells)
    return md_table(headers, rows)


def render_table_c(payload):
    headers = ['Engine', 'Tier', 'Mode'] + [item[1] for item in C_METRICS] + ['Notes']
    rows = []
    for row in payload['rows']:
        cells = [row['engine'], row['tier'], row['mode']]
        cells += [fmt_agg(row['metrics'].get(key), digits) for key, _label, digits in C_METRICS]
        cells.append('; '.join(row['notes']) or NA)
        rows.append(cells)
    return md_table(headers, rows)


def write_outputs(result, out_dir):
    out = Path(out_dir)
    write_text(out / 'report.md', render_report(result))
    stems = {
        'A': 'a_throughput',
        'B': 'b_unit_economics',
        'C': 'c_database_health',
        'D': 'd_invariants',
    }
    for key, stem in stems.items():
        payload = result['tables'][key]
        write_csv(out / 'tables' / f'{stem}.csv', payload['rows'])
        write_json(out / 'tables' / f'{stem}.json', payload)
    methodology = dict(result['methodology'])
    methodology['provenance'] = result['table_e']['rows']
    write_text(out / 'tables' / 'e_methodology.md',
               render_methodology(result['methodology']) + '\n' + '\n'.join(render_table_e(result['table_e'])))
    write_json(out / 'tables' / 'e_methodology.json', methodology)


# ---------------------------------------------------------------------------
# discovery / CLI
# ---------------------------------------------------------------------------


def discover_runs(results_dir, exclude=None):
    root = Path(results_dir)
    if not root.is_dir():
        return []
    excluded = Path(exclude).resolve() if exclude else None
    known = {name for names in EVIDENCE_FILES.values() for name in names}
    runs = []
    for dirpath, dirnames, filenames in os.walk(root):
        current = Path(dirpath).resolve()
        if excluded is not None and (current == excluded or excluded in current.parents):
            dirnames[:] = []
            continue
        depth = len(Path(dirpath).relative_to(root).parts)
        if depth > 4:
            dirnames[:] = []
            continue
        if depth > 0 and set(filenames) & known:
            runs.append(Run(dirpath))
            dirnames[:] = []
            continue
        dirnames.sort()
    return sorted(runs, key=lambda run: (run.name, str(run.dir)))


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description='Build Tables A-E from raw benchmark run directories (stdlib only).')
    parser.add_argument('--results', default='results', help='results root (default: results)')
    parser.add_argument('--out', default=os.path.join('results', 'report'),
                        help='output directory (default: results/report)')
    parser.add_argument('--monthly-cost', type=float, default=None,
                        help='monthly infrastructure cost in USD (overrides meta.json)')
    parser.add_argument('--self-test', action='store_true',
                        help='run the built-in synthetic 3-trial self-test and exit')
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    if args.self_test:
        return self_test()
    results = Path(args.results)
    if not results.exists():
        print(f'report: results directory not found: {results}', file=sys.stderr)
        return 2
    runs = discover_runs(results, exclude=Path(args.out) if args.out else None)
    result = build_all(runs, results, args.monthly_cost)
    write_outputs(result, Path(args.out))
    counts = result['counts']
    print(f"report: {counts['runs']} run(s), {counts['groups']} group(s) -> {args.out}")
    return 0


# ---------------------------------------------------------------------------
# self-test
# ---------------------------------------------------------------------------


def _approx(left, right, tolerance=1e-9):
    if left is None or right is None:
        return False
    return abs(left - right) <= tolerance * max(1.0, abs(right))


def _self_test_run(root, index):
    run_dir = root / f'run-{index + 1:03d}'
    run_dir.mkdir(parents=True, exist_ok=True)

    def dump(name, payload):
        (run_dir / name).write_text(json.dumps(payload) + '\n', encoding='utf-8')

    dump('meta.json', {
        'engine': 'cartwright', 'tier': 'A', 'mode': 'knee', 'trial': index + 1,
        'vcpu': 2, 'git_sha': 'deadbeef', 'image_digests': ['sha256:aaa'],
        'host': {'mode': 'wsl2'}, 'known_gaps': ['bench-only fixture'],
    })
    dump('k6-summary.json', {
        'achieved_rps': 10 * (index + 1),
        'duration_seconds': 60,
        'p50_ms': 10 * (index + 1),
        'p95_ms': 20 * (index + 1),
        'p99_ms': 30 * (index + 1),
        'orders_completed': 60 * (index + 1),
        'errors': {
            'expected_negative_rate': 0.02,
            'rate_limited_429_rate': 0.01,
            'unexpected_error_rate': 0.03,
        },
    })
    raw = []
    for offset, value in enumerate(range(1 + 100 * index, 102 + 100 * index)):
        raw.append(json.dumps({
            'type': 'Point', 'metric': 'bench_op_duration_ms',
            'data': {
                'time': f'2026-01-01T00:00:{offset % 60:02d}Z', 'value': value,
                'tags': {'platform': 'test', 'family': 'catalog_reads',
                         'operation': 'catalogList', 'route': 'catalogList'},
            },
        }))
    (run_dir / 'k6-raw.jsonl').write_text('\n'.join(raw) + '\n', encoding='utf-8')

    if index < 2:
        samples = [{
            'ts': f'2026-01-01T00:0{i}:00Z',
            'sut': {'cpu_usage_usec': i * 60_000_000,
                    'memory': {'current': 300 * 1024 * 1024, 'peak': 400 * 1024 * 1024}},
        } for i in range(3)]
        (run_dir / 'resources.jsonl').write_text(
            '\n'.join(json.dumps(sample) for sample in samples) + '\n', encoding='utf-8')

    wal_delta = 1000 * (index + 1) ** 2
    before = {
        'status': 'ok', 'engine': 'postgres',
        'data': {
            'db': {'numbackends': 5, 'blks_hit': 1000, 'blks_read': 100, 'deadlocks': 0},
            'tables': [{'relname': 'orders_order', 'n_tup_ins': 0, 'n_tup_upd': 0,
                        'n_tup_del': 0, 'n_dead_tup': 0, 'seq_scan': 0, 'idx_scan': 0}],
            'wal': {'wal_bytes': 0}, 'order_count': 0,
        },
    }
    after = {
        'status': 'ok', 'engine': 'postgres',
        'data': {
            'db': {'numbackends': 6, 'blks_hit': 4000, 'blks_read': 200, 'deadlocks': 1},
            'tables': [{'relname': 'orders_order', 'n_tup_ins': 10, 'n_tup_upd': 5,
                        'n_tup_del': 1, 'n_dead_tup': 2, 'seq_scan': 4, 'idx_scan': 96}],
            'wal': {'wal_bytes': wal_delta}, 'order_count': 100 * (index + 1),
        },
    }
    dump('db-before.json', before)
    dump('db-after.json', after)
    counters = {'negative_stock': 0, 'oversold_orders': 0, 'duplicate_captures': 0,
                'coupon_reuse': 0, 'orphan_reservations': 0, 'ledger_mismatch': 0,
                'webhook_recovery_rate': 1.0}
    if index == 2:
        counters['oversold_orders'] = 2
        counters['webhook_recovery_rate'] = 0.9
    dump('invariants.json', {'status': 'ok', 'counters': counters})
    dump('verdict.json', {
        'run_id': run_dir.name, 'platform': 'cartwright',
        'status': {'state': 'complete', 'reason': None},
        'knee': {
            'available': True, 'status': 'determined',
            'rps': 10 * (index + 1), 'failure_rps': 10 * (index + 1) + 5,
            'plateau_seconds': 300, 'p95_ms': 40 * (index + 1),
            'p99_ms': 120 * (index + 1), 'five_xx_timeout_rate': 0.001,
            'dropped_fraction': 0.002, 'reason': None, 'missing_signals': [],
            # A future optional field must be ignored, never crash the report.
            'future_optional': {'nested': [1, 2]},
        },
    })
    return run_dir


def self_test():
    checks = 0

    def check(condition, message):
        nonlocal checks
        if not condition:
            raise AssertionError(message)
        checks += 1

    agg = summarize([10, 20, 30])
    check(agg['median'] == 20 and agg['min'] == 10 and agg['max'] == 30 and agg['n'] == 3,
          f'median/min-max: {agg}')
    check(summarize([])['median'] is None, 'empty summary must be N/A')
    check(_approx(percentile(list(range(1, 1001)), 0.999), 999.001), 'p99.9 interpolation')
    check(tail_percentile(list(range(1, 101)), 0.999) is None,
          'p99.9 must be N/A below the sample threshold')

    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp) / 'results'
        for index in range(3):
            _self_test_run(root, index)
        runs = discover_runs(root)
        check(len(runs) == 3, f'discovered {len(runs)} runs, expected 3')
        check({run.group() for run in runs} == {('cartwright', 'A', 'knee')}, 'group identity')

        result = build_all(runs, root, monthly_cost=120)

        def metric(table, row, name):
            matches = [item for item in result['tables'][table]['rows']
                       if item['row'] == row and item['engine'] == 'cartwright']
            check(bool(matches), f'{table}: row {row} present')
            return matches[0]['metrics'].get(name, {})

        rps = metric('A', 'Aggregate', 'sustained_rps')
        check(rps['median'] == 20 and rps['min'] == 10 and rps['max'] == 30,
              f'A aggregate RPS: {rps}')
        orders = metric('A', 'Aggregate', 'orders_per_min')
        check(orders['median'] == 120, f'A orders/min: {orders}')
        browse = metric('A', 'Browse Uncached', 'p50_ms')
        check(browse['median'] == 151 and browse['min'] == 51 and browse['max'] == 251,
              f'A browse p50: {browse}')
        check(metric('A', 'Browse Uncached', 'p99_9_ms')['median'] is None,
              'A p99.9 must be N/A with 101 samples')
        knee_rps = metric('A', 'Aggregate', 'knee_rps')
        check(knee_rps['median'] == 20 and knee_rps['min'] == 10 and knee_rps['max'] == 30,
              f'A knee RPS: {knee_rps}')
        check(metric('A', 'Aggregate', 'knee_plateau_s')['median'] == 300, 'A knee plateau')
        check(_approx(metric('A', 'Aggregate', 'knee_5xx_timeout_pct')['median'], 0.1),
              'A knee 5xx/timeout % is computed from the rate')
        check(_approx(metric('A', 'Aggregate', 'knee_dropped_pct')['median'], 0.2),
              'A knee dropped % is computed from the fraction')
        check(metric('A', 'Aggregate', 'knee_status')['label'] == 'determined', 'A knee status')
        knee_table = Table('A', '', 'row', ['knee_status'],
                           label_order={'knee_status': KNEE_STATUS_ORDER})
        knee_table.add(('cartwright', 'A', 'knee'), 'Aggregate', {'knee_status': NA})
        knee_table.add(('cartwright', 'A', 'knee'), 'Aggregate', {'knee_status': 'determined'})
        check(knee_table.rows()[0]['metrics']['knee_status']['label'] == 'determined',
              'determined knee status must outrank N/A across trials')

        b = result['tables']['B']['rows'][0]['metrics']
        check(_approx(b['wal_bytes_per_1000_orders']['median'], 100000 / 3.0, 1e-6),
              f"B WAL/1000 orders: {b['wal_bytes_per_1000_orders']}")
        check(_approx(b['cost_per_100k_orders_usd']['median'],
                      120 * 100000 / (120 * 60 * 24 * 30)), 'B cost per 100k orders')
        check(b['idle_ram_mib']['n'] == 2, 'B resources missing in one trial must leave n=2')
        check(_approx(b['avg_cpu_cores']['median'], 1.0), 'B avg CPU cores')

        d = {item['row']: item['metrics'] for item in result['tables']['D']['rows']}
        check(d['Oversold units']['oversold_units.status']['label'] == 'fail', 'D fail wins across trials')
        check(d['Negative stock rows']['negative_stock.status']['label'] == 'pass',
              'D pass survives one N/A trial')
        check(d['Webhook/notification recovery %']['webhook_recovery.status']['label'] == 'fail',
              'D recovery below target fails')

        e = result['table_e']['rows'][0]
        check(any('resources.jsonl: missing' in note for note in e['where_lost']),
              'E records where resources were lost')
        check(e['git_shas'] == ['deadbeef'], 'E provenance git SHA')

        no_cost = build_all(runs, root)
        check(no_cost['tables']['B']['rows'][0]['metrics']['monthly_cost_usd']['median'] is None,
              'B cost is N/A without --monthly-cost or meta cost')

    print(f'self-test: OK ({checks} checks)')
    return 0


if __name__ == '__main__':
    sys.exit(main())





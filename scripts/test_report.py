#!/usr/bin/env python3
"""Tests for scripts/report.py against the 3-trial fixture tree.

Run: python3 scripts/test_report.py
"""

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import report  # noqa: E402

FIXTURES = HERE / 'fixtures' / 'results'


def build(results=FIXTURES, monthly_cost=None):
    runs = report.discover_runs(results)
    return report.build_all(runs, results, monthly_cost)


def metric(result, table, row, name):
    matches = [item for item in result['tables'][table]['rows'] if item['row'] == row]
    assert len(matches) == 1, f'{table}: expected one row {row!r}, got {len(matches)}'
    return matches[0]['metrics'][name]


class ReportTablesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.result = build(monthly_cost=90)

    def test_three_trials_aggregate_median_minmax(self):
        rps = metric(self.result, 'A', 'Aggregate', 'sustained_rps')
        self.assertEqual((rps['median'], rps['min'], rps['max'], rps['n']), (20.0, 10.0, 30.0, 3))

    def test_endpoint_percentiles_from_raw(self):
        p50 = metric(self.result, 'A', 'Browse Uncached', 'p50_ms')
        self.assertAlmostEqual(p50['median'], 160.5)
        self.assertAlmostEqual(p50['min'], 60.5)
        self.assertAlmostEqual(p50['max'], 260.5)
        p99 = metric(self.result, 'A', 'Browse Uncached', 'p99_ms')
        self.assertAlmostEqual(p99['median'], 218.81)
        # 120 samples per trial: p99.9 needs 1000, so it must be N/A, not the max.
        self.assertIsNone(metric(self.result, 'A', 'Browse Uncached', 'p99_9_ms')['median'])

    def test_outcome_percentages_from_tags(self):
        expected = metric(self.result, 'A', 'Search', 'expected_reject_pct')
        self.assertAlmostEqual(expected['median'], 10.0)
        self.assertAlmostEqual(expected['max'], 20.0)
        self.assertAlmostEqual(metric(self.result, 'A', 'Search', 'shed_pct')['median'], 0.0)
        self.assertAlmostEqual(metric(self.result, 'A', 'Search', 'true_failure_pct')['median'], 0.0)
        self.assertAlmostEqual(
            metric(self.result, 'A', 'Payment Gateway', 'orders_per_min')['median'], 20.0)

    def test_unit_economics_auto_ratios(self):
        b = self.result['tables']['B']['rows'][0]['metrics']
        self.assertAlmostEqual(b['wal_bytes_per_1000_orders']['median'], 50000 / 3.0, places=6)
        self.assertAlmostEqual(b['idle_ram_mib']['median'], 300.0)
        self.assertAlmostEqual(b['peak_rss_mib']['median'], 400.0)
        self.assertAlmostEqual(b['avg_cpu_cores']['median'], 1.0)
        self.assertAlmostEqual(b['avg_cpu_pct']['median'], 50.0)
        self.assertAlmostEqual(b['orders_per_min_per_gb_ram']['median'], 460.8)
        self.assertAlmostEqual(b['monthly_cost_usd']['median'], 90.0)
        self.assertAlmostEqual(
            b['cost_per_100k_orders_usd']['median'], 90 * 100000 / (240 * 60 * 24 * 30))

    def test_cost_from_meta_without_flag(self):
        result = build()
        b = result['tables']['B']['rows'][0]['metrics']
        self.assertAlmostEqual(b['monthly_cost_usd']['median'], 120.0)
        # Only run-003 records a cost, so its orders/min (360) is the one
        # available denominator; missing trials stay N/A rather than zero.
        self.assertAlmostEqual(
            b['cost_per_100k_orders_usd']['median'], 120 * 100000 / (360 * 60 * 24 * 30))

    def test_database_health(self):
        c = self.result['tables']['C']['rows'][0]['metrics']
        self.assertAlmostEqual(c['tuple_total']['median'], 16.0)
        self.assertAlmostEqual(c['tuple_total_per_1000_orders']['median'], 200 / 3.0)
        self.assertAlmostEqual(c['cache_hit_pct']['median'], 3000 / 3100 * 100)
        self.assertAlmostEqual(c['index_scan_pct']['median'], 96.0)
        self.assertAlmostEqual(c['dead_tuples']['median'], 2.0)
        self.assertAlmostEqual(c['deadlocks']['median'], 1.0)
        self.assertAlmostEqual(c['lock_waits']['median'], 3.0)
        notes = ' '.join(self.result['tables']['C']['rows'][0]['notes'])
        self.assertIn('slow queries >50ms', notes)
        self.assertIn('SELECT slow1', notes)

    def test_invariants_worst_case(self):
        rows = {item['row']: item['metrics'] for item in self.result['tables']['D']['rows']}
        self.assertEqual(rows['Oversold units']['oversold_units.status']['label'], 'fail')
        self.assertEqual(rows['Negative stock rows']['negative_stock.status']['label'], 'pass')
        self.assertEqual(rows['Webhook/notification recovery %']['webhook_recovery.status']['label'], 'fail')
        self.assertAlmostEqual(rows['Webhook/notification recovery %']['webhook_recovery']['max'], 100.0)
        self.assertAlmostEqual(rows['Webhook/notification recovery %']['webhook_recovery']['worst'], 95.0)
        self.assertAlmostEqual(rows['Oversold units']['oversold_units']['worst'], 2.0)

    def test_provenance_and_where_lost(self):
        self.assertEqual(len(self.result['table_e']['rows']), 1)
        row = self.result['table_e']['rows'][0]
        self.assertEqual(row['git_shas'], ['abc111', 'abc222'])
        self.assertEqual(row['image_digests'], ['sha256:111', 'sha256:222'])
        self.assertEqual(row['host_modes'], ['bare-metal', 'wsl2'])
        self.assertEqual(row['known_gaps'], ['no tax seam'])
        lost = '\n'.join(row['where_lost'])
        self.assertIn('1/3 runs: resources.jsonl: missing', lost)
        self.assertIn('1/3 runs: invariants.json: missing', lost)
        self.assertIn('2/3 runs: gateway.json: missing', lost)

    def test_cli_writes_every_output(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp) / 'report'
            code = report.main(['--results', str(FIXTURES), '--out', str(out), '--monthly-cost', '90'])
            self.assertEqual(code, 0)
            for name in ('report.md', 'tables/a_throughput.csv', 'tables/a_throughput.json',
                         'tables/b_unit_economics.csv', 'tables/b_unit_economics.json',
                         'tables/c_database_health.csv', 'tables/c_database_health.json',
                         'tables/d_invariants.csv', 'tables/d_invariants.json',
                         'tables/e_methodology.md', 'tables/e_methodology.json'):
                self.assertTrue((out / name).is_file(), name)
            self.assertIn('Table A', (out / 'report.md').read_text())
            rendered = (out / 'report.md').read_text()
            self.assertIn('fail (2)', rendered)
            self.assertIn('pass (0)', rendered)
            first_line = (out / 'tables/a_throughput.csv').read_text().splitlines()[0]
            self.assertEqual(first_line, 'engine,tier,mode,row,metric,median,min,max,n,label')
            payload = json.loads((out / 'tables/a_throughput.json').read_text())
            self.assertEqual(payload['table'], 'A')
            self.assertTrue(payload['rows'])

    def test_non_evidence_run_is_excluded(self):
        with tempfile.TemporaryDirectory() as temp:
            copied = Path(temp) / 'results'
            shutil.copytree(FIXTURES, copied)
            verdict = copied / 'run-002' / 'verdict.json'
            document = json.loads(verdict.read_text())
            document['status'] = {'state': 'invalid', 'reason': 'fixture invalid run'}
            verdict.write_text(json.dumps(document) + '\n')
            result = build(copied)
            excluded = {item['run'] for item in result['excluded']}
            self.assertEqual(excluded, {'run-002'})
            rps = metric(result, 'A', 'Aggregate', 'sustained_rps')
            self.assertEqual(rps['n'], 2)

    def test_manifest_config_and_mysql_aliases(self):
        with tempfile.TemporaryDirectory() as temp:
            results = Path(temp) / 'results'
            run = results / 'alias-1'
            run.mkdir(parents=True)
            (run / 'manifest.json').write_text(json.dumps({
                'platform': 'saleor', 'tier': 'B', 'mode': 'defense', 'run_id': 'alias-1',
                'host': {'platform': 'linux', 'arch': 'x64', 'kernel': '6.1.0'},
                'git': {'sha': 'ff00'}, 'images': [{'reference': 'saleor:1', 'resolved_digest': 'sha256:9'}],
            }) + '\n')
            (run / 'config.json').write_text(json.dumps({'platform': 'saleor', 'duration_seconds': 30}) + '\n')
            raw = []
            for i in range(30):
                raw.append(json.dumps({'type': 'Point', 'metric': 'http_req_duration', 'data': {
                    'time': f'2026-01-01T00:00:{i:02d}Z', 'value': 10 + i,
                    'tags': {'operation': 'productDetail', 'cache': 'miss'}}}))
            for status, count in (('200', 28), ('429', 1), ('500', 1)):
                for _ in range(count):
                    raw.append(json.dumps({'type': 'Point', 'metric': 'http_reqs', 'data': {
                        'time': '2026-01-01T00:00:00Z', 'value': 1,
                        'tags': {'operation': 'productDetail', 'status': status}}}))
            (run / 'k6.json').write_text('\n'.join(raw) + '\n')
            before = {'status': 'ok', 'engine': 'mysql', 'data': {'status': {
                'Innodb_rows_inserted': 100, 'Innodb_rows_updated': 50, 'Innodb_rows_deleted': 10,
                'Innodb_buffer_pool_read_requests': 1000, 'Innodb_buffer_pool_reads': 100,
                'Table_locks_waited': 2, 'Innodb_deadlocks': 0, 'Slow_queries': 1}}}
            after = {'status': 'ok', 'engine': 'mysql', 'data': {'status': {
                'Innodb_rows_inserted': 140, 'Innodb_rows_updated': 60, 'Innodb_rows_deleted': 12,
                'Innodb_buffer_pool_read_requests': 2000, 'Innodb_buffer_pool_reads': 150,
                'Table_locks_waited': 4, 'Innodb_deadlocks': 1, 'Slow_queries': 3}}}
            (run / 'db-before.json').write_text(json.dumps(before) + '\n')
            (run / 'db-after.json').write_text(json.dumps(after) + '\n')
            (run / 'invariants.json').write_text(json.dumps({'counters': {
                'negative_stock_rows': 0, 'oversold': 1, 'duplicate_capture': 0,
                'coupon_over_burn': 1, 'orphan_active_reservations': 0,
                'ledger_stock_mismatch': 0}}) + '\n')
            (run / 'verdict.json').write_text(json.dumps({
                'run_id': 'alias-1', 'platform': 'saleor',
                'status': {'state': 'complete', 'reason': None}}) + '\n')
            result = build(results)
            group = result['tables']['A']['rows'][0]
            self.assertEqual((group['engine'], group['tier'], group['mode']), ('saleor', 'B', 'defense'))
            browse = metric(result, 'A', 'Browse Uncached', 'p50_ms')
            self.assertAlmostEqual(browse['median'], 24.5)
            c = result['tables']['C']['rows'][0]['metrics']
            self.assertEqual(c['tuple_ins_total']['median'], 40)
            self.assertAlmostEqual(c['cache_hit_pct']['median'], 95.0)
            self.assertEqual(c['lock_waits']['median'], 2)
            self.assertEqual(c['deadlocks']['median'], 1)
            d = {item['row']: item['metrics'] for item in result['tables']['D']['rows']}
            self.assertEqual(d['Negative stock rows']['negative_stock.status']['label'], 'pass')
            self.assertEqual(d['Oversold units']['oversold_units.status']['label'], 'fail')
            self.assertEqual(d['Coupon over-burns']['coupon_overburns.status']['label'], 'fail')
            self.assertEqual(d['Orphan active reservations']['orphan_reservations.status']['label'], 'pass')
            self.assertEqual(d['Ledger/stock-movement mismatch']['ledger_stock_mismatch.status']['label'], 'pass')
            e = result['table_e']['rows'][0]
            self.assertEqual(e['git_shas'], ['ff00'])
            self.assertEqual(e['image_digests'], ['saleor:1 @ sha256:9'])
            self.assertEqual(e['host_modes'], ['linux/x64'])


    def test_knee_fields_and_unknown_optionals(self):
        with tempfile.TemporaryDirectory() as temp:
            copied = Path(temp) / 'results'
            shutil.copytree(FIXTURES, copied)

            first = copied / 'run-001' / 'verdict.json'
            document = json.loads(first.read_text())
            document['knee'] = {
                'available': True, 'status': 'determined', 'rps': 12.5,
                'failure_rps': 15, 'plateau_seconds': 300, 'p95_ms': 420,
                'five_xx_timeout_rate': 0.004,
                'dropped_fraction': 0.002, 'reason': None, 'missing_signals': [],
                # Unknown future fields (objects, lists) must be ignored.
                'new_optional': {'nested': [1, 2]},
            }
            first.write_text(json.dumps(document) + '\n')

            second = copied / 'run-002' / 'verdict.json'
            document = json.loads(second.read_text())
            document['knee'] = {
                'available': False, 'status': 'N/A', 'rps': None,
                'plateau_seconds': '150', 'p95_ms': -1,
            }
            second.write_text(json.dumps(document) + '\n')

            third = copied / 'run-003' / 'verdict.json'
            document = json.loads(third.read_text())
            document['knee'] = 'not-an-object'
            third.write_text(json.dumps(document) + '\n')

            result = build(copied)
            self.assertEqual(metric(result, 'A', 'Aggregate', 'knee_rps')['median'], 12.5)
            self.assertEqual(metric(result, 'A', 'Aggregate', 'knee_failure_rps')['median'], 15.0)
            # 300 and the string '150' aggregate; the -1 sentinel is N/A.
            self.assertEqual(metric(result, 'A', 'Aggregate', 'knee_plateau_s')['median'], 225.0)
            self.assertAlmostEqual(
                metric(result, 'A', 'Aggregate', 'knee_5xx_timeout_pct')['median'], 0.4)
            self.assertAlmostEqual(
                metric(result, 'A', 'Aggregate', 'knee_dropped_pct')['median'], 0.2)
            self.assertIsNone(metric(result, 'A', 'Aggregate', 'knee_p99_ms')['median'])
            # A measured status outranks N/A: N/A means not measured, not worse.
            self.assertEqual(metric(result, 'A', 'Aggregate', 'knee_status')['label'], 'determined')

            out = Path(temp) / 'report'
            self.assertEqual(report.main(['--results', str(copied), '--out', str(out)]), 0)
            rendered = (out / 'report.md').read_text()
            self.assertIn('Knee (from `verdict.json`)', rendered)
            self.assertIn('12.50', rendered)

    def test_knee_determined_status_not_na(self):
        """A v5-shaped verdict must render 'determined', not 'N/A'.

        The other trial could not find a knee (available false, reason set),
        but N/A means "not measured" and must not hide the determined knee.
        """
        with tempfile.TemporaryDirectory() as temp:
            copied = Path(temp) / 'results'
            shutil.copytree(FIXTURES, copied)

            determined = copied / 'run-001' / 'verdict.json'
            document = json.loads(determined.read_text())
            document['knee'] = {
                'available': True, 'status': 'determined', 'rps': 5.537,
                'failure_rps': 2, 'plateau_seconds': 300, 'p95_ms': 470,
                'p99_ms': 496, 'five_xx_timeout_rate': 0,
                'dropped_fraction': 0, 'steps': 29, 'reason': None,
                'missing_signals': [],
            }
            determined.write_text(json.dumps(document) + '\n')

            unavailable = copied / 'run-002' / 'verdict.json'
            document = json.loads(unavailable.read_text())
            document['knee'] = {
                'available': False, 'status': 'N/A', 'rps': None,
                'plateau_seconds': 300, 'p95_ms': None,
                'reason': 'no sustained 300s plateau met every mandatory SLO gate',
                'missing_signals': [],
            }
            unavailable.write_text(json.dumps(document) + '\n')

            result = build(copied)
            status = metric(result, 'A', 'Aggregate', 'knee_status')
            self.assertEqual(status['label'], 'determined')
            self.assertEqual(status['labels'], {'determined': 1, 'N/A': 1})
            self.assertEqual(metric(result, 'A', 'Aggregate', 'knee_rps')['median'], 5.537)

            out = Path(temp) / 'report'
            self.assertEqual(report.main(['--results', str(copied), '--out', str(out)]), 0)
            rendered = (out / 'report.md').read_text()
            self.assertIn('Knee (from `verdict.json`)', rendered)
            section = rendered.split('Knee (from `verdict.json`)', 1)[1]
            knee_row = next(line for line in section.splitlines()
                            if line.startswith('| cartwright | A | knee |'))
            self.assertTrue(knee_row.rstrip().endswith('| determined |'), knee_row)

    def test_knee_absent_is_na(self):
        result = build()
        self.assertIsNone(metric(result, 'A', 'Aggregate', 'knee_rps')['median'])
        self.assertIsNone(metric(result, 'A', 'Aggregate', 'knee_status').get('label'))


if __name__ == '__main__':
    unittest.main(verbosity=2)

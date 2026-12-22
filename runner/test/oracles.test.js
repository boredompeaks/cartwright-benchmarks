'use strict';

/**
 * Oracle SQL contract tests (runner/sql/commerce-oracles.sql + adapter
 * mappings). Static/dialect checks only: no database or stack is started.
 *
 * Focus:
 *   - both dialects render every block, with compatibility views inlined as
 *     CTEs (no TEMPORARY TABLE reopen / ERROR 1137);
 *   - MySQL blockers documented in WooCommerce PARITY are fixed:
 *     pending_payments_older_than_bound single CTE reference, payment_state_census
 *     ONLY_FULL_GROUP_BY-safe grouping;
 *   - payment_event_applied_twice matches the documented definition (one
 *     gateway payment id attached to several APPLIED captures);
 *   - pending-payment "attempted" evidence includes paid_at/gateway id/payment
 *     row; age-bound oracles are run-window scoped;
 *   - every core oracle always returns its named metric row;
 *   - adapter mappings stay honest (unsupported keys never half-mapped,
 *     Woo payment_created_at unsupported).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const bench = require('../lib/bench');
const {
  parseOracleSqlFile,
  loadOracleConfig,
  renderOracleBlock,
  renderOracleViews,
  injectOracleViews,
  formatRunStartedAt,
  normalizeDialect,
} = require('../collect');

const SQL_FILE = path.join(bench.REPO_ROOT, 'runner', 'sql', 'commerce-oracles.sql');
const SQL_TEXT = fs.readFileSync(SQL_FILE, 'utf8');
const DEFS = parseOracleSqlFile(SQL_TEXT);
const MATRIX = bench.loadYamlTolerant(path.join(bench.REPO_ROOT, 'matrix.yaml')).data;
const CORE = DEFS.filter((def) => !def.aux);
const RUN_START_PG = '2026-01-02T03:04:05.000Z';
const RUN_START_MYSQL = formatRunStartedAt(RUN_START_PG, 'mysql');

function stripSqlComments(sql) {
  return String(sql)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*--.*$/gm, ' ');
}

/** Lightweight balance check; ignores strings and comments. */
function assertBalancedSql(sql, label) {
  const text = String(sql);
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      if (ch === '\\' && quote !== '`') { i += 1; continue; }
      if (ch === quote) {
        if (next === quote) { i += 1; continue; }
        quote = null;
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/') {
      if (next === '*') {
        i += 2;
        while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
        i += 1;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') depth += 1;
    if (ch === ')') {
      depth -= 1;
      assert.ok(depth >= 0, `${label}: unbalanced parentheses`);
    }
  }
  assert.equal(quote, null, `${label}: unterminated quote`);
  assert.equal(depth, 0, `${label}: unbalanced parentheses`);
}

function renderFor(platform, def, { dialect = null, withRunStart = true } = {}) {
  const config = loadOracleConfig(MATRIX, platform);
  assert.ok(config, `${platform} config exists`);
  const useDialect = dialect || config.dialect;
  const mapping = { ...config.mapping };
  if (withRunStart) {
    mapping.run_started_at = useDialect === 'mysql' ? RUN_START_MYSQL : RUN_START_PG;
  }
  return {
    config,
    dialect: useDialect,
    mapping,
    rendered: renderOracleBlock(def, {
      dialect: useDialect, mapping, unsupported: config.unsupported,
    }),
  };
}

test('sql file splits into named oracle blocks with unique names', () => {
  assert.ok(DEFS.length >= 8);
  const names = DEFS.map((def) => def.name);
  assert.equal(new Set(names).size, names.length);
  for (const name of [
    'paid_without_capture',
    'refund_exceeding_capture',
    'negative_net_paid',
    'terminal_state_regressed',
    'payment_event_applied_twice',
    'captured_not_received_open_beyond_bound',
    'pending_payments_older_than_bound',
    'payment_state_census',
  ]) {
    assert.ok(names.includes(name), `${name} block exists`);
  }
  assert.deepEqual(CORE.map((def) => def.name), [
    'paid_without_capture',
    'refund_exceeding_capture',
    'negative_net_paid',
    'terminal_state_regressed',
    'payment_event_applied_twice',
    'captured_not_received_open_beyond_bound',
    'pending_payments_older_than_bound',
  ]);
  const pending = DEFS.find((def) => def.name === 'pending_payments_older_than_bound');
  assert.ok(pending.dialects.postgres && pending.dialects.mysql);
  for (const dialect of ['postgres', 'mysql']) {
    assertBalancedSql(pending.dialects[dialect], `pending ${dialect}`);
  }
});

test('every core oracle renders for Saleor and WooCommerce with no placeholders or temp tables', () => {
  for (const platform of ['saleor', 'woocommerce']) {
    const { config, dialect, mapping } = renderFor(platform, CORE[0]);
    const viewCtes = renderOracleViews(config.views, {
      dialect, mapping, unsupported: config.unsupported,
    });
    assert.ok(viewCtes.length > 0, `${platform} has compatibility views`);
    for (const def of DEFS) {
      const rendered = renderFor(platform, def).rendered;
      if (rendered.status === 'N/A') {
        assert.ok(typeof rendered.reason === 'string' && rendered.reason.length > 5,
          `${platform}.${def.name} N/A has a reason`);
        continue;
      }
      assert.equal(rendered.status, 'ok', `${platform}.${def.name}: ${rendered.reason || ''}`);
      assert.doesNotMatch(rendered.sql, /\{\{[A-Za-z_]/);
      const executable = stripSqlComments(rendered.sql);
      assert.equal(/\bTEMPORARY\s+TABLE\b/i.test(executable), false,
        `${platform}.${def.name} must not create/reopen a TEMPORARY TABLE`);
      assertBalancedSql(rendered.sql, `${platform}.${def.name}`);
      const withViews = injectOracleViews(viewCtes, rendered.sql);
      assert.match(withViews, /^WITH /, `${platform}.${def.name} chains view CTEs`);
      assertBalancedSql(withViews, `${platform}.${def.name} with views`);
    }
  }
});

test('oracle coverage matches the honest declared N/As', () => {
  const coverage = {};
  for (const platform of ['cartwright', 'saleor', 'medusa', 'woocommerce']) {
    const config = loadOracleConfig(MATRIX, platform);
    assert.ok(config, `${platform} oracle config`);
    coverage[platform] = {};
    for (const def of CORE) {
      const rendered = renderFor(platform, def).rendered;
      coverage[platform][def.name] = rendered.status;
    }
  }
  // Medusa has no honest gateway id.
  assert.equal(coverage.medusa.payment_event_applied_twice, 'N/A');
  assert.equal(coverage.woocommerce.terminal_state_regressed, 'ok');
  assert.equal(coverage.woocommerce.payment_event_applied_twice, 'ok');
  assert.equal(coverage.woocommerce.pending_payments_older_than_bound, 'ok');
});

test('MySQL pending_payments_older_than_bound references its CTE once via labels', () => {
  const pending = DEFS.find((def) => def.name === 'pending_payments_older_than_bound');
  const mysqlSql = pending.dialects.mysql;
  const executable = stripSqlComments(mysqlSql);

  // The old shape referenced `pending` in four UNION branches; MySQL's
  // temporary-table reopen (ERROR 1137) and expression grouping are avoided.
  const pendingRefs = [...executable.matchAll(/\b(?:FROM|JOIN)\s+pending\b/gi)];
  assert.equal(pendingRefs.length, 1, 'pending CTE is referenced exactly once');
  assert.match(executable, /pending_labels AS/);
  assert.match(executable, /GROUP BY l\.metric, l\.status/);
  assert.match(executable, /COUNT\(p\.order_id\)/);
  assert.doesNotMatch(executable, /FROM pending WHERE in_window AND attempted/);
  assert.doesNotMatch(executable, /CREATE\s+TEMPORARY/i);

  // All four named rows are still emitted by the label join.
  for (const metric of [
    'oracle.pending_payments_older_than_bound',
    'oracle_class.warning.no_token.stale_pending_payments',
    'oracle_class.warning.no_token.historical_backlog_attempted_pending_payments',
    'oracle_class.warning.no_token.historical_backlog_stale_pending_payments',
  ]) {
    assert.ok(mysqlSql.includes(metric), `mysql pending emits ${metric}`);
  }

  // Postgres keeps the per-branch form (covered by runner/collect tests).
  const pgSql = pending.dialects.postgres;
  assert.match(pgSql, /FROM pending WHERE in_window AND attempted/);
  assert.equal(RUN_START_PG.match(/\d{4}-\d{2}-\d{2}/) !== null, true);
});

test('pending payment "attempted" evidence includes paid_at, gateway id and payment rows', () => {
  const pending = DEFS.find((def) => def.name === 'pending_payments_older_than_bound');
  for (const key of [
    'order_paid_at', 'order_gateway_payment_id', 'payments_table',
    'payment_order_id', 'run_started_at', 'pending_payment_max_age',
  ]) {
    assert.ok(pending.requires.includes(key), `pending requires ${key}`);
  }
  for (const dialect of ['postgres', 'mysql']) {
    const body = pending.dialects[dialect];
    assert.match(body, /\{\{order_paid_at\}\} IS NOT NULL/);
    assert.match(body, /\{\{order_gateway_payment_id\}\}[^\n]*<> ''/);
    assert.match(body, /EXISTS \(\s*SELECT 1 FROM \{\{payments_table\}\}/);
    assert.match(body, /run_started_at/);
  }
  // Rendering fills the run window and MySQL interval dialect separately.
  const wordpress = renderFor('woocommerce', pending);
  assert.equal(wordpress.rendered.status, 'ok');
  assert.match(wordpress.rendered.sql, /'2026-01-02 03:04:05'/);
  assert.match(wordpress.rendered.sql, /INTERVAL 2 HOUR/);
  const missingStart = renderFor('woocommerce', pending, { withRunStart: false });
  assert.equal(missingStart.rendered.status, 'N/A');
  assert.match(missingStart.rendered.reason, /run_started_at/);
});

test('MySQL payment_state_census is ONLY_FULL_GROUP_BY-safe', () => {
  const census = DEFS.find((def) => def.name === 'payment_state_census');
  const mysqlBody = census.dialects.mysql;
  const executable = stripSqlComments(mysqlBody);
  assert.match(executable, /CONCAT\('payment_state\.', s\.state\) AS metric/);
  assert.match(executable, /GROUP BY s\.state/);
  assert.match(executable, /\) AS s/);
  assert.equal(/GROUP BY COALESCE/.test(executable), false);
  assert.doesNotMatch(executable, /\bAS\s+state\s*,\s*COUNT\(\*\).*GROUP BY\s+state\b/i);
  // Every selected non-aggregate expression is the grouped s.state column.
  const selectLine = executable.split(/\n/).find((line) => /CONCAT\('payment_state/.test(line));
  assert.ok(selectLine && selectLine.includes('s.state'));
});

test('MySQL captured_not_received_open_beyond_bound also uses a single CTE join', () => {
  const def = DEFS.find((item) => item.name === 'captured_not_received_open_beyond_bound');
  const executable = stripSqlComments(def.dialects.mysql);
  assert.equal([...executable.matchAll(/\b(?:FROM|JOIN)\s+open_captured\b/gi)].length, 1);
  assert.match(executable, /open_labels AS/);
  assert.ok(executable.includes('oracle.captured_not_received_open_beyond_bound'));
  assert.ok(executable.includes('oracle_class.warning.no_token.historical_backlog_captured_not_received'));
  // Run-window scoping is explicit, not all-time.
  const woo = renderFor('woocommerce', def);
  assert.equal(woo.rendered.status, 'ok');
  assert.match(woo.rendered.sql, /o\.[`"]created_at[`"] >= '2026-01-02 03:04:05'/);
  assert.match(woo.rendered.sql, /'oracle_class\.warning\.no_token\.historical_backlog_captured_not_received'/);
});

test('payment_event_applied_twice matches its documented gateway/outcome definition', () => {
  const def = DEFS.find((item) => item.name === 'payment_event_applied_twice');
  for (const key of [
    'payments_table', 'payment_gateway_id', 'payment_event_type',
    'payment_outcome', 'capture_event_pattern', 'applied_outcome',
  ]) {
    assert.ok(def.requires.includes(key), `payment_event_applied_twice requires ${key}`);
  }
  assert.equal(def.requires.includes('payment_amount'), false,
    'row multiplicity by amount is not the definition');
  for (const dialect of ['postgres', 'mysql']) {
    const sql = def.dialects[dialect];
    assert.match(sql, /payment_gateway_id/);
    assert.match(sql, /payment_outcome/);
    assert.match(sql, /LIKE \{\{capture_event_pattern\}\}/);
    assert.match(sql, /'{{applied_outcome}}'/);
    assert.match(sql, /GROUP BY p\.\{\{payment_gateway_id\}\}/);
    assert.match(sql, /HAVING (?:count|COUNT)\(\*\) > 1/);
    assert.match(sql, /'oracle\.payment_event_applied_twice' AS metric/);
    assert.equal(/payment_amount/.test(sql), false);
    assert.equal(/GROUP BY p\.\{\{payment_order_id\}\}/.test(sql), false);
  }
  const vip = renderFor('woocommerce', def, { dialect: 'mysql' });
  assert.equal(vip.rendered.status, 'ok');
  assert.match(vip.rendered.sql, /`event_type` LIKE '%capture%'/);
  assert.match(vip.rendered.sql, /`outcome` = 'applied'/);
  assert.match(vip.rendered.sql, /`gateway_id`/);
});

test('WooCommerce mapping stays honest', () => {
  // WooCommerce
  const woo = loadOracleConfig(MATRIX, 'woocommerce');
  assert.equal(woo.dialect, 'mysql');
  assert.equal(woo.mapping.order_paid_at, 'paid_at');
  assert.ok(woo.unsupported.payment_created_at, 'payment_created_at stays unsupported');
  assert.match(woo.unsupported.payment_created_at, /order field|paid_at|timestamp/i);
  assert.ok(woo.unsupported.payment_created_at.length > 40);
  assert.equal(woo.mapping.payment_created_at, undefined, 'unsupported key is not mapped');
  for (const key of Object.keys(woo.mapping)) {
    assert.equal(woo.unsupported[key], undefined, `${key} mapped and unsupported`);
  }
  const wooOrders = woo.views.find((view) => view.name === 'bench_orders');
  assert.match(wooOrders.sql, /st\.date_paid/);
  assert.match(wooOrders.sql, /_date_paid/);
  const statusEvents = woo.views.find((view) => view.name === 'bench_status_events');
  assert.match(statusEvents.sql, /WHEN 'completed' THEN 'wc-completed'/);
  assert.match(statusEvents.sql, /WHEN 'cancelled' THEN 'wc-cancelled'/);
  assert.match(woo.mapping.terminal_order_statuses, /'wc-completed'/);
  assert.match(woo.mapping.terminal_order_statuses, /'wc-cancelled'/);
  assert.equal(/'Cancelled'/.test(woo.mapping.terminal_order_statuses), false,
    'terminal statuses use the same wc-* codes as the order status view');
  // Views injected as CTEs never leave placeholders and stay balanced.
  const viewCtes = renderOracleViews(woo.views, {
    dialect: 'mysql', mapping: woo.mapping, unsupported: woo.unsupported,
  });
  assert.match(viewCtes, /`bench_orders` AS/);
  assert.match(viewCtes, /`bench_status_events` AS/);
  assertBalancedSql(`WITH ${viewCtes} SELECT 1`, 'woo view CTEs');
});

test('every core oracle emits a named metric row even at zero', () => {
  for (const platform of ['saleor', 'woocommerce']) {
    for (const def of CORE) {
      const rendered = renderFor(platform, def).rendered;
      if (rendered.status === 'N/A') continue;
      assert.equal(rendered.status, 'ok');
      // A zero-row count is still one row because every block selects from an
      // aggregate/count expression or a label list, never a bare table scan.
      assert.match(rendered.sql, new RegExp(`'oracle\\.${def.name}'`),
        `${platform}.${def.name} names its metric row`);
      assert.match(rendered.sql, /count\(/i, `${platform}.${def.name} counts rows`);
    }
  }
  // Warning/classification rows are named too.
  const pending = DEFS.find((def) => def.name === 'pending_payments_older_than_bound');
  const pg = renderFor('woocommerce', pending, { dialect: 'postgres' }).rendered;
  assert.match(pg.sql, /oracle_class\.warning\.no_token\.stale_pending_payments/);
  assert.match(pg.sql, /historical_backlog_attempted_pending_payments/);
  assert.match(pg.sql, /historical_backlog_stale_pending_payments/);
  const captured = DEFS.find((def) => def.name === 'captured_not_received_open_beyond_bound');
  const capPg = renderFor('woocommerce', captured, { dialect: 'postgres' }).rendered;
  assert.match(capPg.sql, /'oracle\.captured_not_received_open_beyond_bound' AS metric/);
  assert.match(capPg.sql, /historical_backlog_captured_not_received/);
});

test('dialect normalization and identifier quoting keep rendering per dialect', () => {
  assert.equal(normalizeDialect('mysql'), 'mysql');
  assert.equal(normalizeDialect('postgresql'), 'postgres');
  const def = {
    name: 'x',
    requires: ['orders_table', 'order_id'],
    identifiers: ['orders_table', 'order_id'],
    dialects: {
      postgres: 'SELECT {{order_id}} FROM {{orders_table}};',
      mysql: 'SELECT {{order_id}} FROM {{orders_table}};',
    },
  };
  const renderedPg = renderOracleBlock(def, {
    dialect: 'postgres', mapping: { orders_table: 'bench_orders', order_id: 'id' },
  });
  const renderedMy = renderOracleBlock(def, {
    dialect: 'mysql', mapping: { orders_table: 'bench_orders', order_id: 'id' },
  });
  assert.equal(renderedPg.sql, 'SELECT "id" FROM "bench_orders";');
  assert.equal(renderedMy.sql, 'SELECT `id` FROM `bench_orders`;');
  assert.equal(renderOracleBlock(def, {
    dialect: 'mysql', mapping: { orders_table: 'x; drop', order_id: 'id' },
  }).status, 'error');
});

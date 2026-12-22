-- Deterministic cleanup of NON-SEED payment state before a snapshot is taken
-- and after a snapshot is restored.
--
-- Seeded historical orders are identified by their canonical external
-- reference ORD-2024-XXXXXXXX. Anything else (a smoke checkout/pay run, a
-- diagnostic order) is stray state and is removed. Payment rows belonging to
-- seeded orders are NEVER deleted and their charge status is NEVER reset, so
-- canonical payment evidence survives this cleanup.
BEGIN;

CREATE TEMP TABLE bench_stray_orders ON COMMIT DROP AS
SELECT id
  FROM order_order
 WHERE external_reference IS NULL
    OR external_reference NOT LIKE 'ORD-2024-%';

CREATE TEMP TABLE bench_stray_payments ON COMMIT DROP AS
SELECT id
  FROM payment_payment
 WHERE order_id IN (SELECT id FROM bench_stray_orders);

-- Saleor 3.23 transaction items link to the order directly (there is no
-- payment_id column anymore); delete their events first.
DELETE FROM payment_transactionevent
 WHERE transaction_id IN (
       SELECT id FROM payment_transactionitem
        WHERE order_id IN (SELECT id FROM bench_stray_orders)
 );

DELETE FROM payment_transactionitem
 WHERE order_id IN (SELECT id FROM bench_stray_orders);

DELETE FROM payment_payment
 WHERE id IN (SELECT id FROM bench_stray_payments);

-- Only non-seed orders are returned to the seeded 'none' state.
UPDATE order_order
   SET charge_status = 'none'
 WHERE charge_status <> 'none'
   AND (external_reference IS NULL OR external_reference NOT LIKE 'ORD-2024-%');

COMMIT;

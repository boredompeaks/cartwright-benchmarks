-- EverShop: the seven checks, same keys as every engine. Every value must be 0 (info_* excepted).
-- EverShop keeps one stock number per product (product_inventory.qty); its trigger takes an order's units off it when
-- checkout makes the order (paid or not), and cancelOrder gives them back. There is no stock ledger, so the seed records
-- bench_stock_baseline (qty and updated_at per product, in the snapshot): a product the admin never edited during the run
-- must hold its baseline minus the units of the run's orders that are not cancelled. Live orders are those not imported
-- (imported ones are numbered HIST-...). Paid = placed (EverShop sets placed_at when the payment is recorded).
with live as (select o.* from "order" o where o.order_number not like 'HIST-%'),
units as (select i.product_id, sum(i.qty) filter (where o.status <> 'canceled') held,
            sum(i.qty) filter (where o.status <> 'canceled' and o.placed_at is not null) paid
          from order_item i join live o on o.order_id = i.order_item_order_id group by 1),
stock as (select b.product_id, b.qty base, p.updated_at = b.updated_at untouched, inv.qty now, coalesce(u.held,0) held, coalesce(u.paid,0) paid
          from bench_stock_baseline b join product p on p.product_id = b.product_id
          join product_inventory inv on inv.product_inventory_product_id = b.product_id left join units u on u.product_id = b.product_id
          where inv.manage_stock)
select json_build_object(
 'negative_stock_rows',(select count(*) from product_inventory where manage_stock and qty < 0),
 -- paid units beyond the stock there was; for a product the admin re-stocked mid-run, the units below zero now
 'oversold_units',(select coalesce(sum(case when untouched then greatest(0, paid - base) else greatest(0, -now) end),0) from stock),
 'duplicate_captures',(select count(*) from (select transaction_id from payment_transaction where transaction_type='online' group by 1 having count(*)>1) x)
   + (select count(*) from (select payment_transaction_order_id from payment_transaction where transaction_type='online' group by 1 having count(*)>1) y),
 'coupon_overburns',(select count(*) from coupon c where c.max_uses_time_per_coupon is not null and c.max_uses_time_per_coupon <
      (select count(*) from "order" o where o.coupon = c.coupon and o.placed_at is not null and o.status <> 'canceled')),
 -- stock still held by an unpaid order that nothing will release (EverShop cancels abandoned orders only for Stripe)
 'orphan_reservations',(select count(*) from live where placed_at is null and status <> 'canceled' and created_at < now() - interval '30 minutes'),
 'ledger_mismatch_rows',(select count(*) from stock where untouched and now <> base - held),
 'duplicate_orders_per_cart',(select count(*) from (select cart_id from live group by 1 having count(*)>1) z),
 'info_orders_total',(select count(*) from live),
 'info_paid_orders',(select count(*) from live where placed_at is not null),
 'info_orders_waiting_for_payment',(select count(*) from live where placed_at is null and status <> 'canceled'),
 'info_units_held_by_unpaid_orders',(select coalesce(sum(held - paid),0) from stock));

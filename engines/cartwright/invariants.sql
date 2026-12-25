-- Cartwright (PostgreSQL): the seven checks, same keys as every engine. Every value must be 0 (info_* excepted).
-- Cartwright keeps a stock ledger: every change of a variant's stock is a products_stockmovement row (opening stock from
-- the seed, -n "sale" when a paid order commits its units, admin corrections), so stock = the sum of its movements.
-- During checkout it holds units in products_stockreservation. A capture it cannot fill (no stock, coupon used up) is
-- held for refund (held_for_refund_at), not sold. Live orders are those not imported (imported ones are HIST-).
with live as (select * from orders_order where coalesce(order_number,'') not like 'HIST-%'),
sold as (select * from live where payment_status in ('captured','partially_refunded') and held_for_refund_at is null),
units as (select i.order_id, i.variant_id, sum(i.quantity) qty from orders_orderitem i join sold o on o.id=i.order_id group by 1,2),
moved as (select order_id, variant_id, -sum(delta) qty from products_stockmovement where reason='sale' and order_id is not null group by 1,2)
select json_build_object(
 'negative_stock_rows',(select count(*) from products_productvariant where stock < 0),
 -- units of paid orders that no sale took from stock (sold without stock), and units a sale took past zero
 'oversold_units',(select coalesce(sum(greatest(0, u.qty - coalesce(m.qty,0))),0) from units u left join moved m using (order_id, variant_id)),
 -- one payment applied twice to an order, a sale committed twice, or one gateway payment on two orders
 'duplicate_captures',(select count(*) from (select order_id from orders_paymentevent where event_type='payment.captured' and outcome='applied'
      and order_id is not null group by order_id, gateway_payment_id having count(*)>1) a)
   + (select count(*) from moved m join units u using (order_id, variant_id) where m.qty > u.qty)
   + (select count(*) from (select razorpay_payment_id from sold where razorpay_payment_id is not null group by 1 having count(*)>1) b),
 'coupon_overburns',(select count(*) from orders_coupon c where c.usage_limit is not null
      and (select count(*) from sold o where o.coupon_id=c.id) > c.usage_limit),
 -- units still held for an order that is paid, cancelled or gone, or a hold long past its expiry
 'orphan_reservations',(select count(*) from products_stockreservation r left join orders_order o on o.id=r.order_id where r.status='active'
      and (r.expires_at < now() - interval '30 minutes' or (r.order_id is not null and (o.id is null or o.status='cancelled' or o.payment_status in ('captured','refunded'))))),
 'ledger_mismatch_rows',(select count(*) from products_productvariant v
      where v.stock <> (select coalesce(sum(delta),0) from products_stockmovement m where m.variant_id=v.id)),
 -- the same shopper paying the same total twice within a minute
 'duplicate_orders_per_cart',(select count(*) from sold a join sold b on b.id > a.id and coalesce(b.user_id::text, b.guest_email) = coalesce(a.user_id::text, a.guest_email)
      and b.total_amount = a.total_amount and abs(extract(epoch from b.created_at - a.created_at)) <= 60),
 'info_orders_total',(select count(*) from live),
 'info_paid_orders',(select count(*) from sold),
 'info_held_for_refund',(select count(*) from live where held_for_refund_at is not null),
 'info_orders_waiting_for_payment',(select count(*) from live where payment_status='pending'));

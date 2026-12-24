-- Saleor: the seven checks, same keys as every engine. Every value must be 0 (info_* excepted).
select json_build_object(
 'negative_stock_rows',(select count(*) from warehouse_stock where quantity<0 or quantity_allocated<0),
 'oversold_units',(select coalesce(sum(greatest(0, quantity_allocated-quantity)),0) from warehouse_stock),
 'duplicate_captures',(select count(*) from (select psp_reference from payment_transactionitem where psp_reference is not null and charged_value>0 group by psp_reference having count(*)>1) x)
   + (select count(*) from order_order o where (select coalesce(sum(charged_value),0) from payment_transactionitem t where t.order_id=o.id) > o.total_gross_amount + 0.01),
 'coupon_overburns',(select count(*) from discount_vouchercode c join discount_voucher v on v.id=c.voucher_id where v.usage_limit is not null and c.used>v.usage_limit),
 'orphan_reservations',(select count(*) from warehouse_reservation where reserved_until < now() - interval '60 seconds')
   + (select count(*) from warehouse_allocation a join order_orderline l on l.id=a.order_line_id join order_order o on o.id=l.order_id where o.status in ('canceled','expired') and a.quantity_allocated>0),
 'ledger_mismatch_rows',(select count(*) from warehouse_stock s where s.quantity_allocated <> coalesce((select sum(a.quantity_allocated) from warehouse_allocation a where a.stock_id=s.id),0)),
 'duplicate_orders_per_cart',(select count(*) from (select checkout_token from order_order where checkout_token is not null and checkout_token<>'' group by checkout_token having count(*)>1) x),
 'info_orders_total',(select count(*) from order_order),
 'info_charged_transactions',(select count(*) from payment_transactionitem where charged_value>0),
 'info_checkouts_charged_not_ordered',(select count(*) from payment_transactionitem where checkout_id is not null and order_id is null and charged_value>0));

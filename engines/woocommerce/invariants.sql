-- WooCommerce (HPOS tables): the seven checks, same keys as every engine. Every value must be 0 (info_* excepted).
-- WooCommerce keeps one stock number per variation (postmeta _stock); it takes an order's units when the order is paid
-- (payment_complete, which records order_stock_reduced) and gives them back when a paid order is cancelled. During checkout
-- it holds stock in wc_reserved_stock. There is no ledger, so the seed records bench_stock_baseline (stock and modified
-- time per variation, in the snapshot): a variation the admin never edited during the run must hold its baseline minus the
-- units of the run's orders whose stock was taken. Live orders are those not imported (imported ones carry hist- ids).
with live as (select o.*, d.order_stock_reduced, d.cart_hash from wp_wc_orders o join wp_wc_order_operational_data d on d.order_id=o.id
              where o.type='shop_order' and coalesce(o.transaction_id,'') not like 'hist-%'),
olines as (select cast(vm.meta_value as unsigned) variation, cast(qm.meta_value as signed) qty, l.status, l.order_stock_reduced
          from live l join wp_woocommerce_order_items i on i.order_id=l.id and i.order_item_type='line_item'
          join wp_woocommerce_order_itemmeta vm on vm.order_item_id=i.order_item_id and vm.meta_key='_variation_id'
          join wp_woocommerce_order_itemmeta qm on qm.order_item_id=i.order_item_id and qm.meta_key='_qty'),
units as (select variation, sum(case when order_stock_reduced=1 then qty else 0 end) held,
            sum(case when status in ('wc-processing','wc-completed') then qty else 0 end) paid from olines group by variation),
stock as (select b.product_id, b.qty base, p.post_modified_gmt = b.modified untouched, cast(s.meta_value as signed) now,
            coalesce(u.held,0) held, coalesce(u.paid,0) paid
          from bench_stock_baseline b join wp_posts p on p.ID=b.product_id join wp_postmeta s on s.post_id=b.product_id and s.meta_key='_stock'
          left join units u on u.variation=b.product_id)
select json_object(
 'negative_stock_rows',(select count(*) from wp_postmeta s join wp_postmeta m on m.post_id=s.post_id and m.meta_key='_manage_stock' and m.meta_value='yes'
      where s.meta_key='_stock' and cast(s.meta_value as signed) < 0),
 -- paid units beyond the stock there was; for a variation the admin re-stocked mid-run, the units below zero now
 'oversold_units',(select coalesce(sum(case when untouched then greatest(0, paid - base) else greatest(0, -now) end),0) from stock),
 'duplicate_captures',(select count(*) from (select order_id from wp_wc_orders_meta where meta_key='_bench_capture' group by order_id having count(*)>1) x)
   + (select count(*) from (select transaction_id from live where transaction_id<>'' group by transaction_id having count(*)>1) y),
 'coupon_overburns',(select count(*) from wp_posts c join wp_postmeta ul on ul.post_id=c.ID and ul.meta_key='usage_limit' and cast(ul.meta_value as unsigned)>0
      where c.post_type='shop_coupon' and cast(ul.meta_value as unsigned) <
        (select count(distinct o.id) from wp_wc_orders o join wp_woocommerce_order_items ci on ci.order_id=o.id and ci.order_item_type='coupon'
         where lower(ci.order_item_name)=lower(c.post_title) and o.status in ('wc-processing','wc-completed'))),
 -- stock still held for a checkout that is paid, cancelled or long expired (WooCommerce should have released it)
 'orphan_reservations',(select count(*) from wp_wc_reserved_stock r left join wp_wc_orders o on o.id=r.order_id
      where o.id is null or o.status in ('wc-processing','wc-completed','wc-cancelled') or r.expires < utc_timestamp() - interval 30 minute),
 'ledger_mismatch_rows',(select count(*) from stock where untouched and now <> base - held),
 -- the same cart (cart hash) paid twice by the same shopper within a minute
 'duplicate_orders_per_cart',(select count(*) from (select a.id from live a join live b on b.cart_hash=a.cart_hash and b.billing_email=a.billing_email
      and b.id>a.id and abs(timestampdiff(second, a.date_created_gmt, b.date_created_gmt)) <= 60
      where a.status in ('wc-processing','wc-completed') and b.status in ('wc-processing','wc-completed') and a.cart_hash<>'') d),
 'info_orders_total',(select count(*) from live where status<>'wc-checkout-draft'),
 'info_paid_orders',(select count(*) from live where status in ('wc-processing','wc-completed')),
 'info_orders_waiting_for_payment',(select count(*) from live where status='wc-pending'),
 'info_checkout_drafts',(select count(*) from live where status='wc-checkout-draft'));

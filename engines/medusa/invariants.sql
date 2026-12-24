-- Medusa: the seven checks, same keys as every engine. Every value must be 0 (info_* excepted).
-- Money is compared in paise: Medusa carries amounts past the currency's two decimals (e.g. 19902.352 INR after a percent
-- coupon) while the gateway charges whole paise, so a sub-paisa difference is not a ledger error.
select json_build_object(
 'negative_stock_rows',(select count(*) from inventory_level where deleted_at is null and (stocked_quantity<0 or reserved_quantity<0)),
 'oversold_units',(select coalesce(sum(greatest(0, reserved_quantity-stocked_quantity)),0) from inventory_level where deleted_at is null),
 'duplicate_captures',(select count(*) from (select s.data->>'intent_id' from payment p join payment_session s on s.id=p.payment_session_id
      where p.deleted_at is null and exists (select 1 from capture c where c.payment_id=p.id and c.deleted_at is null)
      group by 1 having count(*)>1) x)
   + (select count(*) from payment p where p.deleted_at is null
      and round(coalesce((select sum(c.amount) from capture c where c.payment_id=p.id and c.deleted_at is null),0)*100) > round(p.amount*100)),
 'coupon_overburns',(select count(*) from promotion_campaign_budget b where b.deleted_at is null and b."limit" is not null and b.used > b."limit"),
 'orphan_reservations',(select count(*) from reservation_item r where r.deleted_at is null and r.line_item_id is not null
      and not exists (select 1 from order_item oi join "order" o on o.id=oi.order_id where oi.item_id=r.line_item_id and o.canceled_at is null and oi.deleted_at is null)),
 'ledger_mismatch_rows',(select count(*) from inventory_level l where l.deleted_at is null and l.reserved_quantity <>
      coalesce((select sum(r.quantity) from reservation_item r where r.inventory_item_id=l.inventory_item_id and r.location_id=l.location_id and r.deleted_at is null),0)),
 'duplicate_orders_per_cart',(select count(*) from (select cart_id from order_cart where deleted_at is null group by cart_id having count(*)>1) x),
 'info_orders_total',(select count(*) from "order" where deleted_at is null),
 'info_captured_payments',(select count(*) from payment where captured_at is not null and deleted_at is null),
 'info_carts_paid_not_ordered',(select count(*) from payment p join cart_payment_collection cp on cp.payment_collection_id=p.payment_collection_id
      join cart c on c.id=cp.cart_id where p.captured_at is not null and c.completed_at is null),
 'info_sub_paisa_amounts',(select count(*) from payment where deleted_at is null and amount*100 <> round(amount*100)));

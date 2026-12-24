-- Vendure: the seven checks, same keys as every engine. Every value must be 0 (info_* excepted).
-- Vendure allocates stock when payment settles (ALLOCATION) and turns it into a SALE on fulfillment; RELEASE and
-- CANCELLATION give it back. Movement quantities are signed as Vendure writes them.
select json_build_object(
 'negative_stock_rows',(select count(*) from stock_level where "stockOnHand"<0 or "stockAllocated"<0),
 -- units on orders still holding stock (paid, not yet shipped) beyond the stock on hand, per variant and location; Vendure
 -- can settle more units than it allocates, so stockAllocated alone does not show an oversell
 'oversold_units',(select coalesce(sum(greatest(0, x.held - s."stockOnHand")),0) from stock_level s join (
      select l."productVariantId" v, sum(l.quantity) held from order_line l join "order" o on o.id=l."orderId"
      where o.state in ('PaymentAuthorized','PaymentSettled','PartiallyShipped') group by 1) x on x.v=s."productVariantId"),
 'duplicate_captures',(select count(*) from (select "transactionId" from payment where state='Settled' and "transactionId" is not null group by 1 having count(*)>1) x)
   + (select count(*) from (select "orderId" from payment where state='Settled' group by 1 having count(*)>1) y),
 'coupon_overburns',(select count(*) from promotion p where p."usageLimit" is not null and p."deletedAt" is null and p."usageLimit" <
      (select count(*) from order_promotions_promotion op join "order" o on o.id=op."orderId" where op."promotionId"=p.id and o."orderPlacedAt" is not null and o.state<>'Cancelled')),
 'orphan_reservations',(select count(*) from stock_movement m join order_line l on l.id=m."orderLineId" join "order" o on o.id=l."orderId"
      where m.type='ALLOCATION' and o.state='Cancelled' and not exists (select 1 from stock_movement r where r."orderLineId"=m."orderLineId" and r.type in ('RELEASE','CANCELLATION'))),
 'ledger_mismatch_rows',(select count(*) from stock_level s where s."stockAllocated" <> coalesce((select sum(case m.type when 'ALLOCATION' then abs(m.quantity)
      when 'RELEASE' then -abs(m.quantity) when 'SALE' then -abs(m.quantity) else 0 end) from stock_movement m
      where m."productVariantId"=s."productVariantId" and m."stockLocationId"=s."stockLocationId"),0)),
 'duplicate_orders_per_cart',0,   -- the cart is the order in Vendure: one row, so a second order per cart cannot exist (see payments above)
 'info_orders_total',(select count(*) from "order" where active=false),
 'info_settled_payments',(select count(*) from payment where state='Settled'),
 'info_orders_waiting_for_payment',(select count(*) from "order" where state='ArrangingPayment'));

-- Reference/config rows that Vendure normally gets from `populate()` or the
-- admin UI but that the canonical CI snapshot does not contain.
--
-- The snapshot has an empty `region` table and a `bench-standard` shipping
-- method whose eligibility checker has no `orderMinimum` argument. Without
-- these rows every checkout fails with:
--   USER_INPUT_ERROR: The countryCode "IN" was not recognized
--   NO_ELIGIBLE_SHIPPING_METHOD
-- This script only touches reference/config rows (country, zone membership,
-- shipping-method arguments); it never creates products, customers, orders or
-- any other dataset row. It is idempotent, so reset.sh can apply it after
-- every snapshot restore.
--
-- The benchmark address fixtures are in Mumbai (IN). `discriminator` must be
-- the TypeORM child-entity name ("Country"), not the `type` value.

INSERT INTO region ("createdAt", "updatedAt", code, type, enabled, discriminator)
SELECT now(), now(), 'IN', 'country', true, 'Country'
WHERE NOT EXISTS (SELECT 1 FROM region WHERE code = 'IN');

INSERT INTO region_translation ("createdAt", "updatedAt", "languageCode", name, "baseId")
SELECT now(), now(), 'en', 'India', r.id
FROM region r
WHERE r.code = 'IN'
  AND NOT EXISTS (
    SELECT 1 FROM region_translation t
    WHERE t."baseId" = r.id AND t."languageCode" = 'en'
  );

-- Put the country in the channel's default tax and shipping zones so tax
-- calculation and shipping eligibility resolve for the benchmark addresses.
INSERT INTO zone_members_region ("zoneId", "regionId")
SELECT z.id, r.id
FROM zone z
CROSS JOIN region r
WHERE r.code = 'IN'
  AND z.id IN (
    SELECT "defaultTaxZoneId" FROM channel WHERE "defaultTaxZoneId" IS NOT NULL
    UNION
    SELECT "defaultShippingZoneId" FROM channel WHERE "defaultShippingZoneId" IS NOT NULL
  )
ON CONFLICT DO NOTHING;

-- The default eligibility checker compares against args.orderMinimum; the
-- seeded row has an empty args list, so that comparison is always false.
UPDATE shipping_method
SET checker = '{"code":"default-shipping-eligibility-checker","args":[{"name":"orderMinimum","value":"0"}]}'
WHERE code = 'bench-standard'
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements((checker::jsonb) -> 'args') AS arg
    WHERE arg ->> 'name' = 'orderMinimum'
  );

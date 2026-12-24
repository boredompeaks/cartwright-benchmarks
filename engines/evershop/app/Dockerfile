# EverShop 2.4.0, the official image pinned by digest, plus the benchmark's payment extension, config and seed script.
# The production build (storefront and admin bundles) is made here, so a container only starts.
FROM evershop/evershop:2.4.0@sha256:385934128c115f0ea92df17f5d70998532208d4a94b9b6b28149af74b5b3f6b2
COPY config/ /app/config/
COPY extensions/ /app/extensions/
COPY bench/ /app/bench/
RUN npm run build

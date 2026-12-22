# Vendure benchmark application image.
#
# Build context: adapters/vendure (see compose.yml).
# The Vendure version is pinned twice (build arg + package.json) and this
# Dockerfile fails the build if they disagree, so a floating npm range can
# never change what the benchmark measured.
#
# No official Vendure application image was verified in this environment, so
# the app is built from the pinned npm packages. The payment plugin sources
# under adapters/vendure/payment/src are copied into src/payment at build time;
# they are not duplicated in the repository.

ARG NODE_IMAGE=node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a

FROM ${NODE_IMAGE} AS build
ARG VENDURE_VERSION=3.6.0
WORKDIR /app
COPY fixtures/vendure-app/package.json ./package.json
COPY fixtures/vendure-app/tsconfig.json ./tsconfig.json
RUN VENDURE_VERSION=${VENDURE_VERSION} node -e "const p=require('./package.json'); const want=process.env.VENDURE_VERSION||'3.6.0'; if (p.dependencies['@vendure/core']!==want) { console.error('VENDURE_VERSION '+want+' != package.json '+p.dependencies['@vendure/core']); process.exit(1); }"
RUN npm install --ignore-scripts --no-audit --no-fund
COPY fixtures/vendure-app/src ./src
COPY payment/src ./src/payment
RUN npx tsc -p tsconfig.json

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY fixtures/vendure-app/package.json ./package.json
RUN mkdir -p /app/assets
EXPOSE 3000
CMD ["node", "dist/index.js"]

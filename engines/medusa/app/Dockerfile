# Medusa 2.24.3 for the benchmark: exact dependency tree from package-lock.json, production build, `medusa start`
# from the build output as Medusa's deployment guide describes. The same image runs the server and the worker.
FROM node:22-bookworm-slim
ENV NODE_ENV=production npm_config_update_notifier=false
WORKDIR /app
COPY package.json package-lock.json ./
RUN NODE_ENV=development npm ci --no-audit --no-fund
COPY medusa-config.ts tsconfig.json ./
COPY src ./src
RUN npx medusa build && ln -s /app/node_modules .medusa/server/node_modules
WORKDIR /app/.medusa/server
CMD ["npx", "medusa", "start"]

FROM node:20-alpine

WORKDIR /app

COPY package.json ./
COPY server.js ./
COPY lib ./lib

ENV MOCK_GATEWAY_HOST=0.0.0.0 \
    MOCK_GATEWAY_PORT=9099

EXPOSE 9099

CMD ["node", "server.js"]

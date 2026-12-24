FROM node:22-alpine
WORKDIR /app
COPY package.json gateway.js ./
USER node
EXPOSE 9099
CMD ["node", "gateway.js"]

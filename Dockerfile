FROM node:22-slim
WORKDIR /app

COPY engine/package*.json engine/
RUN cd engine && npm ci

COPY engine engine
COPY web web
COPY demo demo

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    COOKIE_SECURE=1
VOLUME /data
EXPOSE 3000

WORKDIR /app/engine
CMD ["npx", "tsx", "src/server.ts"]

FROM node:22-bookworm-slim AS build
WORKDIR /app/zhibo-cloud
COPY zhibo-cloud/package.json zhibo-cloud/package-lock.json zhibo-cloud/.npmrc ./
RUN npm ci --no-fund --no-audit
COPY zhibo-cloud/web ./web
COPY zhibo-cloud/vite.config.js ./
RUN npm run build

FROM node:22-bookworm-slim AS runtime-deps
ENV NODE_ENV=production
WORKDIR /app/zhibo-cloud
COPY zhibo-cloud/package.json zhibo-cloud/package-lock.json zhibo-cloud/.npmrc ./
RUN npm ci --omit=dev --no-fund --no-audit && npm cache clean --force
RUN install -d -o node -g node -m 0700 /run/barrage-worker

# Egress relay uses only Node core modules and the Douyin host/IP policy.
FROM node:22-bookworm-slim AS barrage-egress
WORKDIR /app/zhibo-cloud
COPY zhibo-cloud/package.json ./
COPY zhibo-cloud/server/runtime/live-platforms.js zhibo-cloud/server/runtime/barrage-ipc.js ./server/runtime/
COPY zhibo-cloud/server/worker/egress*.js zhibo-cloud/server/worker/listen.js ./server/worker/
RUN install -d -o node -g node -m 0700 /run/barrage-egress
USER node
CMD ["node", "server/worker/egress-main.js"]

FROM runtime-deps AS barrage-worker
RUN install -d -o node -g node -m 0700 /run/barrage-egress
ARG APT_MIRROR=http://mirrors.aliyun.com
ARG PLAYWRIGHT_MIRROR=https://cdn.npmmirror.com/binaries/playwright
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_DOWNLOAD_HOST=${PLAYWRIGHT_MIRROR}
RUN set -eux; \
    for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
      [ -f "$f" ] || continue; \
      sed -i \
        -e "s|http://deb.debian.org/debian-security|${APT_MIRROR}/debian-security|g" \
        -e "s|http://deb.debian.org/debian|${APT_MIRROR}/debian|g" \
        -e "s|http://security.debian.org/debian-security|${APT_MIRROR}/debian-security|g" \
        -e "s|http://security.debian.org|${APT_MIRROR}/debian-security|g" "$f"; \
    done; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libdbus-1-3 \
      libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
      libpango-1.0-0 libcairo2 libasound2 libatspi2.0-0 libx11-6 libxcb1 libxext6; \
    rm -rf /var/lib/apt/lists/*; \
    npx playwright install chromium; \
    chmod -R 755 /ms-playwright

COPY zhibo-cloud/server/runtime/barrage-ipc.js zhibo-cloud/server/runtime/douyin-frame-decoder.js zhibo-cloud/server/runtime/live-platforms.js zhibo-cloud/server/runtime/public-web-collector.js zhibo-cloud/server/runtime/public-douyin-frame-collector.js ./server/runtime/
COPY zhibo-cloud/server/worker/collector.js zhibo-cloud/server/worker/main.js zhibo-cloud/server/worker/listen.js ./server/worker/
USER node
CMD ["node", "server/worker/main.js"]

FROM runtime-deps AS web
ARG APT_MIRROR=http://mirrors.aliyun.com
RUN sed -i "s|http://deb.debian.org/debian|${APT_MIRROR}/debian|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
COPY zhibo-cloud/models/bge-small-zh-v1.5 ./models/bge-small-zh-v1.5
RUN cd models/bge-small-zh-v1.5 && sha256sum -c SHA256SUMS
COPY --from=build /app/zhibo-cloud/dist ./dist
COPY zhibo-cloud/server ./server
COPY zhibo-cloud/migrations ./migrations
COPY zhibo-cloud/scripts ./scripts
# The old /ws/livecast connector is intentionally excluded from the runtime image.
RUN rm -f ./scripts/legacy-connector.mjs
COPY src/llm/stationary-prompt.js /app/src/llm/stationary-prompt.js
COPY src/tts/volcengine-v3-protocol.js /app/src/tts/volcengine-v3-protocol.js
COPY src/tts/sentence-preparation.js /app/src/tts/sentence-preparation.js

USER node
EXPOSE 4173
CMD ["node", "server/index.js"]

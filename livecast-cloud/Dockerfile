FROM node:22-bookworm-slim AS build
WORKDIR /app/livecast-cloud
COPY livecast-cloud/package.json livecast-cloud/package-lock.json livecast-cloud/.npmrc ./
RUN npm ci --no-fund --no-audit
COPY livecast-cloud/web ./web
COPY livecast-cloud/vite.config.js ./
RUN npm run build

FROM node:22-bookworm-slim AS runtime-deps
ENV NODE_ENV=production
WORKDIR /app/livecast-cloud
COPY livecast-cloud/package.json livecast-cloud/package-lock.json livecast-cloud/.npmrc ./
RUN npm ci --omit=dev --no-fund --no-audit && npm cache clean --force
RUN install -d -o node -g node -m 0700 /run/barrage-worker

# Egress relay uses only Node core modules and the Douyin host/IP policy.
FROM node:22-bookworm-slim AS barrage-egress
WORKDIR /app/livecast-cloud
COPY livecast-cloud/package.json ./
COPY livecast-cloud/server/runtime/live-platforms.js livecast-cloud/server/runtime/barrage-ipc.js ./server/runtime/
COPY livecast-cloud/server/worker/egress*.js livecast-cloud/server/worker/listen.js ./server/worker/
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

COPY livecast-cloud/server/runtime/barrage-ipc.js livecast-cloud/server/runtime/douyin-frame-decoder.js livecast-cloud/server/runtime/live-platforms.js livecast-cloud/server/runtime/public-web-collector.js livecast-cloud/server/runtime/public-douyin-frame-collector.js ./server/runtime/
COPY livecast-cloud/server/worker/collector.js livecast-cloud/server/worker/main.js livecast-cloud/server/worker/listen.js ./server/worker/
USER node
CMD ["node", "server/worker/main.js"]

FROM runtime-deps AS web
ARG APT_MIRROR=http://mirrors.aliyun.com
RUN sed -i "s|http://deb.debian.org/debian|${APT_MIRROR}/debian|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
COPY livecast-cloud/models/bge-small-zh-v1.5 ./models/bge-small-zh-v1.5
RUN cd models/bge-small-zh-v1.5 && sha256sum -c SHA256SUMS
COPY --from=build /app/livecast-cloud/dist ./dist
COPY livecast-cloud/server ./server
COPY livecast-cloud/migrations ./migrations
COPY livecast-cloud/scripts ./scripts
# The old /ws/livecast connector is intentionally excluded from the runtime image.
RUN rm -f ./scripts/legacy-connector.mjs
COPY src/llm/stationary-prompt.js /app/src/llm/stationary-prompt.js
COPY src/tts/volcengine-v3-protocol.js /app/src/tts/volcengine-v3-protocol.js
COPY src/tts/sentence-preparation.js /app/src/tts/sentence-preparation.js

USER node
EXPOSE 4173
CMD ["node", "server/index.js"]

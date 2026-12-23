# The collecting server. See docs/deploy-cloud-run.md.
FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages packages
RUN npm ci && npm run build -w @jaeseung-lee/replay-server

FROM node:26-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY packages/recorder/package.json packages/recorder/
COPY packages/server/package.json packages/server/
RUN npm ci --omit=dev -w @jaeseung-lee/replay-server
COPY packages/server/viewer packages/server/viewer
COPY --from=build /app/packages/server/dist packages/server/dist
USER node
# For 2 GiB of memory: the rest is for what Node keeps outside its heap.
CMD ["node", "--max-old-space-size=1536", "packages/server/dist/cli.js", "/config/replay.config.json"]

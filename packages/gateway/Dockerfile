# Build context = repo root (see docker-compose.yml). Mirrors packages/api/Dockerfile (Yarn 4 focus install).
# ---------- build stage ----------
FROM node:22-bookworm-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app

COPY .yarnrc.yml package.json yarn.lock ./
COPY .yarn/patches .yarn/patches
COPY packages/gateway/package.json packages/gateway/package.json
COPY packages/api/package.json packages/api/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/vault-boot/package.json packages/vault-boot/package.json
COPY packages/web/package.json packages/web/package.json
COPY packages/web-mock/package.json packages/web-mock/package.json
RUN yarn workspaces focus @idlezero/gateway

COPY packages/contracts packages/contracts
COPY packages/vault-boot packages/vault-boot
COPY packages/gateway packages/gateway
RUN yarn workspace @idlezero/gateway build
# Yarn hoists everything shareable to the root node_modules; the per-package dir may not exist at all —
# guarantee it so the runtime-stage COPY never fails on a fully-hoisted install.
# Build tools remain in the builder; only production dependencies ship.
RUN yarn workspaces focus @idlezero/gateway --production && mkdir -p /app/packages/gateway/node_modules

# ---------- runtime stage ----------
FROM node:22-bookworm-slim AS run
ENV NODE_ENV=production
WORKDIR /app/packages/gateway

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && apt-get clean && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/packages/gateway/node_modules ./node_modules
COPY --from=build /app/packages/gateway/dist ./dist
COPY --from=build /app/packages/gateway/package.json ./package.json

RUN chgrp -R 0 /app && chmod -R g=u /app

EXPOSE 6210
# Entry is dist/gateway/src/main.js (NOT dist/main.js): value imports from @idlezero/contracts are relative, so
# tsc's computed rootDir spans both packages (same layout rule as the api image).
CMD ["node", "dist/gateway/src/main.js"]

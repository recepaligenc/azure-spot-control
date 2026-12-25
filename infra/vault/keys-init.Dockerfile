# vault-keys-init — one-shot ES256 context-key convergence job (Wave V2, plan §5).
# Build context = repo root (see docker-compose.yml). The hashicorp/vault image has no node/openssl, so this
# tiny node image compiles @idlezero/vault-boot and runs its keys-init entrypoint with node:crypto only.
FROM node:22-bookworm-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app

COPY .yarnrc.yml package.json yarn.lock ./
COPY .yarn/patches .yarn/patches
COPY packages/vault-boot/package.json packages/vault-boot/package.json
COPY packages/api/package.json packages/api/package.json
COPY packages/gateway/package.json packages/gateway/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/web/package.json packages/web/package.json
COPY packages/web-mock/package.json packages/web-mock/package.json
RUN yarn workspaces focus @idlezero/vault-boot

COPY packages/vault-boot packages/vault-boot
RUN yarn workspace @idlezero/vault-boot build

FROM node:22-bookworm-slim AS run
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/packages/vault-boot/dist ./dist
# dependency-light by design: node stdlib only — no node_modules needed at runtime
CMD ["node", "dist/keys-init-main.js"]

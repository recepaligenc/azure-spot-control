# Build context = repo root (see docker-compose.yml).
# ---------- build stage ----------
FROM node:22-bookworm-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app

# Yarn Berry (v4) workspace install — corepack reads `packageManager: yarn@4`. @idlezero/web depends on the workspace
# packages @idlezero/contracts + @idlezero/web-mock (dev-only). Copy the lockfile + .yarnrc.yml + ALL workspace manifests so
# the graph + lockfile resolve; `yarn workspaces focus @idlezero/web` installs @idlezero/web (+ contracts + web-mock). Both
# sources are needed for the build's `tsc --noEmit` (it type-checks tests importing @idlezero/web-mock). @idlezero/web-mock is
# NOT bundled into the prod dist — vite DCE-drops it behind the build-time `__MOCK__` flag (false here) — so no mock ships.
COPY .yarnrc.yml package.json yarn.lock ./
COPY .yarn/patches .yarn/patches
COPY packages/web/package.json packages/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/web-mock/package.json packages/web-mock/package.json
COPY packages/api/package.json packages/api/package.json
RUN yarn workspaces focus @idlezero/web

COPY packages/contracts packages/contracts
COPY packages/web-mock packages/web-mock
COPY packages/web packages/web
COPY scripts/web-bundle-budget.mjs scripts/web-bundle-budget.mjs
# Split-domain mode (design/ARCH-GATEWAY-KEYCLOAK.md): bake the gateway's origin into the SPA. Empty (default)
# = same-origin, path-based routing — the single-domain deployment is unaffected.
ARG VITE_GATEWAY_ORIGIN=
ENV VITE_GATEWAY_ORIGIN=$VITE_GATEWAY_ORIGIN
RUN yarn workspace @idlezero/web build

# ---------- runtime stage ----------
FROM nginx:1.27-alpine AS run
COPY packages/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/packages/web/dist /usr/share/nginx/html
EXPOSE 6500

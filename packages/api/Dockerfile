# Build context = repo root (see docker-compose.yml).
# ---------- build stage ----------
FROM node:22-bookworm-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app

# Yarn Berry (v4) workspace install — corepack reads `packageManager: yarn@4` from package.json. Copy the lockfile +
# .yarnrc.yml + ALL workspace manifests so the workspace graph + lockfile resolve; `yarn workspaces focus @idlezero/api`
# then installs ONLY @idlezero/api (+ its workspace dep @idlezero/contracts), keeping the image lean (no web deps). @idlezero/api
# consumes @idlezero/contracts via relative imports (../../../contracts/src/...), so both sources are copied for the build.
COPY .yarnrc.yml package.json yarn.lock ./
COPY .yarn/patches .yarn/patches
COPY packages/api/package.json packages/api/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/vault-boot/package.json packages/vault-boot/package.json
COPY packages/web/package.json packages/web/package.json
COPY packages/web-mock/package.json packages/web-mock/package.json
RUN yarn workspaces focus @idlezero/api

COPY packages/contracts packages/contracts
COPY packages/vault-boot packages/vault-boot
COPY packages/api packages/api
RUN yarn workspace @idlezero/api build

# PRUNE TO PRODUCTION — after the build, never before it.
#
# The runtime image used to receive whatever the BUILD needed: jest, ts-jest, the eslint toolchain and their
# transitive trees, because `workspaces focus` above installs devDependencies. Nothing in `packages/api/src`
# imports them (grep: zero), so this was never a live vulnerability — but it made "dev-only, therefore not
# shipped" false, and that sentence is what the accepted multer/vite advisories rest on. Every future advisory in
# a dev toolchain would otherwise become a package physically present in production.
#
# The recorded fix said to add `--production` to the focus ABOVE. That would not build: `tsc` and the Nest CLI are
# themselves devDependencies. Pruning is a second pass over the same install, after the artifact exists.
# With every production dependency hoisted to /app/node_modules, Yarn may omit the
# workspace directory. Keep the optional COPY below valid in a clean build context.
RUN yarn workspaces focus @idlezero/api --production && mkdir -p packages/api/node_modules

# ---------- runtime stage ----------
FROM node:22-bookworm-slim AS run
ENV NODE_ENV=production
WORKDIR /app/packages/api

# ca-certificates (TLS to Azure ARM / Mongo) + curl (the compose healthcheck hits /api/health). The Azure CLI is
# NO LONGER installed — the host-`az login` ('cli') credential model is removed; accounts authenticate with their own
# service principal / WIF via @azure/identity's SDK credentials (no `az` binary needed). This also cuts build time.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && apt-get clean && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/packages/api/node_modules ./node_modules
COPY --from=build /app/packages/api/dist ./dist
COPY --from=build /app/packages/api/package.json ./package.json
COPY infra/onboarding /app/infra/onboarding

# Arbitrary UID + group 0 can create runtime cache files in the application working directory.
# Dependencies/templates are read-only inputs; recursively chmod-ing every dependency caused
# 249.7 seconds of overlay copy-up in the measured remediation build.
RUN chmod g=u /app /app/packages /app/packages/api

EXPOSE 6501
# Start directly — the platform DB is Mongo (Prisma/Postgres removed in the cut-over); MongoService creates the
# collections + indexes on first connect, so there is no migration step. Entry is dist/api/src/main.js (NOT
# dist/main.js): @idlezero/api imports @idlezero/contracts via relative paths, so tsc's computed rootDir spans both
# packages and nests the output under dist/api/src + dist/contracts/src (both copied together in ./dist).
CMD ["node", "dist/api/src/main.js"]

# ASSIST-F-004 — the personal Claude bridge (design/ui-redesign-2026-12/ASSIST-F-004-PLAN.md §2.1).
# Claude Code CLI pinned to an exact version + one dependency-free Node server. Runs as the image's non-root `node`
# user; the build fails if the pinned CLI lacks any flag of the tools-off set (plan risk R-e); compose adds read_only, tmpfs, cap_drop ALL and no-new-privileges. No project files are copied in.
FROM node:22-bookworm-slim
ARG CLAUDE_CODE_VERSION=2.1.337
RUN npm install -g --no-fund --no-audit "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && claude --version \
 && claude --help | grep -q -- '--tools <tools' \
 && claude --help | grep -q -- '--json-schema' \
 && claude --help | grep -q -- '--strict-mcp-config' \
 && claude --help | grep -q -- '--setting-sources'
WORKDIR /srv
COPY server.mjs ./server.mjs
USER node
ENV NODE_ENV=production BRIDGE_PORT=8090
EXPOSE 8090
CMD ["node", "/srv/server.mjs"]

# syntax=docker/dockerfile:1.7
# Layout: ARCHITECTURE.md section 4. Design: docs/design/deployment.md section 2.
# Node 26 LTS (EOL 2029-04). 26.13 = 26.13.1, the 2026-11-11 security release. Keep bookworm: the PGDG repo below follows its codename.
ARG NODE_IMAGE=node:26.13-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9

# ---- build: install, compile shared + server + web (+ cli), produce a pruned server tree -------
FROM ${NODE_IMAGE} AS build
ENV CI=true
RUN npm install -g --ignore-scripts pnpm@10.34.7
WORKDIR /repo
COPY .npmrc pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json   packages/web/
COPY packages/cli/package.json   packages/cli/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile
COPY . .
RUN pnpm -r build
# pnpm 10 deploy relies on injectWorkspacePackages: true (set in pnpm-workspace.yaml)
RUN pnpm --filter @spoor/server deploy --prod /out \
 && cp -r packages/server/drizzle /out/drizzle \
 && cp -r packages/server/scripts /out/scripts \
 && test -f /out/dist/index.js \
 && test -f /out/dist/updater.js \
 && test -f /out/dist/reset-two-factor.js

# ---- model: bake the embedding weights, then prove they load offline --------------------------
FROM build AS model
ARG MODEL_REVISION=761b726dd34fb83930e26aab4e9ac3899aa1fa78
ENV SPOOR_MODEL_DIR=/opt/spoor/models MODEL_REVISION=${MODEL_REVISION}
RUN mkdir -p "$SPOOR_MODEL_DIR" && cd /out && node scripts/fetch-model.mjs

# ---- runtime ---------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
# Backups (ADR-0038): pg_dump / pg_restore / psql of the database's major version (17) from the PGDG apt repo.
# The signing key is pinned by checksum and used only for that repo (signed-by); the major is pinned, the
# minor follows PGDG's security updates. /var/lib/spoor/backups is the default SPOOR_BACKUP_DIR (a volume).
ADD --chmod=644 --checksum=sha256:0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76 \
    https://www.postgresql.org/media/keys/ACCC4CF8.asc /usr/share/keyrings/pgdg.asc
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && . /etc/os-release \
 && echo "deb [signed-by=/usr/share/keyrings/pgdg.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-17 \
 && rm -rf /var/lib/apt/lists/* \
 && /usr/lib/postgresql/17/bin/pg_dump --version \
 && mkdir -p /var/lib/spoor/backups \
 && chown node:node /var/lib/spoor/backups \
 && chmod 700 /var/lib/spoor/backups
ENV NODE_ENV=production SPOOR_PORT=3000 SPOOR_WEB_DIR=/app/web \
    SPOOR_MIGRATIONS_DIR=/app/drizzle SPOOR_MODEL_DIR=/opt/spoor/models \
    SPOOR_PG_BIN_DIR=/usr/lib/postgresql/17/bin
WORKDIR /app
COPY --from=build --chown=node:node /out /app
COPY --from=build --chown=node:node /repo/packages/web/dist /app/web
COPY --from=model --chown=node:node /opt/spoor/models /opt/spoor/models
USER node
EXPOSE 3000
# The same image also runs the optional `updater` compose service and its one-shot worker
# (`node dist/updater.js`, one-click update): compose sets that command, user 0:0 and the Docker socket there.
HEALTHCHECK --interval=15s --timeout=5s --start-period=120s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.SPOOR_PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]

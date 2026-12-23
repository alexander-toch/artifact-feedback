# node:22-slim, Node 22.24.0
ARG NODE_IMAGE=node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

FROM ${NODE_IMAGE} AS build
WORKDIR /app
# Prisma picks its engine by the installed libssl, so both stages need the same one.
# The compiler is for networks where better-sqlite3 cannot download its binary from GitHub.
RUN apt-get update && apt-get install -y --no-install-recommends g++ libssl3 make python3
ENV npm_config_nodedir=/usr/local
COPY package.json package-lock.json ./
COPY prisma prisma
RUN npm ci
COPY . .
RUN npm run build
# Migrations use only the schema engine, and generated/ has its own copy of the client.
RUN cd node_modules && rm -rf prisma/prisma-client prisma/build/public prisma/build/query_* \
  prisma/build/schema_engine_bg.wasm @prisma/engines/libquery_engine* @prisma/engines/dist/scripts \
  @prisma/get-platform/dist/test-utils better-sqlite3/deps better-sqlite3/src \
  better-sqlite3/build/Release/obj* better-sqlite3/build/Release/*.a
RUN node scripts/licenses.mjs && npm prune --omit=dev --omit=optional && rm -rf node_modules/@prisma/client
# The files have the modes of the checkout, which can be unreadable or writable for everybody.
RUN chmod -R u=rwX,go=rX .

FROM ${NODE_IMAGE}
# Platforms like OpenShift run the container with any user of group 0.
RUN apt-get update && apt-get install -y --no-install-recommends libssl3 tini && rm -rf /var/lib/apt/lists/* \
  && install -d -o node -g 0 -m 2775 /data
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/generated generated
COPY --from=build /app/dist dist
COPY --from=build --chown=0:0 /app/prisma prisma
COPY --from=build --chown=0:0 /app/skill skill
COPY --from=build --chown=0:0 /app/package.json /app/LICENSE /app/THIRD_PARTY_LICENSES /app/docker-entrypoint.sh ./
# For a container with 512 MB, where Node would otherwise size its heap too large.
ENV NODE_ENV=production CHECKPOINT_DISABLE=1 NODE_OPTIONS=--max-old-space-size=256
# The user node, as a number because Kubernetes cannot check a name with runAsNonRoot.
USER 1000:0
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s CMD ["node", "-e", "require('http').get({ port: process.env.PORT || 8080, path: '/healthz' }, (res) => process.exit(res.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"]
# Last, because they differ in every build.
ARG VERSION=dev
ARG COMMIT=
LABEL org.opencontainers.image.title="artifact-feedback" \
  org.opencontainers.image.description="Self-hosted server for HTML artifacts with review comments that coding agents can read" \
  org.opencontainers.image.licenses="MIT" \
  org.opencontainers.image.source="https://github.com/alexander-toch/artifact-feedback" \
  org.opencontainers.image.version="${VERSION}" \
  org.opencontainers.image.revision="${COMMIT}"
ENV VERSION=${VERSION} COMMIT=${COMMIT}
ENTRYPOINT ["tini", "--", "./docker-entrypoint.sh"]

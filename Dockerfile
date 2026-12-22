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
RUN npm run build && mv dist/THIRD_PARTY_LICENSES . && npm prune --omit=dev --omit=optional
# generated/ has its own copy of the client, and migrations use only the schema engine.
RUN cd node_modules && rm -rf @prisma/client prisma/prisma-client @prisma/engines/libquery_engine* \
  better-sqlite3/deps better-sqlite3/src better-sqlite3/build/Release/obj* better-sqlite3/build/Release/*.a

FROM ${NODE_IMAGE}
ARG VERSION=0.0.0
LABEL org.opencontainers.image.title="artifact-feedback" \
  org.opencontainers.image.description="Self-hosted server for HTML artifacts with review comments that coding agents can read" \
  org.opencontainers.image.licenses="MIT" \
  org.opencontainers.image.source="https://github.com/alexander-toch/artifact-feedback" \
  org.opencontainers.image.version="${VERSION}"
RUN apt-get update && apt-get install -y --no-install-recommends libssl3 tini && rm -rf /var/lib/apt/lists/* \
  && install -d -o node -g node /data
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/generated generated
COPY --from=build /app/dist dist
COPY --from=build /app/THIRD_PARTY_LICENSES ./
COPY package.json LICENSE docker-entrypoint.sh ./
COPY prisma prisma
COPY skill skill
# For a container with 512 MB, where Node would otherwise size its heap too large.
ENV NODE_ENV=production NODE_OPTIONS=--max-old-space-size=256
# The user node, as a number because Kubernetes cannot check a name with runAsNonRoot.
USER 1000:1000
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s CMD ["node", "-e", "require('http').get({ port: process.env.PORT || 8080, path: '/healthz' }, (res) => process.exit(res.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"]
ENTRYPOINT ["tini", "--", "./docker-entrypoint.sh"]

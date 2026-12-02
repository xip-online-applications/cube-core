# Slim Cube API image that only talks to PostgreSQL.
#
# Differences from dev.Dockerfile:
# - Only the workspace packages Cube needs at runtime with the Postgres driver
#   are installed and built (drivers are loaded on demand by CUBEJS_DB_TYPE).
# - The runtime stage starts from a clean node image: no Rust, compilers, JDK
#   or Python, and no Rust target/ directory or prebuilt upstream native binary.
# - No Playground UI (dev mode still starts, but without the static frontend).
# - Cube Store runs from its own image (wf-cubestore.yml).

ARG NODE_IMAGE=node:24.22.3-trixie-slim

FROM ${NODE_IMAGE} AS build

ENV CI=0
RUN DEBIAN_FRONTEND=noninteractive \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl gcc g++ make python3 binutils \
    && rm -rf /var/lib/apt/lists/*

# This fork compiles @cubejs-backend/native from source.
ENV RUSTUP_HOME=/usr/local/rustup
ENV CARGO_HOME=/usr/local/cargo
ENV PATH=/usr/local/cargo/bin:$PATH
# Matches packages/cubejs-backend-native/rust-toolchain.toml.
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | \
    sh -s -- --profile minimal --default-toolchain 1.98.1 -y

ENV CUBESTORE_SKIP_POST_INSTALL=true
ENV NODE_ENV=development
ENV npm_config_nodedir=/usr/local
# Pinned so the BuildKit cache mounts below share one path.
ENV YARN_GLOBAL_FOLDER=/usr/local/share/.cache/yarn4
# Only some workspaces are copied in, so the install has to prune yarn.lock.
ENV YARN_ENABLE_IMMUTABLE_INSTALLS=false

WORKDIR /cubejs

COPY package.json lerna.json yarn.lock tsconfig.base.json .yarnrc.yml ./
COPY .yarn/releases .yarn/releases

# Runtime packages
COPY rust/cubesql/package.json rust/cubesql/package.json
COPY rust/cubestore/package.json rust/cubestore/package.json
# postinstall script lives here (skipped via CUBESTORE_SKIP_POST_INSTALL, but must exist)
COPY rust/cubestore/bin rust/cubestore/bin
COPY packages/cubejs-api-gateway/package.json packages/cubejs-api-gateway/package.json
COPY packages/cubejs-backend-cloud/package.json packages/cubejs-backend-cloud/package.json
COPY packages/cubejs-backend-native/package.json packages/cubejs-backend-native/package.json
COPY packages/cubejs-backend-shared/package.json packages/cubejs-backend-shared/package.json
COPY packages/cubejs-base-driver/package.json packages/cubejs-base-driver/package.json
COPY packages/cubejs-cubestore-driver/package.json packages/cubejs-cubestore-driver/package.json
COPY packages/cubejs-event-emitter/package.json packages/cubejs-event-emitter/package.json
COPY packages/cubejs-postgres-driver/package.json packages/cubejs-postgres-driver/package.json
COPY packages/cubejs-query-orchestrator/package.json packages/cubejs-query-orchestrator/package.json
COPY packages/cubejs-schema-compiler/package.json packages/cubejs-schema-compiler/package.json
COPY packages/cubejs-server/package.json packages/cubejs-server/package.json
COPY packages/cubejs-server-core/package.json packages/cubejs-server-core/package.json
COPY packages/cubejs-templates/package.json packages/cubejs-templates/package.json
COPY packages/cubejs-tracer/package.json packages/cubejs-tracer/package.json
# Build-only packages (TypeScript project references / devDependencies)
COPY packages/cubejs-linter packages/cubejs-linter
COPY packages/cubejs-mssql-driver/package.json packages/cubejs-mssql-driver/package.json
COPY packages/cubejs-testing-shared/package.json packages/cubejs-testing-shared/package.json

RUN --mount=type=cache,target=/usr/local/share/.cache/yarn4,sharing=locked \
    yarn install

# Rust crates needed by @cubejs-backend/native
COPY rust/cube/cubenativeutils/ rust/cube/cubenativeutils/
COPY rust/cube/cubeshared/ rust/cube/cubeshared/
COPY rust/cube/cubeorchestrator/ rust/cube/cubeorchestrator/
COPY rust/cube/cubesqlplanner/ rust/cube/cubesqlplanner/
COPY rust/cubesql/ rust/cubesql/
COPY rust/cubestore/js-wrapper rust/cubestore/js-wrapper
COPY rust/cubestore/tsconfig.json rust/cubestore/tsconfig.json

COPY packages/cubejs-api-gateway/ packages/cubejs-api-gateway/
COPY packages/cubejs-backend-cloud/ packages/cubejs-backend-cloud/
COPY packages/cubejs-backend-native/ packages/cubejs-backend-native/
COPY packages/cubejs-backend-shared/ packages/cubejs-backend-shared/
COPY packages/cubejs-base-driver/ packages/cubejs-base-driver/
COPY packages/cubejs-cubestore-driver/ packages/cubejs-cubestore-driver/
COPY packages/cubejs-event-emitter/ packages/cubejs-event-emitter/
COPY packages/cubejs-postgres-driver/ packages/cubejs-postgres-driver/
COPY packages/cubejs-query-orchestrator/ packages/cubejs-query-orchestrator/
COPY packages/cubejs-schema-compiler/ packages/cubejs-schema-compiler/
COPY packages/cubejs-server/ packages/cubejs-server/
COPY packages/cubejs-server-core/ packages/cubejs-server-core/
COPY packages/cubejs-templates/ packages/cubejs-templates/
COPY packages/cubejs-tracer/ packages/cubejs-tracer/
COPY packages/cubejs-mssql-driver/ packages/cubejs-mssql-driver/
COPY packages/cubejs-testing-shared/ packages/cubejs-testing-shared/

RUN yarn lerna run build
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    yarn --cwd packages/cubejs-backend-native native:build-release \
    && strip --strip-unneeded packages/cubejs-backend-native/index.node

# Collect only what runs: package.json, compiled output and entry files.
# Leaves behind sources, tests, node_modules, Rust target/ and the prebuilt
# upstream native/ binary that postinstall downloads.
RUN set -eu; \
    mkdir /out; \
    for p in rust/cubesql rust/cubestore \
      packages/cubejs-api-gateway packages/cubejs-backend-cloud packages/cubejs-backend-native \
      packages/cubejs-backend-shared packages/cubejs-base-driver \
      packages/cubejs-cubestore-driver packages/cubejs-event-emitter packages/cubejs-postgres-driver \
      packages/cubejs-query-orchestrator packages/cubejs-schema-compiler packages/cubejs-server \
      packages/cubejs-server-core packages/cubejs-templates packages/cubejs-tracer; do \
      mkdir -p /out/$p; \
      (cd $p && tar -cf - \
        --exclude=./node_modules --exclude=./target --exclude=./native \
        --exclude=./src --exclude=./test --exclude=./benchmarks --exclude=./js \
        --exclude=./js-wrapper --exclude=./cubesql --exclude=./pg-srv --exclude=./cubeclient \
        --exclude='*.tsbuildinfo' --exclude='*.map' --exclude='*.rs' \
        --exclude=Cargo.toml --exclude=Cargo.lock \
        .) | tar -xf - -C /out/$p; \
    done

# Production dependencies for the runtime packages only.
FROM ${NODE_IMAGE} AS prod_deps
ENV YARN_GLOBAL_FOLDER=/usr/local/share/.cache/yarn4
ENV YARN_ENABLE_IMMUTABLE_INSTALLS=false
# Native addons of prod deps are not compiled (no toolchain in this stage); the
# only one left for Postgres is hot-shots' optional unix-dgram (StatsD over UDS).
ENV YARN_ENABLE_SCRIPTS=false
WORKDIR /cubejs
COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn/releases .yarn/releases
COPY --from=build /out/ ./
# devDependencies point at workspace packages that are not in this image
# (testing-shared, linter, ...); drop them so yarn doesn't try to resolve them.
# The root package.json lists build tooling (lerna, core-js) as dependencies;
# drop those too, so lerna/nx don't end up in the runtime image.
RUN node -e ' \
  const fs = require("fs"), files = ["package.json"]; \
  for (const d of ["packages", "rust"]) for (const p of fs.readdirSync(d)) files.push(`${d}/${p}/package.json`); \
  for (const f of files) { const j = JSON.parse(fs.readFileSync(f)); delete j.devDependencies; delete j.scripts; \
    if (f === "package.json") delete j.dependencies; fs.writeFileSync(f, JSON.stringify(j, null, 2)); }'
RUN --mount=type=cache,target=/usr/local/share/.cache/yarn4,sharing=locked \
    yarn workspaces focus --all --production \
    && find node_modules -type f \( -name '*.md' -o -name '*.map' \) -delete

FROM ${NODE_IMAGE} AS final

ARG IMAGE_VERSION=dev
ENV CUBEJS_DOCKER_IMAGE_VERSION=$IMAGE_VERSION
ENV CUBEJS_DOCKER_IMAGE_TAG=postgres
ENV NODE_ENV=production
ENV CUBESTORE_SKIP_POST_INSTALL=true
ENV LANG=C.UTF-8
ENV LC_ALL=C.UTF-8

RUN DEBIAN_FRONTEND=noninteractive \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /cubejs
COPY --from=prod_deps /cubejs .
# prod_deps stripped scripts/devDependencies; restore the real manifests.
COPY --from=build /out/ ./

RUN ln -s /cubejs/packages/cubejs-server/bin/server /usr/local/bin/cubejs-server
# cubejs-cli was removed upstream (v1.8.36). Keep the old entrypoint working for
# deployments that override the command, mapping it as DEPRECATION.md says:
# `cubejs server` -> `cubejs-server`, `cubejs dev-server` -> `cubejs-server dev-server`.
RUN printf '#!/bin/sh\n[ "$1" = server ] && shift\nexec cubejs-server "$@"\n' > /usr/local/bin/cubejs \
    && chmod +x /usr/local/bin/cubejs

# By default Node dont search in parent directory from /cube/conf
ENV NODE_PATH=/cube/conf/node_modules:/cube/node_modules
RUN mkdir -p /cube/conf && ln -s /cubejs/node_modules /cube/node_modules

WORKDIR /cube/conf

EXPOSE 4000

CMD ["cubejs-server"]

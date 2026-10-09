# msgr-server production image (MSGR-1.9). Build from the repo root:
#   docker build -t msgr-server .
# deploy/compose.yml builds it for you; see deploy/README.md.

# --- build: compile TypeScript with the dev toolchain, then drop it ----------
FROM node:22-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: no dependency install script runs at build time (same rule
# as CI). @node-rs/argon2 ships prebuilt binaries as optional dependencies, so
# it needs none.
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

# --- runtime: distroless (no shell, no package manager), non-root ------------
FROM gcr.io/distroless/nodejs22-debian12:nonroot
WORKDIR /app
ENV NODE_OPTIONS=--enable-source-maps
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# migrations/ must sit beside dist/: defaultMigrationsDir() resolves
# dist/db/../../migrations from the compiled module's own URL.
COPY migrations ./migrations
# The :nonroot tag already runs as uid 65532; stating it keeps that explicit
# (and checkable by src/deploy/dockerfile.test.ts) if the base tag ever changes.
USER nonroot
EXPOSE 8080
# The distroless entrypoint is node itself. entry.js runs the migrations
# in-process (there is no npm in this image to run `npm run migrate`) and only
# starts the server once they succeed; a bad config or a failed migration
# exits non-zero so the container stops instead of serving. The read-only root
# filesystem is a runtime property, enforced by read_only: in deploy/compose.yml.
CMD ["dist/server/entry.js"]

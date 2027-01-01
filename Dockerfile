FROM node:24-bookworm-slim AS web-build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts schema.ts schema-dsl.ts schema-dsl.browser.ts changelog.json ./
COPY src ./src
COPY components ./components
COPY public ./public
COPY docs ./docs
COPY skills ./skills
COPY tests/fixtures ./tests/fixtures
COPY android ./android
COPY scripts/gen-agent-onboarding.mjs scripts/gen-changelog.mjs scripts/android-shell-fingerprint.mjs ./scripts/
RUN npm run build -- --logLevel warn

FROM golang:1.26-bookworm AS go-build
ARG APP_VERSION=""
WORKDIR /app
COPY backend/go.mod backend/go.sum ./backend/
RUN cd backend && go mod download
COPY backend ./backend
COPY --from=web-build /app/backend/internal/site/assets ./backend/internal/site/assets
COPY package.json ./package.json
RUN VERSION="${APP_VERSION:-$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' package.json | head -n1)}" \
 && cd backend \
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.Version=${VERSION:-dev}" -o /out/heinote-server ./cmd/heinote-server

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 1000 heinote \
 && useradd --system --uid 1000 --gid 1000 --create-home --shell /usr/sbin/nologin heinote \
 && mkdir -p /app/data /app/scripts \
 && chown -R heinote:heinote /app
ENV HOST=0.0.0.0 PORT=3000 DATA_DIR=/app/data
WORKDIR /app
COPY --from=go-build --chown=heinote:heinote /out/heinote-server ./heinote-server
COPY --from=web-build --chown=heinote:heinote /app/dist ./dist
COPY --from=web-build --chown=heinote:heinote /app/public ./public
COPY --chown=heinote:heinote scripts/docker-entrypoint.sh ./scripts/docker-entrypoint.sh
USER heinote
VOLUME ["/app/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["/app/heinote-server", "--healthcheck"]
ENTRYPOINT ["sh", "/app/scripts/docker-entrypoint.sh"]
CMD []

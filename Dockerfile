# Node builds the web app, Go builds the server; the runtime image has no Node.
# Both build stages run natively on the CI host; Go cross-compiles for each target platform.
FROM --platform=$BUILDPLATFORM node:22-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY shared/package.json ./shared/
COPY web/package.json ./web/
RUN npm ci
COPY . .
RUN npm run build -w @belgiantrain/shared && npm run build -w @belgiantrain/web

FROM --platform=$BUILDPLATFORM golang:1.25-alpine AS server
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /belgiantrain .

FROM alpine:3.22
WORKDIR /app
ENV PORT=3001
COPY --from=server /belgiantrain /usr/local/bin/belgiantrain
COPY --from=web /app/web/dist ./web/dist
# Placeholder unit counts for compositions iRail has not returned yet.
COPY config ./config
# fixtures/irail.json powers the offline demo (IRAIL_FIXTURE=fixtures/irail.json).
COPY fixtures ./fixtures

# The server writes the geometry cache, the GTFS zip (data/gtfs) and saved iRail stations into ./data.
RUN adduser -D -u 1000 app && mkdir -p data && chown -R app:app data
USER app

EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:3001/api/health >/dev/null || exit 1
CMD ["belgiantrain"]

# Build the workspace, then keep only production dependencies at runtime.
# The build runs natively on the CI host for every target platform: the shipped production
# dependencies are pure JS, so its output works on amd64 and arm64 alike.
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3001

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/shared/package.json ./shared/package.json
COPY --from=build /app/shared/dist ./shared/dist
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/dist ./web/dist
# Placeholder unit counts for compositions iRail has not returned yet.
COPY --from=build /app/config ./config
# fixtures/irail.json powers the offline demo (IRAIL_FIXTURE=fixtures/irail.json).
COPY --from=build /app/fixtures ./fixtures

# The server writes the geometry cache and saved iRail stations/trips into ./data.
RUN mkdir -p data && chown -R node:node data
USER node

EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:3001/api/health >/dev/null || exit 1
CMD ["node", "server/dist/index.js"]

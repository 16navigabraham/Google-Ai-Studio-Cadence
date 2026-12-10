# Cadence on your own server. Bun builds the web app and runs the Express server, which also serves it.
FROM oven/bun:1-alpine AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM oven/bun:1-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json bun.lock ./
# the server imports vite at start-up, so production dependencies must include it (they do)
RUN bun install --frozen-lockfile --production
COPY server.ts ./
COPY server ./server
COPY --from=build /app/dist ./dist
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:3000/api/auth/status >/dev/null || exit 1
CMD ["bun", "server.ts"]

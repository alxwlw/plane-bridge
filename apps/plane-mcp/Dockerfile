# plane-mcp — MCP server for Plane.
# Build context: the repository root (docker build -f apps/plane-mcp/Dockerfile .). Unlike the other apps it has
# third-party runtime dependencies (the MCP SDK and zod): pnpm installs them from the lockfile, bun bundles the app
# into one file, and the final image carries that file only.
FROM node:26.13.1-alpine AS deps
RUN npm install -g pnpm@12.23.0
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Every workspace manifest, so the frozen lockfile matches the workspace (the dockerignore lets only these in).
COPY apps/plane-discord/package.json apps/plane-discord/
COPY apps/plane-graph/package.json apps/plane-graph/
COPY apps/plane-hooks/package.json apps/plane-hooks/
COPY apps/plane-mcp/package.json apps/plane-mcp/
COPY apps/plane-miro/package.json apps/plane-miro/
COPY packages/plane-app/package.json packages/plane-app/
COPY packages/plane-kit/package.json packages/plane-kit/
COPY packages/release/package.json packages/release/
RUN pnpm install --frozen-lockfile --prod --ignore-scripts --filter @alxwlw/plane-mcp...

FROM oven/bun:1.4.5-alpine AS build
WORKDIR /src
COPY --from=deps /src ./
COPY apps/plane-mcp/src apps/plane-mcp/src
COPY packages/plane-app/src packages/plane-app/src
COPY packages/plane-kit/src packages/plane-kit/src
RUN bun build apps/plane-mcp/src/main.ts --target=bun --outfile=/out/index.js

FROM oven/bun:1.4.5-alpine
WORKDIR /app
COPY --from=build /out/index.js ./index.js
USER bun
EXPOSE 8080
LABEL org.opencontainers.image.title="plane-mcp" \
      org.opencontainers.image.description="MCP server for Plane: an agent reads its owner's work items and, after a confirmation in the client, creates work items and comments." \
      org.opencontainers.image.url="https://github.com/alxwlw/plane-bridge/tree/main/apps/plane-mcp" \
      org.opencontainers.image.licenses="MIT"
CMD ["bun", "index.js"]

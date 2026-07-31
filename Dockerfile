# --- build stage --------------------------------------------------------
# node:22 (>=22.13) is required by the pinned pnpm@11.2.2 (see package.json).
FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable

# Install with the pnpm version pinned in package.json#packageManager,
# locked exactly to pnpm-lock.yaml — reproducible builds, no fresh resolve.
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
RUN pnpm run build

# Drop devDependencies (typescript, @types/*) before copying into runtime.
RUN pnpm prune --prod

# --- runtime stage -------------------------------------------------------
FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./

# No hardcoded browser download — Obscura/CloakBrowser are driven over CDP.
# Arbitrary JS from network input runs here (evaluate tool) — never run as root.
USER node

# Port is set via $PORT per service in docker-compose.yml (3000 vs 3001);
# intentionally no EXPOSE here so the image stays port-agnostic.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3000)+'/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "dist/server.js"]

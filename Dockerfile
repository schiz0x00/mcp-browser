# --- build stage --------------------------------------------------------
# Node 25+ images ship without corepack, so npm installs the pinned pnpm.
FROM node:26-slim AS build
WORKDIR /app

# Install with the pnpm version pinned in package.json#packageManager,
# locked exactly to pnpm-lock.yaml — reproducible builds, no fresh resolve.
COPY package.json pnpm-lock.yaml ./
RUN npm install -g "$(node -p "require('./package.json').packageManager")"
RUN pnpm install --frozen-lockfile

# The publish build: runtime sources only — no tests, no e2e harness.
COPY tsconfig.json tsconfig.publish.json ./
COPY src ./src
RUN pnpm run build:publish

# Drop devDependencies (typescript, @types/*) before copying into runtime.
RUN pnpm prune --prod

# --- runtime stage -------------------------------------------------------
FROM node:26-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./

# Profile store directory (PROFILE_DIR in docker-compose.yml): created
# node-owned here so the named volumes initialize with that ownership —
# a volume mounted over a root-owned/nonexistent path would be
# root-owned 0755, and save_profile would fail with EACCES as `node`.
RUN mkdir -p /var/lib/mcp-browser/profiles && chown -R node:node /var/lib/mcp-browser

# No browser in this image — the backend is driven over CDP. The process
# handles untrusted page content, so it never runs as root.
USER node

# Port is set via $PORT per service in docker-compose.yml (3000 vs 3001);
# intentionally no EXPOSE here so the image stays port-agnostic.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3000)+'/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "dist/cli.js"]

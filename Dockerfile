# syntax=docker/dockerfile:1.7
# Node 24 = Active LTS. Pin ke digest (node:24-alpine@sha256:...) saat rilis produksi agar build reproducible.
ARG NODE_IMAGE=node:24-alpine

# ---------- deps: semua dependency (untuk build & migrasi)
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

# ---------- build: generate Prisma client + compile TypeScript
FROM deps AS build
COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY public ./public
# Tailwind dikompilasi saat build -> public/admin.css statis (tanpa CDN, CSP tetap ketat)
RUN DATABASE_URL="mysql://build:build@localhost:3306/build" npx prisma generate \
 && npx tsc -p tsconfig.build.json \
 && npx tailwindcss -i src/admin/styles.css -o public/admin.css --minify

# ---------- migrator: hanya menjalankan `prisma migrate deploy` (punya prisma CLI)
FROM deps AS migrator
COPY prisma ./prisma
COPY prisma.config.ts ./
# Unduh schema-engine saat build (postinstall dilewati oleh --ignore-scripts) → runtime tetap read-only.
RUN DATABASE_URL="mysql://build:build@localhost:3306/build" npx prisma version >/dev/null
USER node
CMD ["npx", "prisma", "migrate", "deploy"]

# ---------- runtime: hanya production dependency + hasil build, non-root
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app
RUN apk upgrade --no-cache
COPY package.json package-lock.json ./
# --omit=peer/optional: tanpa ini npm ikut memasang prisma CLI, typescript, react, dll. (peerOptional @prisma/client)
RUN npm ci --omit=dev --omit=peer --omit=optional --ignore-scripts --no-audit --no-fund && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* /usr/local/bin/yarn*
# Binary sharp (kompresi foto dokumen) adalah optionalDependency per platform → ambil hasil `npm ci` stage deps (alpine/musl, dari lockfile).
COPY --from=deps /app/node_modules/@img ./node_modules/@img
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz >/dev/null 2>&1 || exit 1
CMD ["node", "dist/main.js"]

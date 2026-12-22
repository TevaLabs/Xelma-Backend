FROM node:22-alpine AS base
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY prisma ./prisma
RUN npx prisma generate
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM base AS runner
ENV NODE_ENV=production
WORKDIR /app

# Install production dependencies only (omit devDependencies)
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY prisma ./prisma
COPY scripts ./scripts
# Reuse the generated client and Prisma CLI with its migration engine.
COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build /app/node_modules/@prisma ./node_modules/@prisma
COPY --from=build /app/node_modules/prisma ./node_modules/prisma
COPY --from=build /app/node_modules/.bin/prisma ./node_modules/.bin/prisma

COPY --from=build /app/dist ./dist
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 3000

# Docker liveness checks run independently of the entrypoint environment.
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD if [ "$API_MODE" = "hackathon" ]; then default_port=3001; default_path=/api/live; \
      else default_port=3000; default_path=/health/live; fi; \
      wget -qO- "http://127.0.0.1:${PORT:-$default_port}${HEALTHCHECK_PATH:-$default_path}" || exit 1

ENTRYPOINT ["/entrypoint.sh"]

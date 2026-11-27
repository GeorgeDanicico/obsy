FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --ignore-scripts

FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json* ./
COPY . .
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000

RUN apk add --no-cache docker-cli \
  && addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 -G nodejs nextjs

COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

# Compose runs the container as the host owner (OBSY_UID, default 1000), not as nextjs, so the app files
# must be world-readable, and Next's runtime cache directory must be writable by any user.
RUN chmod -R a+rX /app \
  && mkdir -p /app/.next/cache \
  && chmod 1777 /app/.next/cache

USER nextjs
EXPOSE 3000

CMD ["node", "server.js"]


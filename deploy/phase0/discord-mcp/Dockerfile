FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server.js ./
USER node
# Small heap keeps RSS low; the workload is a few small queries per request.
CMD ["node", "--max-old-space-size=48", "--max-semi-space-size=1", "server.js"]

# Production image: web process and one-off tasks (migrations, importers).
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# tsx (a dev dependency) runs the TypeScript sources directly, so install everything.
RUN npm ci --include=dev && npm cache clean --force
COPY src ./src
COPY db ./db
COPY scripts ./scripts
COPY tsconfig.json ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["npx", "tsx", "src/server.ts"]

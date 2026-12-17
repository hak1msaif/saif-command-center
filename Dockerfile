# Production image: the Next.js dashboard (web/) plus the TypeScript tooling used for
# one-off tasks on the server (migrations, owner login, importers, syncs).

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY web/package.json web/package-lock.json ./web/
RUN cd web && npm ci --include=dev
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN cd web && npx next build \
 && cp -r .next/static .next/standalone/web/.next/static \
 && if [ -d public ]; then cp -r public .next/standalone/web/public; fi

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
# ffmpeg/ffprobe (Debian package, free): thumbnail fingerprints and video durations for creative matching, and later
# frame/audio extraction for video intelligence. Runs only inside the worker's jobs.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
# Tooling: tsx runs src/ and scripts/ directly (npm run db:migrate, owner:set, sync:*).
COPY --from=build /app/package.json /app/package-lock.json /app/tsconfig.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/src ./src
COPY --from=build /app/db ./db
COPY --from=build /app/scripts ./scripts
# Dashboard server.
COPY --from=build /app/web/.next/standalone ./standalone
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "standalone/web/server.js"]

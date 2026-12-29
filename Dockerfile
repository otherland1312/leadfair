# leadfair server image: the API (with the console) and, with another command, the job worker.
# Node runs the TypeScript sources directly (type stripping); only the console has a build step.
#   docker build -t leadfair .
#   API:     docker run ... leadfair                      (default command)
#   worker:  docker run ... leadfair node apps/api/src/worker.ts
#   schema:  docker run ... leadfair node packages/db/src/bootstrap.ts   (then migrate.ts, sync-setup.ts)
# deploy/docker-compose.yml runs all of them; deploy/smoke.sh checks that the image boots.
ARG NODE_IMAGE=node:26-slim

FROM ${NODE_IMAGE} AS pnpm
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# the pnpm version of the repository (package.json "packageManager")
RUN npm install -g "pnpm@$(node -p "require('./package.json').packageManager.split('@')[1]")" && npm cache clean --force
COPY packages ./packages
COPY connectors ./connectors
COPY apps ./apps

# console build: needs the dev dependencies of the console
FROM pnpm AS console
RUN pnpm install --frozen-lockfile --filter "@leadfair/console..." && pnpm --filter @leadfair/console build

# runtime dependencies of the API, worker and database tools only
FROM pnpm AS prod
RUN pnpm install --frozen-lockfile --prod --filter "@leadfair/api..." --filter "@leadfair/db..."

FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    EDITION=selfhosted \
    HOST=0.0.0.0 \
    PORT=8787
WORKDIR /app
COPY --from=prod /app /app
COPY --from=console /app/apps/console/dist /app/apps/console/dist
USER node
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT||8787}/api/health`).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/api/src/server.ts"]

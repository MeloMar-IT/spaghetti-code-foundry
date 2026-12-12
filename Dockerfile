# The Foundry server image (#1371). The base image is provisional. Its comparison
# is not recorded yet; a person adds it to docs/DESIGN.md (server image section).
# The image holds git, gh and Codex. Claude Code is not in it (#1460); part 3 (#1461) brings it back locally.
# Licence notices are collected in /usr/share/licenses/scf (images/run/notices.sh).
# Stage 1: build and pack, so the image holds exactly the npm package.
FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN mkdir -p /out && npm run build && npm pack --pack-destination /out && mv /out/*.tgz /out/scf.tgz

# Stage 2: unpack the package and install production dependencies only.
FROM node:22-bookworm-slim AS prod
WORKDIR /app
COPY --from=build /out/scf.tgz /tmp/scf.tgz
RUN tar xzf /tmp/scf.tgz --strip-components=1 && rm /tmp/scf.tgz
COPY package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# Stage 3: fetch the GitHub CLI keyring. curl stays out of the final image.
FROM node:22-bookworm-slim AS gh-key
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /githubcli.gpg

# Final stage
FROM node:22-bookworm-slim
ARG CODEX_VERSION=latest
LABEL org.opencontainers.image.source="https://github.com/MeloMar-IT/spaghetti-code-foundry" \
      org.opencontainers.image.licenses="FSL-1.1-MIT" \
      com.spaghetti-code-foundry.licenses="/usr/share/licenses/scf"
COPY --from=gh-key /githubcli.gpg /etc/apt/keyrings/githubcli-archive-keyring.gpg
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends git gh tini \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g "@openai/codex@${CODEX_VERSION}" \
    && npm cache clean --force \
    && mkdir -p /data/.codex && chown -R node:node /data
COPY --from=prod /app /app
RUN ln -s /app/dist/cli.js /usr/local/bin/scf
RUN --mount=type=bind,source=images/run/notices.sh,target=/tmp/scf-notices.sh sh /tmp/scf-notices.sh server
ENV SCF_CONTAINER=1 SCF_HOME=/data CODEX_HOME=/data/.codex SCF_NO_SUPERVISE=1 NODE_ENV=production
WORKDIR /data
EXPOSE 4777
USER node
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 CMD ["scf", "live"]
ENTRYPOINT ["/usr/bin/tini", "--", "scf"]
CMD ["serve", "--port", "4777"]

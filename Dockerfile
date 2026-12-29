# syntax=docker/dockerfile:1
FROM node:22-trixie-slim AS build
WORKDIR /app
# CLAP inference runs on the CPU, so skip onnxruntime's 270 MB CUDA library.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-trixie-slim
# ffmpeg and fpcalc process uploads, python3 runs yt-dlp, and the libraries are pg_dump's.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates ffmpeg libchromaprint-tools liblz4-1 libpq5 libzstd1 python3 \
  && rm -rf /var/lib/apt/lists/*
# Match the server's major version: pg_restore 16 rejects dumps from a newer pg_dump.
COPY --from=pgvector/pgvector:pg16 /usr/lib/postgresql/16/bin/pg_dump /usr/local/bin/
WORKDIR /app
COPY --from=build --chown=node:node /app ./
ADD --chown=node:node --chmod=755 \
  https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp bin/yt-dlp
# New named volumes copy this ownership, which lets the app write to them.
RUN mkdir -p .transformers-cache && chown node:node bin .transformers-cache
USER node
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node_modules/.bin/next", "start"]

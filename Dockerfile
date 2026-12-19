FROM node:24-bookworm-slim
WORKDIR /app
COPY server.mjs view.mjs cloud-worker.mjs classify-repo.mjs score-repo.mjs ./
USER node
CMD ["node","server.mjs"]

FROM node:24-bookworm-slim
WORKDIR /app
COPY server.mjs view.mjs ./
USER node
CMD ["node","server.mjs"]

FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY index.mjs config.mjs signaling.mjs accounts.mjs ./
USER node
CMD ["node", "index.mjs"]

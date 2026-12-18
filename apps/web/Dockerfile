FROM node:22-alpine
WORKDIR /app
RUN corepack enable
COPY apps/web/package.json ./
RUN pnpm install --dangerously-allow-all-builds
COPY apps/web/ ./
EXPOSE 3000
CMD ["pnpm", "dev"]

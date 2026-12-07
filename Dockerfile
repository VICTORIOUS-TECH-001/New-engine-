FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN npm ci --include=dev

COPY . .
RUN npm run build
RUN npm prune --omit=dev

EXPOSE 8787
ENV NODE_ENV=production
CMD ["npm", "run", "start", "--workspace", "@vstudio/api"]

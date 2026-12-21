# AWM web app: API + 3D twin in one Node process. Node 22.18+ runs the TypeScript sources directly.
FROM node:22-alpine
RUN apk add --no-cache postgresql16-client bash
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
ENV PORT=3000 NODE_ENV=production
EXPOSE 3000
CMD ["bash", "scripts/start.sh"]

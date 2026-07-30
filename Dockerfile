FROM node:20-slim

WORKDIR /app

# install node deps (no browser download needed — Obscura is the browser)
COPY package.json package-lock.json* ./
RUN npm install

# copy source + build TS
COPY . .
RUN npx tsc

EXPOSE 3000

CMD ["node", "dist/server.js"]

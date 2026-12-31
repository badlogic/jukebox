FROM node:26.15.1-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src ./src
USER node
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]

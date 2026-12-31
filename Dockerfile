# Only what rarely changes: Node, the dependencies and the supervisor. The app itself is mounted, so that an update
# doesn't replace the container (see run.sh).
FROM node:26.15.1-slim
COPY package.json package-lock.json supervise.sh /
RUN npm ci --omit=dev --ignore-scripts
WORKDIR /app
USER node
CMD ["/supervise.sh"]

FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
COPY src ./src
COPY data ./data
COPY public ./public
ENV PORT=3000 NODE_ENV=production
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://localhost:3000/api/health || exit 1
CMD ["node", "server.js"]

FROM node:24-alpine
WORKDIR /app
COPY server.mjs store.mjs views.mjs source.mjs style.css ui.js README.md Dockerfile gateway.test.mjs .dockerignore .gitignore ./
RUN mkdir data && chown node:node data
USER node
ENV HOST=0.0.0.0 PORT=3000 DATA_DIR=/app/data
VOLUME ["/app/data"]
EXPOSE 3000
CMD ["node","server.mjs"]

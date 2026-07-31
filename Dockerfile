FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
COPY providers ./providers
COPY public ./public
ENV HOST=0.0.0.0 \
    CLAUDE_HOME=/data/claude \
    CODEX_HOME=/data/codex \
    GROK_HOME=/data/grok \
    KIRO_CLI_HOME=/data/kiro-cli
EXPOSE 5089
USER node
CMD ["node", "server.js"]

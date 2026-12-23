# Agente (API) e ponte do WhatsApp: mesma imagem, comandos diferentes. Contexto: raiz do repositório.
ARG NODE_IMAGEM=node:24-bookworm-slim
FROM ${NODE_IMAGEM}

# Chromium do sistema para a ponte (o puppeteer não baixa o dele) e git para a dependência whatsapp-web.js
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation ca-certificates git tini \
 && rm -rf /var/lib/apt/lists/*

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    WHATSAPP_CHROME_PATH=/usr/bin/chromium \
    TZ=America/Fortaleza

WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY db ./db
COPY mocks ./mocks
COPY deploy/agendar.sh ./deploy/agendar.sh

RUN mkdir -p data logs && chown -R node:node /app
USER node
# -g: o sinal vai ao grupo todo; sem ele parava no npm e a ponte morria sem gravar o estado
ENTRYPOINT ["tini", "-g", "--"]
CMD ["npm", "run", "agente"]

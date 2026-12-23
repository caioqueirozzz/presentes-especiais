# CRM, worker de design e worker de vetorização. Contexto: raiz do repositório.
#   --target crm    painel + design:worker
#   --target vetor  design:vetor (leva o Python da vetorização)
ARG NODE_IMAGEM=node:24-bookworm-slim
FROM ${NODE_IMAGEM} AS base
ENV TZ=America/Fortaleza NEXT_TELEMETRY_DISABLED=1
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app/crm
COPY crm/package.json crm/package-lock.json ./
RUN npm ci
COPY crm ./

FROM base AS crm
# O build não fala com o banco; as variáveis de verdade chegam na partida
RUN DATABASE_URL=pglite:memory:// AUTH_SECRET=segredo-so-para-o-build-com-32-caracteres npm run build \
 && mkdir -p data /app/data && chown -R node:node /app
USER node
EXPOSE 3200
ENTRYPOINT ["tini", "-g", "--"]
CMD ["npm", "run", "start"]

FROM base AS vetor
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv libgl1 libglib2.0-0 \
 && rm -rf /var/lib/apt/lists/*
COPY benchmark-vetorizacao/requirements.txt /app/benchmark-vetorizacao/requirements.txt
# torch de CPU: a imagem de produção não tem GPU
RUN python3 -m venv /app/benchmark-vetorizacao/.venv \
 && /app/benchmark-vetorizacao/.venv/bin/pip install --no-cache-dir \
      --extra-index-url https://download.pytorch.org/whl/cpu -r /app/benchmark-vetorizacao/requirements.txt
# Os modelos entram na imagem: a vetorização roda offline. O chown fica na mesma camada para não duplicar o peso.
COPY benchmark-vetorizacao/baixar_modelos.py /app/benchmark-vetorizacao/
RUN /app/benchmark-vetorizacao/.venv/bin/python /app/benchmark-vetorizacao/baixar_modelos.py \
 && chown -R node:node /app/benchmark-vetorizacao/modelos
COPY benchmark-vetorizacao/*.py /app/benchmark-vetorizacao/
RUN mkdir -p data && chown -R node:node /app/crm/data
USER node
ENTRYPOINT ["tini", "-g", "--"]
CMD ["npm", "run", "design:vetor"]

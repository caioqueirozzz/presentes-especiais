#!/bin/sh
# Retenção (LGPD): para o agente e a ponte, apaga o que passou de RETENCAO_DIAS e religa.
# O limpar:dados exige os dois parados; por isso roda no host (cron), não num contêiner ao lado.
#   deploy/retencao.sh             # simula
#   deploy/retencao.sh --executar  # apaga
set -eu
cd "$(dirname "$0")/.."
C="docker compose -f docker-compose.producao.yml"
$C stop ponte agente
trap '$C start agente ponte' EXIT
$C run --rm --no-deps agente npm run limpar:dados -- "$@"

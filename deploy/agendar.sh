#!/bin/sh
# Roda um comando todo dia em HORA (HH:MM, fuso do contêiner). Falha do comando não derruba o agendador.
#   deploy/agendar.sh 03:00 npm run sync:precos
set -u
HORA="$1"; shift
while :; do
  agora=$(date +%s)
  alvo=$(date -d "today $HORA" +%s)
  [ "$alvo" -le "$agora" ] && alvo=$(date -d "tomorrow $HORA" +%s)
  echo "agendador: próxima execução de '$*' em $(date -d "@$alvo" '+%d/%m %H:%M')"
  sleep $((alvo - agora)) & wait $!
  inicio=$(date +%s)
  if "$@"; then echo "agendador: ok em $(( $(date +%s) - inicio ))s"; else echo "agendador: FALHOU (código $?)"; fi
done

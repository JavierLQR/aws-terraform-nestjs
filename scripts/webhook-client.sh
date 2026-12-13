#!/usr/bin/env bash
# Registra el cliente de prueba (la Lambda con URL que hace de "sistema del cliente") como
# webhook de una empresa, con su clave de API, e imprime la respuesta: la URL y, la primera vez,
# el secreto (solo se ve esa vez). Después, cada import de esa empresa que termina le llega
# firmado, y el cliente de prueba lo anota en su buzón (webhook-client-inbox-<entorno>).
#
# Uso: bash scripts/webhook-client.sh <dev|prod> <clave de la empresa>
# Para quitarlo: curl -X DELETE "<api>/webhook" -H "x-api-key: <clave>"
set -euo pipefail

ENV=${1:?indica el entorno: dev o prod}
KEY=${2:?indica la clave de API de la empresa}

cd "$(dirname "$0")/.."
terraform -chdir=infra workspace select "$ENV" >/dev/null
API=$(terraform -chdir=infra output -raw api_url)
URL=$(terraform -chdir=infra output -raw webhook_client_url)

curl -fsS -X PUT "$API/webhook" -H "x-api-key: $KEY" -H 'Content-Type: application/json' \
  --data "{\"url\":\"$URL\"}"
echo

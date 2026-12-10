#!/usr/bin/env bash
# Arranca la web en tu máquina (next dev, en http://localhost:3000) contra la API de un entorno.
# Escribe web/public/config.json con la URL de esa API: el mismo archivo que Terraform deja en
# S3, pero solo para tu máquina (está en el .gitignore de web/).
#   bash scripts/web-dev.sh          contra dev
#   bash scripts/web-dev.sh prod     contra prod
set -euo pipefail

ENV=${1:-dev}

cd "$(dirname "$0")/.."

terraform -chdir=infra workspace select "$ENV" >/dev/null
API=$(terraform -chdir=infra output -raw api_url)
mkdir -p web/public
printf '{ "apiUrl": "%s" }\n' "$API" > web/public/config.json
echo "La web usará la API de $ENV: $API"

cd web
[ -d node_modules ] || npm ci
npm run dev

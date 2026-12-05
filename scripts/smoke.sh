#!/usr/bin/env bash
# Prueba de humo: sube un CSV por la URL pública de la API y espera a que el import termine.
# Comprueba de punta a punta lo que se acaba de desplegar: API Gateway, las dos Lambdas,
# S3, DynamoDB y SQS.
set -euo pipefail

cd "$(dirname "$0")/.."

# Opcional: el entorno a probar (dev o prod). Sin él, usa el workspace seleccionado.
if [ -n "${1:-}" ]; then
  terraform -chdir=infra workspace select "$1" >/dev/null
fi

API=$(terraform -chdir=infra output -raw api_url)
echo "API ($(terraform -chdir=infra workspace show)): $API"

# Lee un campo de un JSON con node, porque jq no está instalado.
field() { node -pe "JSON.parse(require('fs').readFileSync(0, 'utf8')).$1"; }

id=$(curl -fsS -X POST "$API/imports" -H 'Content-Type: text/csv' --data-binary @app/test/productos.csv | field id)
echo "Import creado: $id"

status=""
for _ in $(seq 1 30); do
  status=$(curl -fsS "$API/imports/$id" | field status)
  echo "  estado: $status"
  case "$status" in
    DONE) echo "OK"; exit 0 ;;
    FAILED) break ;;
  esac
  sleep 2
done

echo "El import no llegó a DONE (último estado: $status)" >&2
exit 1

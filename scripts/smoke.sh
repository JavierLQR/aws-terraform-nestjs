#!/usr/bin/env bash
# Prueba de humo: comprueba que la web responde y que el navegador puede llamar a la API
# (CORS), y después sube un CSV por la URL pública de la API y espera a que el import termine.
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

# La web responde, y su config.json apunta a la API de este entorno. Va antes del import
# porque el bucle de abajo termina el script al llegar a DONE.
WEB=$(terraform -chdir=infra output -raw web_url)
html=$(curl -fsS "$WEB/") || { echo "La web no responde en $WEB" >&2; exit 1; }
[[ "$html" == *"<html"* ]] || { echo "La web en $WEB no devuelve una página" >&2; exit 1; }
# Y existen los scripts a los que apunta: si faltara uno, React no arrancaría y el botón se
# quedaría desactivado sin ningún mensaje.
for asset in $(grep -o '/_next/static/[^"\\ ]*' <<<"$html" | sort -u); do
  curl -fsS -o /dev/null "$WEB$asset" || { echo "A la web le falta $asset" >&2; exit 1; }
done
[ "$(curl -fsS "$WEB/config.json" | field apiUrl)" = "$API" ] ||
  { echo "El config.json de la web no apunta a $API" >&2; exit 1; }
echo "Web OK: $WEB"

# Antes de un POST con cabeceras propias, el navegador pregunta a la API (CORS): debe dejarle.
headers=$(curl -fsS -o /dev/null -D - -X OPTIONS "$API/imports" -H "Origin: $WEB" \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,idempotency-key')
grep -qi '^access-control-allow-origin' <<<"$headers" ||
  { echo "La API no responde al CORS del navegador" >&2; exit 1; }
echo "CORS OK"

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

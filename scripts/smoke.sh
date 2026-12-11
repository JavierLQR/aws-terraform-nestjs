#!/usr/bin/env bash
# Prueba de humo: comprueba que la web responde, que el navegador puede llamar a la API (CORS)
# y que la API pide clave; después, con la clave de un cliente temporal, sube un CSV por la URL
# pública de la API y espera a que el import termine.
# Comprueba de punta a punta lo que se acaba de desplegar: API Gateway, las dos Lambdas,
# S3, DynamoDB y SQS.
set -euo pipefail

cd "$(dirname "$0")/.."

# Opcional: el entorno a probar (dev o prod). Sin él, usa el workspace seleccionado.
if [ -n "${1:-}" ]; then
  terraform -chdir=infra workspace select "$1" >/dev/null
fi

API=$(terraform -chdir=infra output -raw api_url)
ENV=$(terraform -chdir=infra workspace show)
echo "API ($ENV): $API"

# Un cliente temporal para la prueba: se da de baja al terminar, salga bien o mal.
KEY=$(bash scripts/api-client.sh "$ENV" create "smoke-$(date +%s)" 2>/dev/null)
trap 'bash scripts/api-client.sh "$ENV" delete "$KEY" 2>/dev/null || true' EXIT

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
  -H 'Access-Control-Request-Headers: content-type,idempotency-key,x-api-key')
grep -qi '^access-control-allow-origin' <<<"$headers" ||
  { echo "La API no responde al CORS del navegador" >&2; exit 1; }
grep -qi '^access-control-allow-headers:.*x-api-key' <<<"$headers" ||
  { echo "La API no deja al navegador mandar x-api-key" >&2; exit 1; }
echo "CORS OK"

# Sin clave, la puerta (API Gateway) no deja pasar: 403. Y el 403 lleva CORS, para que la web
# pueda leerlo y decir que falta la clave.
denied=$(curl -sS -o /dev/null -D - "$API/imports" -H "Origin: $WEB")
grep -q '^HTTP/[0-9.]* 403' <<<"$denied" ||
  { echo "Sin clave, la API no responde 403: $(head -1 <<<"$denied")" >&2; exit 1; }
grep -qi '^access-control-allow-origin' <<<"$denied" ||
  { echo "El 403 de la puerta no lleva CORS" >&2; exit 1; }
echo "Sin clave: 403 OK"

id=$(curl -fsS -X POST "$API/imports" -H "x-api-key: $KEY" -H 'Content-Type: text/csv' \
  --data-binary @app/test/productos.csv | field id)
echo "Import creado: $id"

status=""
for _ in $(seq 1 30); do
  status=$(curl -fsS -H "x-api-key: $KEY" "$API/imports/$id" | field status)
  echo "  estado: $status"
  case "$status" in
    DONE | FAILED) break ;;
  esac
  sleep 2
done
[ "$status" = DONE ] || { echo "El import no llegó a DONE (último estado: $status)" >&2; exit 1; }

# La lista del cliente (índice by-client-date): su único import es el de arriba. Si el código
# desplegado no sabe usar los índices de la tabla (por ejemplo, tras volver a una versión
# anterior a esta infra), falla aquí en vez de dar el entorno por sano. El índice se pone al
# día un instante después, así que se reintenta unos segundos.
listed=""
for _ in $(seq 1 10); do
  listed=$(curl -fsS -H "x-api-key: $KEY" "$API/imports?limit=1" | field 'items[0]?.id' 2>/dev/null) || listed=""
  [ "$listed" = "$id" ] && break
  sleep 1
done
[ "$listed" = "$id" ] || { echo "La lista del cliente no trae su import (trae: ${listed:-nada})" >&2; exit 1; }
echo "Lista: OK"

# La subida directa: la API da un permiso firmado, el archivo va directo a S3 con un formulario
# (los campos firmados primero, el archivo al final) y S3 avisa para que el import arranque.
upload=$(curl -fsS -X POST "$API/imports/uploads" -H "x-api-key: $KEY")
direct=$(field id <<<"$upload")
form=()
while IFS= read -r pair; do form+=(--form-string "$pair"); done < <(
  node -e 'const { fields } = JSON.parse(require("fs").readFileSync(0, "utf8")).upload;
    for (const [name, value] of Object.entries(fields)) console.log(`${name}=${value}`);' <<<"$upload"
)
code=$(curl -s -o /dev/null -w '%{http_code}' "${form[@]}" \
  -F "file=@app/test/productos.csv;type=text/csv" "$(field upload.url <<<"$upload")")
[ "$code" = 204 ] || { echo "S3 no aceptó la subida directa (HTTP $code)" >&2; exit 1; }
status=""
for _ in $(seq 1 30); do
  status=$(curl -fsS -H "x-api-key: $KEY" "$API/imports/$direct" | field status)
  case "$status" in
    DONE | FAILED) break ;;
  esac
  sleep 2
done
[ "$status" = DONE ] || { echo "La subida directa no llegó a DONE (último estado: $status)" >&2; exit 1; }
echo "Subida directa: OK"

# La baja: después de dar de baja al cliente, su clave ya no abre la puerta (403).
bash scripts/api-client.sh "$ENV" delete "$KEY" 2>/dev/null
trap - EXIT
code=$(curl -s -o /dev/null -w '%{http_code}' -H "x-api-key: $KEY" "$API/imports/$id")
[ "$code" = 403 ] || { echo "Tras dar de baja la clave, la API responde $code en vez de 403" >&2; exit 1; }
echo "Baja: 403 OK"
echo "OK"

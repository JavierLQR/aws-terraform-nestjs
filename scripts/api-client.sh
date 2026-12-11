#!/usr/bin/env bash
# Da de alta o de baja a una empresa cliente de la API (paso 13).
#   create <cliente>  genera su clave, la registra en API Gateway con el plan de uso del entorno
#                     y guarda su huella en la tabla. Enseña la clave UNA sola vez: la clave
#                     entera no se guarda en ningún sitio nuestro, solo su huella (SHA-256).
#   delete <clave>    la da de baja en API Gateway y en la tabla.
# La clave sale sola por la salida estándar, para poder capturarla: KEY=$(… create acme).
# Los mensajes van por la de errores.
# Uso: bash scripts/api-client.sh <dev|prod> create <cliente>
#      bash scripts/api-client.sh <dev|prod> delete <clave>
set -euo pipefail

ENV=${1:?indica el entorno: dev o prod}
STEP=${2:?indica el paso: create o delete}
ARG=${3:?indica el cliente (create) o la clave (delete)}

# Credenciales de mentira: solo se habla con LocalStack.
aws_local() {
  AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 \
    aws --endpoint-url http://localhost:4566 "$@"
}

TABLE="csv-imports-$ENV"
# La huella: SHA-256 en hex, igual que hashApiKey en app/src/auth/api-keys.ts.
hash_of() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
item_key() { printf '{"PK":{"S":"APIKEY#%s"},"SK":{"S":"META"}}' "$1"; }
usage_plan_id() {
  aws_local apigateway get-usage-plans --query "items[?name=='imports-standard-$ENV'].id" --output text
}

# Saca una clave de la puerta: primero del plan de uso y después la borra. En ese orden porque si
# se borra una clave que se llegó a usar sin sacarla antes del plan, LocalStack responde 500 a
# quien la siga usando. Se puede repetir: cada paso mira antes si queda algo por hacer.
remove_from_gateway() {
  local key_id=$1 plan
  plan=$(usage_plan_id)
  if [ -n "$(aws_local apigateway get-usage-plan-keys --usage-plan-id "$plan" \
    --query "items[?id=='$key_id'].id" --output text)" ]; then
    aws_local apigateway delete-usage-plan-key --usage-plan-id "$plan" --key-id "$key_id" >/dev/null
  fi
  if [ -n "$(aws_local apigateway get-api-keys --query "items[?id=='$key_id'].id" --output text)" ]; then
    aws_local apigateway delete-api-key --api-key "$key_id" >/dev/null
  fi
}

case "$STEP" in
  create)
    [[ "$ARG" =~ ^[a-z0-9-]{1,40}$ ]] ||
      { echo "El cliente va en minúsculas, números y guiones (por ejemplo: acme)" >&2; exit 1; }
    PLAN=$(usage_plan_id)
    [ -n "$PLAN" ] || { echo "No existe el plan de uso imports-standard-$ENV: ¿está desplegado?" >&2; exit 1; }

    KEY="cli_$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')" # 32 bytes al azar
    HASH=$(hash_of "$KEY")
    KEY_ID=""
    finished=0
    # Si algo falla (o se corta con Ctrl-C) antes de terminar, se deshace lo creado: no quedan
    # claves a medias. Con trap EXIT, porque un fallo dentro de aws_local no dispara un trap ERR.
    undo() {
      [ "$finished" = 1 ] && return
      echo "El alta falló a medias: se deshace lo creado." >&2
      [ -z "$KEY_ID" ] || remove_from_gateway "$KEY_ID" || true
      aws_local dynamodb delete-item --table-name "$TABLE" --key "$(item_key "$HASH")" >/dev/null 2>&1 || true
    }
    trap undo EXIT

    # ponytail: la clave pasa por la línea de comandos (visible en ps un instante). En un servidor
    # compartido, mejor --cli-input-json con un archivo temporal.
    KEY_ID=$(aws_local apigateway create-api-key --name "$ARG" --enabled --value "$KEY" --query id --output text)
    aws_local apigateway create-usage-plan-key --usage-plan-id "$PLAN" --key-id "$KEY_ID" --key-type API_KEY >/dev/null
    aws_local dynamodb put-item --table-name "$TABLE" --item "$(printf \
      '{"PK":{"S":"APIKEY#%s"},"SK":{"S":"META"},"entity":{"S":"ApiKey"},"clientId":{"S":"%s"},"apiGatewayKeyId":{"S":"%s"},"createdAt":{"S":"%s"}}' \
      "$HASH" "$ARG" "$KEY_ID" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)")"
    finished=1

    echo "Cliente $ARG dado de alta en $ENV. Su clave (guárdala: no se vuelve a mostrar):" >&2
    echo "$KEY"
    ;;
  delete)
    HASH=$(hash_of "$ARG")
    KEY_ID=$(aws_local dynamodb get-item --table-name "$TABLE" --key "$(item_key "$HASH")" \
      --query Item.apiGatewayKeyId.S --output text)
    [ -n "$KEY_ID" ] && [ "$KEY_ID" != None ] ||
      { echo "Esa clave no está dada de alta en $ENV" >&2; exit 1; }
    # Primero la puerta y al final la huella: si algo falla por el camino, repetir el delete lo
    # termina, porque la huella sigue diciendo qué clave de API Gateway era.
    remove_from_gateway "$KEY_ID"
    aws_local dynamodb delete-item --table-name "$TABLE" --key "$(item_key "$HASH")"
    echo "Clave dada de baja en $ENV." >&2
    ;;
  *)
    echo "Paso desconocido: $STEP (usa create o delete)" >&2
    exit 1
    ;;
esac

#!/usr/bin/env bash
# Le pregunta al autorizador de un entorno si una clave pasa, como lo haría API Gateway, y
# enseña lo que le llega y lo que responde. Sirve para verlo trabajar: el LocalStack de este
# proyecto no lo llama en la puerta (ver infra/auth.tf).
# Uso: bash scripts/try-authorizer.sh <dev|prod> <clave>
set -euo pipefail

ENV=${1:?indica el entorno: dev o prod}
KEY=${2:?indica la clave a probar}

cd "$(dirname "$0")/.."

aws_local() {
  AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 \
    aws --endpoint-url http://localhost:4566 "$@"
}

terraform -chdir=infra workspace select "$ENV" >/dev/null
API=$(terraform -chdir=infra output -raw api_url) # http://<api>.execute-api…/<entorno>
API_ID=$(sed -E 's#^https?://([^.]+)\..*#\1#' <<<"$API")
ARN="arn:aws:execute-api:us-east-1:000000000000:$API_ID/$ENV/POST/imports"

OUT=$(mktemp)
trap 'rm -f "$OUT"' EXIT

# Lo que manda API Gateway: la clave (como "token") y qué se quiere hacer. La clave se enseña
# recortada.
echo "Lo que le llega al autorizador:"
printf '  { "type": "TOKEN", "authorizationToken": "%s…", "methodArn": "%s" }\n' "${KEY:0:8}" "$ARN"

aws_local lambda invoke --function-name "imports-authorizer-$ENV" --cli-binary-format raw-in-base64-out \
  --payload "$(printf '{"type":"TOKEN","authorizationToken":"%s","methodArn":"%s"}' "$KEY" "$ARN")" \
  "$OUT" >/dev/null

echo "Lo que responde:"
python3 -m json.tool "$OUT" | sed 's/^/  /'

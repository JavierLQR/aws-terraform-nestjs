#!/usr/bin/env bash
# Sube app/function.zip y la build de la web (web/out) al bucket de artefactos, con el commit
# como nombre: s3://csv-imports-artifacts/<commit>.zip y .../web/<commit>/. Crea el bucket si
# no existe. Un artefacto nunca se sobrescribe: si el de ese commit ya está, se deja como está.
# Uso: bash scripts/upload-artifact.sh <commit>
set -euo pipefail

VERSION=${1:?indica el commit: bash scripts/upload-artifact.sh <commit>}
BUCKET=csv-imports-artifacts

cd "$(dirname "$0")/.."

# Credenciales de mentira: solo se habla con LocalStack.
aws_local() {
  AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 \
    aws --endpoint-url http://localhost:4566 "$@"
}

aws_local s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1 ||
  aws_local s3api create-bucket --bucket "$BUCKET" >/dev/null

if aws_local s3api head-object --bucket "$BUCKET" --key "$VERSION.zip" >/dev/null 2>&1; then
  echo "Ya existe: s3://$BUCKET/$VERSION.zip (no se vuelve a subir)"
else
  aws_local s3 cp app/function.zip "s3://$BUCKET/$VERSION.zip" --only-show-errors
  echo "Subido: s3://$BUCKET/$VERSION.zip"
fi

# La web de esta versión. El config.json de cada entorno no viaja aquí: lo escribe Terraform.
WEB="s3://$BUCKET/web/$VERSION/"
if [ ! -d web/out ]; then
  echo "Sin build de la web (web/out): no se sube"
elif aws_local s3api head-object --bucket "$BUCKET" --key "web/$VERSION/index.html" >/dev/null 2>&1; then
  echo "Ya existe: $WEB (no se vuelve a subir)"
else
  aws_local s3 cp web/out "$WEB" --recursive --exclude config.json --only-show-errors
  echo "Subido: $WEB"
fi

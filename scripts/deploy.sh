#!/usr/bin/env bash
# Despliega en un entorno una versión ya construida: el zip de ese commit en S3.
#   bash scripts/deploy.sh dev <commit>
#   bash scripts/deploy.sh prod <commit>     también para volver atrás en prod
set -euo pipefail

ENV=${1:?indica el entorno: dev o prod}
VERSION=${2:?indica el commit a desplegar}

case "$ENV" in
  dev | prod) ;;
  *)
    echo "Entorno desconocido: $ENV (usa dev o prod)" >&2
    exit 1
    ;;
esac

# Credenciales de mentira: solo se habla con LocalStack.
aws_local() {
  AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 \
    aws --endpoint-url http://localhost:4566 "$@"
}

cd "$(dirname "$0")/../infra"

terraform init -input=false
# Cada entorno es un workspace de Terraform, con su propio state en el bucket.
terraform workspace select -or-create "$ENV"
terraform plan -input=false -var app_version="$VERSION" -out=tfplan
terraform apply -input=false tfplan

# La web de esta versión, del almacén de artefactos al bucket web del entorno. config.json no
# se toca nunca, es el de Terraform. Así, desplegar una versión (también en un rollback)
# cambia a la vez las Lambdas y la web.
if aws_local s3api head-object --bucket csv-imports-artifacts --key "web/$VERSION/index.html" >/dev/null 2>&1; then
  SRC="s3://csv-imports-artifacts/web/$VERSION/"
  DEST="s3://csv-imports-web-$ENV/"
  # Primero cp, que copia siempre todo. Si copiara sync, en un rollback se saltaría los archivos
  # del mismo tamaño (el destino es más nuevo) y dejaría el index.html de la otra versión
  # apuntando a scripts que ya no están. Después, sync --delete solo borra lo que sobra.
  aws_local s3 cp "$SRC" "$DEST" --recursive --exclude config.json --only-show-errors
  aws_local s3 sync "$SRC" "$DEST" --delete --exclude config.json --only-show-errors
  echo "Web de $ENV: versión $VERSION"
else
  echo "Aviso: la versión $VERSION no tiene build de la web; la web de $ENV no cambia" >&2
fi

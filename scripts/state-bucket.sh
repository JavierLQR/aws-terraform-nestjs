#!/usr/bin/env bash
# Crea en LocalStack el bucket donde Terraform guarda su state, si todavía no existe.
# Tiene que ir antes de "terraform init": Terraform no puede crear el bucket
# que necesita para arrancar.
set -euo pipefail

BUCKET=terraform-state

# Credenciales de mentira: solo se habla con LocalStack.
aws_local() {
  AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 \
    aws --endpoint-url http://localhost:4566 "$@"
}

if aws_local s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1; then
  echo "El bucket $BUCKET ya existe"
else
  aws_local s3api create-bucket --bucket "$BUCKET" >/dev/null
  echo "Bucket $BUCKET creado"
fi

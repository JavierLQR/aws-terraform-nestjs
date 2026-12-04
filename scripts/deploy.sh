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

cd "$(dirname "$0")/../infra"

terraform init -input=false
# Cada entorno es un workspace de Terraform, con su propio state en el bucket.
terraform workspace select -or-create "$ENV"
terraform plan -input=false -var app_version="$VERSION" -out=tfplan
terraform apply -input=false tfplan

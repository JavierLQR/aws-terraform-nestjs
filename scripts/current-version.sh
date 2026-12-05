#!/usr/bin/env bash
# Imprime el commit desplegado en un entorno, o nada si todavía no hay nada desplegado.
# Uso: bash scripts/current-version.sh <dev|prod>
set -euo pipefail

ENV=${1:?indica el entorno: dev o prod}

cd "$(dirname "$0")/../infra"

terraform init -input=false >/dev/null
# Si el entorno aún no existe, no hay versión que recordar.
terraform workspace select "$ENV" >/dev/null 2>&1 || exit 0
terraform output -raw app_version 2>/dev/null || true

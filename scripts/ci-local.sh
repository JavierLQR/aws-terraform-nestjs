#!/usr/bin/env bash
# Corre el pipeline (.github/workflows/ci.yml) en tu máquina con act.
#   bash scripts/ci-local.sh                 como un push a main: CI y despliegue en tu LocalStack
#   bash scripts/ci-local.sh pull_request    como un pull request: solo el CI
set -euo pipefail

cd "$(dirname "$0")/.."

EVENT=${1:-push}

# Solo se despliega desde main, como en GitHub, donde un push a otra rama no despliega.
# act no respeta el filtro de ramas del workflow, así que lo comprobamos aquí.
if [ "$EVENT" = push ] && [ "$(git branch --show-current)" != main ]; then
  echo "Solo se despliega desde main. En esta rama, verifica con: bash scripts/ci-local.sh pull_request" >&2
  exit 1
fi

# Un push despliega el zip con el nombre del commit actual. Con cambios sin commit,
# ese nombre mentiría: diría un commit, pero llevaría otro código.
if [ "$EVENT" = push ] && [ -n "$(git status --porcelain)" ]; then
  echo "Hay cambios sin commit: haz commit antes de desplegar." >&2
  echo "Para solo verificar: bash scripts/ci-local.sh pull_request" >&2
  exit 1
fi

# -P ubuntu-latest=-self-hosted: los pasos corren directamente en tu máquina, no en un
#   contenedor, así que usan tu Docker y llegan a LocalStack en localhost:4566.
# --secret-file .env: de ahí sale secrets.LOCALSTACK_AUTH_TOKEN.
# --artifact-server-path: hace de almacén de artefactos de GitHub, para que el zip
#   que construye el job ci le llegue al job cd.
act "$EVENT" -P ubuntu-latest=-self-hosted --secret-file .env \
  --artifact-server-path "$HOME/.cache/act/artifacts"

#!/usr/bin/env bash
# Corre el pipeline (.github/workflows/ci.yml) en tu máquina con act.
#   bash scripts/ci-local.sh                 como un push a main: verifica y despliega en tu LocalStack
#   bash scripts/ci-local.sh pull_request    como un pull request: solo verifica
set -euo pipefail

cd "$(dirname "$0")/.."

# -P ubuntu-latest=-self-hosted: los pasos corren directamente en tu máquina, no en un
#   contenedor, así que usan tu Docker y llegan a LocalStack en localhost:4566.
# --secret-file .env: de ahí sale secrets.LOCALSTACK_AUTH_TOKEN.
act "${1:-push}" -P ubuntu-latest=-self-hosted --secret-file .env

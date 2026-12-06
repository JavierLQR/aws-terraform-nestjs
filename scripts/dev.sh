#!/usr/bin/env bash
# Prueba tu commit actual en dev sin pasar por el PR: construye el zip y la web, los sube con
# el nombre del commit, despliega dev y corre la prueba de humo. Cualquier cambio, de
# Terraform o de código, llega a dev así. Para main y prod está el pipeline (ci-local.sh).
#   bash scripts/dev.sh
set -euo pipefail

cd "$(dirname "$0")/.."

# El zip se llama como el commit y nunca se sobrescribe. Con cambios sin commit, ese zip
# llevaría código que no es del commit, y se quedaría así.
if [ -n "$(git status --porcelain)" ]; then
  echo "Tienes cambios sin commit: haz el commit primero (git status)." >&2
  exit 1
fi

VERSION=$(git rev-parse HEAD)

bash scripts/state-bucket.sh # por si LocalStack se acaba de levantar, vacío
(cd app && npm run build:lambda)
(cd web && npm ci && npm run build)
bash scripts/upload-artifact.sh "$VERSION"
bash scripts/deploy.sh dev "$VERSION"
bash scripts/smoke.sh dev

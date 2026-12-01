#!/usr/bin/env bash
# Prepara la carpeta .lambda/ con lo que se sube a AWS Lambda:
# el código compilado y solo las dependencias de producción.
set -euo pipefail

# Siempre trabaja desde app/, se llame desde donde se llame.
cd "$(dirname "$0")/.."

echo "1/3 Compilando TypeScript..."
npm run build

echo "2/3 Preparando la carpeta .lambda/..."
rm -rf .lambda
mkdir .lambda
cp -r dist package.json package-lock.json .lambda/

echo "3/3 Instalando solo las dependencias de producción..."
npm ci --omit=dev --prefix .lambda --no-audit --no-fund

echo "Listo: .lambda/ ocupa $(du -sh .lambda | cut -f1)"

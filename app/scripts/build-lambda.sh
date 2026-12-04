#!/usr/bin/env bash
# Prepara el paquete de la Lambda: compila, deja en .lambda/ el código y solo las
# dependencias de producción, y lo comprime en function.zip, que es lo que se sube a S3.
set -euo pipefail

# Siempre trabaja desde app/, se llame desde donde se llame.
cd "$(dirname "$0")/.."

echo "1/4 Compilando TypeScript..."
npm run build

echo "2/4 Preparando la carpeta .lambda/..."
rm -rf .lambda
mkdir .lambda
cp -r dist package.json package-lock.json .lambda/

echo "3/4 Instalando solo las dependencias de producción..."
npm ci --omit=dev --prefix .lambda --no-audit --no-fund

echo "4/4 Comprimiendo en function.zip..."
# Con Python porque zip no viene instalado en tu WSL; en GitHub también hay Python.
python3 - <<'PY'
import os, zipfile
with zipfile.ZipFile('function.zip', 'w', zipfile.ZIP_DEFLATED) as zf:
    for root, _, files in os.walk('.lambda'):
        for name in files:
            path = os.path.join(root, name)
            zf.write(path, os.path.relpath(path, '.lambda'))
PY

echo "Listo: function.zip ocupa $(du -h function.zip | cut -f1)"

#!/usr/bin/env bash
# Cambia el secreto con el que se firman los webhooks de un entorno, sin cortar los avisos:
#   start   genera un secreto nuevo. El mensajero firma con el nuevo y con el viejo (cada
#           aviso lleva dos firmas), así que el cliente los acepta tenga el que tenga.
#   finish  cuando el cliente ya usa el nuevo, el mensajero deja de firmar con el viejo.
# En la vida real, entre start y finish le das el secreto nuevo al cliente y esperas a que lo
# cambie. Aquí el cliente es el de prueba, y este script lo cambia en el start.
# Uso: bash scripts/rotate-webhook-secret.sh <dev|prod> <start|finish>
set -euo pipefail

ENV=${1:?indica el entorno: dev o prod}
STEP=${2:?indica el paso: start o finish}

# Credenciales de mentira: solo se habla con LocalStack.
aws_local() {
  AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 \
    aws --endpoint-url http://localhost:4566 "$@"
}

SIGNING="/csv-imports/$ENV/webhook/signing-secrets" # con los que firma el mensajero
CLIENT="/csv-imports/$ENV/webhook/client-secret"    # la copia del cliente de prueba

# Los secretos nunca se muestran en pantalla: solo se leen y se escriben.
read_param() {
  aws_local ssm get-parameter --name "$1" --with-decryption --query Parameter.Value --output text
}
# ponytail: el valor pasa por la línea de comandos (visible en ps un instante). En un servidor
# compartido, mejor --cli-input-json con un archivo temporal.
write_param() {
  aws_local ssm put-parameter --name "$1" --type SecureString --overwrite --value "$2" >/dev/null
}

CURRENT=$(read_param "$SIGNING")

case "$STEP" in
  start)
    if [ "$(wc -w <<<"$CURRENT")" -gt 1 ]; then
      echo "Ya hay un cambio de secreto a medias: termínalo con 'finish' antes de empezar otro."
      exit 1
    fi
    NEW="whsec_$(head -c 32 /dev/urandom | base64)" # 32 bytes al azar
    write_param "$SIGNING" "$NEW $CURRENT"           # el nuevo primero
    write_param "$CLIENT" "$NEW"
    echo "Empezado: cada aviso lleva dos firmas (nueva y vieja) y el cliente usa la nueva."
    echo "Cuando el cliente ya no use la vieja: bash scripts/rotate-webhook-secret.sh $ENV finish"
    ;;
  finish)
    write_param "$SIGNING" "${CURRENT%% *}" # se queda solo con el primero: el nuevo
    echo "Terminado: cada aviso lleva solo la firma nueva."
    ;;
  *)
    echo "Paso desconocido: $STEP (usa start o finish)"
    exit 1
    ;;
esac

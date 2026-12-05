#!/usr/bin/env bash
# Muestra las notificaciones nuevas de un buzón, hasta 10 por vez, y las borra después,
# como un email ya leído.
#   bash scripts/notifications.sh <dev|prod> team    lo que le llega al equipo: solo fallos
#   bash scripts/notifications.sh <dev|prod> user    lo que le llega al usuario: cómo terminó
set -euo pipefail

ENV=${1:?indica el entorno: dev o prod}
WHO=${2:?indica el buzón: team o user}

case "$WHO" in
  team | user) ;;
  *)
    echo "Buzón desconocido: $WHO (usa team o user)" >&2
    exit 1
    ;;
esac

# Credenciales de mentira: solo se habla con LocalStack.
aws_local() {
  AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 \
    aws --endpoint-url http://localhost:4566 "$@"
}

URL=$(aws_local sqs get-queue-url --queue-name "$WHO-inbox-$ENV" --query QueueUrl --output text)
BATCH=$(mktemp)
HANDLES=$(mktemp)
trap 'rm -f "$BATCH" "$HANDLES"' EXIT

# 10 es el máximo que entrega SQS de una lectura.
aws_local sqs receive-message --queue-url "$URL" --max-number-of-messages 10 \
  --wait-time-seconds 1 --output json > "$BATCH"

# Cada mensaje es un evento de EventBridge: ImportCompleted o ImportFailed.
python3 - "$BATCH" "$HANDLES" <<'PY'
import json, sys

raw = open(sys.argv[1]).read().strip()
messages = json.loads(raw).get("Messages", []) if raw else []

with open(sys.argv[2], "w") as handles:
    for m in messages:
        handles.write(m["ReceiptHandle"] + "\n")

events = [json.loads(m["Body"]) for m in messages]
for e in sorted(events, key=lambda e: e["time"]):
    d = e["detail"]
    if e["detail-type"] == "ImportCompleted":
        summary = f'{d["imported"]} de {d["total"]} filas importadas, {d["rejected"]} rechazadas'
    else:
        summary = d["reason"]
    print(f'{e["time"]}  {e["detail-type"]:<15}  {d["importId"]}  {summary}')

if not events:
    print("No hay notificaciones nuevas.")
PY

# Ya leídas: se borran del buzón.
while read -r handle; do
  aws_local sqs delete-message --queue-url "$URL" --receipt-handle "$handle"
done < "$HANDLES"

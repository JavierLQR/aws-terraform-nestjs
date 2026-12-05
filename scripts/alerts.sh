#!/usr/bin/env bash
# Muestra los avisos nuevos de las alarmas de un entorno, hasta 10 por vez. Los lee del
# buzón al que los entrega SNS y los borra después, como un email ya leído.
# Uso: bash scripts/alerts.sh <dev|prod>
set -euo pipefail

ENV=${1:?indica el entorno: dev o prod}

# Credenciales de mentira: solo se habla con LocalStack.
aws_local() {
  AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 \
    aws --endpoint-url http://localhost:4566 "$@"
}

URL=$(aws_local sqs get-queue-url --queue-name "alerts-inbox-$ENV" --query QueueUrl --output text)
BATCH=$(mktemp)
HANDLES=$(mktemp)
trap 'rm -f "$BATCH" "$HANDLES"' EXIT

# 10 es el máximo que entrega SQS de una lectura.
aws_local sqs receive-message --queue-url "$URL" --max-number-of-messages 10 \
  --wait-time-seconds 1 --output json > "$BATCH"

# Cada mensaje es el sobre de SNS, con el aviso de CloudWatch dentro.
python3 - "$BATCH" "$HANDLES" <<'PY'
import json, sys

raw = open(sys.argv[1]).read().strip()
messages = json.loads(raw).get("Messages", []) if raw else []

with open(sys.argv[2], "w") as handles:
    for m in messages:
        handles.write(m["ReceiptHandle"] + "\n")

alerts = [json.loads(json.loads(m["Body"])["Message"]) for m in messages]
for a in sorted(alerts, key=lambda a: a["StateChangeTime"]):
    print(f'{a["StateChangeTime"][:19]}  {a["AlarmName"]:<20}  {a["OldStateValue"]} → {a["NewStateValue"]}')

if not alerts:
    print("No hay avisos nuevos.")
PY

# Ya leídos: se borran del buzón.
while read -r handle; do
  aws_local sqs delete-message --queue-url "$URL" --receipt-handle "$handle"
done < "$HANDLES"

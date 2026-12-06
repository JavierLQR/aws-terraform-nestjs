#!/usr/bin/env bash
# Muestra, en orden, los cambios que DynamoDB fue anotando en el stream de la tabla imports:
# un INSERT cuando se crea un import o una fila rechazada, y un MODIFY cada vez que un import
# cambia. Solo lee, no borra nada.
#   bash scripts/stream.sh <dev|prod>
set -euo pipefail

ENV=${1:?indica el entorno: dev o prod}

# Credenciales de mentira: solo se habla con LocalStack.
aws_local() {
  AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 \
    aws --endpoint-url http://localhost:4566 "$@"
}

# El stream es parte de la tabla: si está prendido, la tabla dice cuál es.
STREAM=$(aws_local dynamodb describe-table --table-name "csv-imports-$ENV" \
  --query 'Table.LatestStreamArn' --output text)
if [ "$STREAM" = "None" ]; then
  echo "La tabla csv-imports-$ENV no tiene el stream prendido (stream_enabled en infra/storage.tf)" >&2
  exit 1
fi

RECORDS=$(mktemp)
trap 'rm -f "$RECORDS"' EXIT

# Un stream se reparte en shards (trozos). Cada uno se lee desde lo más antiguo que guarda,
# es decir, los cambios de las últimas 24 horas.
# ponytail: una sola lectura por shard (hasta 1000 cambios), de sobra para mirarlo a mano.
for SHARD in $(aws_local dynamodbstreams describe-stream --stream-arn "$STREAM" \
  --query 'StreamDescription.Shards[].ShardId' --output text); do
  ITERATOR=$(aws_local dynamodbstreams get-shard-iterator --stream-arn "$STREAM" \
    --shard-id "$SHARD" --shard-iterator-type TRIM_HORIZON --query ShardIterator --output text)
  aws_local dynamodbstreams get-records --shard-iterator "$ITERATOR" \
    --query 'Records' --output json >> "$RECORDS"
done

python3 - "$RECORDS" <<'PY'
import json, sys
from datetime import datetime

# Cada shard dejó su lista de cambios en el archivo, una detrás de otra.
raw = open(sys.argv[1]).read()
decoder = json.JSONDecoder()
records, pos = [], 0
while True:
    while pos < len(raw) and raw[pos].isspace():
        pos += 1
    if pos == len(raw):
        break
    batch, pos = decoder.raw_decode(raw, pos)
    records += batch or []

def clock(value):
    # El CLI de AWS v2 da la hora en ISO 8601; el v1, en segundos desde 1970.
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value).strftime("%H:%M:%S")
    return datetime.fromisoformat(value).strftime("%H:%M:%S")

def status(image):
    # Formato crudo de DynamoDB: { "status": { "S": "DONE" } }, S = texto.
    return (image or {}).get("status", {}).get("S")

# En orden de llegada. Los cambios de un mismo import caen siempre en el mismo shard, en orden.
records.sort(key=lambda r: (r["dynamodb"]["ApproximateCreationDateTime"],
                            int(r["dynamodb"]["SequenceNumber"])))

for r in records:
    d = r["dynamodb"]
    image = d.get("NewImage") or d.get("OldImage") or {}
    entity = image.get("entity", {}).get("S", "?")
    import_id = d["Keys"]["PK"]["S"].removeprefix("IMPORT#")
    if entity == "Import":
        old, new = status(d.get("OldImage")), status(d.get("NewImage"))
        detail = {"INSERT": f"status: {new}", "MODIFY": f"status: {old} → {new}"}.get(r["eventName"], "borrado")
    else:
        detail = f'línea {image.get("line", {}).get("N", "?")}' + (" (borrada)" if r["eventName"] == "REMOVE" else "")
    print(f'{clock(d["ApproximateCreationDateTime"])}  {r["eventName"]:<6}  {entity:<11}  {import_id}  {detail}')

if not records:
    print("El stream no tiene cambios todavía: crea un import, por ejemplo con bash scripts/smoke.sh dev")
PY

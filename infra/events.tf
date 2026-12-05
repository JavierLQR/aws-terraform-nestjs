# Eventos de negocio: el worker cuenta qué pasó con cada import, y EventBridge
# reparte cada evento a quien le interesa.
#   worker → bus "imports-<entorno>" → reglas → buzones (en AWS real: Slack, email...)

resource "aws_cloudwatch_event_bus" "imports" {
  name = "imports-${local.environment}"
}

# ── Buzones ────────────────────────────────────────────────────
# En AWS real, el del equipo sería un canal de Slack y el del usuario un email.
# Aquí son colas que se leen con: bash scripts/notifications.sh <entorno> <team|user>
resource "aws_sqs_queue" "team_inbox" {
  name = "team-inbox-${local.environment}"
}

resource "aws_sqs_queue" "user_inbox" {
  name = "user-inbox-${local.environment}"
}

# ── Reglas: qué evento va a qué buzón ──────────────────────────
# Al equipo, solo los fallos: avisar de cada éxito sería ruido.
resource "aws_cloudwatch_event_rule" "import_failed" {
  name           = "import-failed-${local.environment}"
  event_bus_name = aws_cloudwatch_event_bus.imports.name

  event_pattern = jsonencode({
    source        = ["csv-imports"]
    "detail-type" = ["ImportFailed"]
  })
}

# Al usuario, cómo terminó su import, bien o mal.
resource "aws_cloudwatch_event_rule" "import_finished" {
  name           = "import-finished-${local.environment}"
  event_bus_name = aws_cloudwatch_event_bus.imports.name

  event_pattern = jsonencode({
    source        = ["csv-imports"]
    "detail-type" = ["ImportCompleted", "ImportFailed"]
  })
}

resource "aws_cloudwatch_event_target" "team_inbox" {
  rule           = aws_cloudwatch_event_rule.import_failed.name
  event_bus_name = aws_cloudwatch_event_bus.imports.name
  arn            = aws_sqs_queue.team_inbox.arn
}

resource "aws_cloudwatch_event_target" "user_inbox" {
  rule           = aws_cloudwatch_event_rule.import_finished.name
  event_bus_name = aws_cloudwatch_event_bus.imports.name
  arn            = aws_sqs_queue.user_inbox.arn
}

# Igual que con SNS: cada cola tiene que dejar que su regla le escriba.
resource "aws_sqs_queue_policy" "team_inbox" {
  queue_url = aws_sqs_queue.team_inbox.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.team_inbox.arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_cloudwatch_event_rule.import_failed.arn } }
    }]
  })
}

resource "aws_sqs_queue_policy" "user_inbox" {
  queue_url = aws_sqs_queue.user_inbox.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.user_inbox.arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_cloudwatch_event_rule.import_finished.arn } }
    }]
  })
}

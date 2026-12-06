# Alarmas: avisan cuando algo va mal, sin que tengas que estar mirando.
#   métrica (SQS, Lambda) → alarma (CloudWatch) → tema SNS "alerts-<entorno>" → buzón

# ── A dónde van los avisos ─────────────────────────────────────
resource "aws_sns_topic" "alerts" {
  name = "alerts-${local.environment}"
}

# En AWS real aquí se suscribiría un email, Slack o un sistema de guardias.
# LocalStack no envía emails, así que los avisos llegan a una cola que hace de buzón.
# Se leen con: bash scripts/alerts.sh <entorno>
resource "aws_sqs_queue" "alerts_inbox" {
  name = "alerts-inbox-${local.environment}"
}

resource "aws_sns_topic_subscription" "alerts_inbox" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "sqs"
  endpoint  = aws_sqs_queue.alerts_inbox.arn
}

# Sin esta policy, SNS no puede escribir en la cola y descarta los avisos sin decir nada.
resource "aws_sqs_queue_policy" "alerts_inbox" {
  queue_url = aws_sqs_queue.alerts_inbox.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "sns.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.alerts_inbox.arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_sns_topic.alerts.arn } }
    }]
  })
}

# ── Las alarmas ────────────────────────────────────────────────
# Un import agotó sus 3 intentos y espera en la DLQ: alguien tiene que mirarlo.
resource "aws_cloudwatch_metric_alarm" "dlq_not_empty" {
  alarm_name        = "dlq-not-empty-${local.environment}"
  alarm_description = "Hay imports en la DLQ: fallaron 3 veces seguidas"

  namespace   = "AWS/SQS"
  metric_name = "ApproximateNumberOfMessagesVisible"
  dimensions  = { QueueName = aws_sqs_queue.imports_dlq.name }
  statistic   = "Maximum"
  period      = 60

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching" # sin datos = DLQ vacía = todo bien

  alarm_actions = [aws_sns_topic.alerts.arn] # avisa al saltar...
  ok_actions    = [aws_sns_topic.alerts.arn] # ...y al volver a la normalidad
}

# El worker se cae: un error que el código no atrapa, o un timeout.
# Los mensajes que fallan "bien" (devueltos en batchItemFailures) no cuentan aquí:
# esos acaban en la DLQ y los vigila la alarma de arriba.
resource "aws_cloudwatch_metric_alarm" "worker_errors" {
  alarm_name        = "worker-errors-${local.environment}"
  alarm_description = "El worker de imports se está cayendo"

  namespace   = "AWS/Lambda"
  metric_name = "Errors"
  dimensions  = { FunctionName = aws_lambda_function.worker.function_name }
  statistic   = "Sum"
  period      = 60

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.alerts.arn]
  ok_actions    = [aws_sns_topic.alerts.arn]
}

# El cartero se cae. El stream reintenta el mismo lote sin parar, y los imports nuevos
# esperan detrás en PENDING: sin esta alarma, nada más lo delata.
resource "aws_cloudwatch_metric_alarm" "relay_errors" {
  alarm_name        = "relay-errors-${local.environment}"
  alarm_description = "El cartero (relay) está fallando: los imports nuevos no llegan al worker"

  namespace   = "AWS/Lambda"
  metric_name = "Errors"
  dimensions  = { FunctionName = aws_lambda_function.relay.function_name }
  statistic   = "Sum"
  period      = 60

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.alerts.arn]
  ok_actions    = [aws_sns_topic.alerts.arn]
}

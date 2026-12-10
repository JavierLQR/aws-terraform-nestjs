# El webhook de salida: cuando un import termina, se avisa al sistema del cliente con un POST
# firmado (Standard Webhooks).
#   regla import-finished (events.tf) → cola webhooks → Lambda mensajero → POST al cliente
# Si el cliente no acepta el aviso, vuelve a la cola para otro intento; tras el último, va a
# la DLQ.

locals {
  # Reintentos: cada espera es el doble de la anterior, empezando por base_seconds.
  #   prod: 6 intentos, esperas de 30 s, 1, 2, 4 y 8 min.
  #   dev:  4 intentos, esperas de 1, 2 y 4 s, para que las pruebas no esperen minutos.
  webhook_retries = local.environment == "prod" ? { base_seconds = 30, max_attempts = 6 } : { base_seconds = 1, max_attempts = 4 }
}

# ── La cola de los avisos ──────────────────────────────────────
resource "aws_sqs_queue" "webhooks_dlq" {
  name = "webhooks-dlq-${local.environment}"
}

resource "aws_sqs_queue" "webhooks" {
  name = "webhooks-${local.environment}"

  # Al menos 6 veces el timeout del mensajero (30 s), como la cola de imports.
  visibility_timeout_seconds = 180

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.webhooks_dlq.arn
    maxReceiveCount     = local.webhook_retries.max_attempts
  })
}

# Un destino más de la regla import-finished: además de los buzones, la cola de los avisos.
resource "aws_cloudwatch_event_target" "webhooks" {
  rule           = aws_cloudwatch_event_rule.import_finished.name
  event_bus_name = aws_cloudwatch_event_bus.imports.name
  arn            = aws_sqs_queue.webhooks.arn
}

# Solo esa regla puede escribir en la cola.
resource "aws_sqs_queue_policy" "webhooks" {
  queue_url = aws_sqs_queue.webhooks.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.webhooks.arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_cloudwatch_event_rule.import_finished.arn } }
    }]
  })
}

# ── El secreto ─────────────────────────────────────────────────
# Un valor efímero: Terraform lo genera al aplicar y no lo guarda en ningún sitio. value_wo es
# de solo escritura: llega a SSM, pero nunca queda en el state. Se escribe una vez
# (value_wo_version = 1); después solo lo cambia scripts/rotate-webhook-secret.sh.
ephemeral "random_password" "webhook_secret" {
  length  = 32
  special = false
}

# Con lo que firma el mensajero: uno o dos secretos (dos mientras se rota, el nuevo primero).
resource "aws_ssm_parameter" "webhook_signing_secrets" {
  name             = "/csv-imports/${local.environment}/webhook/signing-secrets"
  type             = "SecureString"
  value_wo         = "whsec_${base64encode(ephemeral.random_password.webhook_secret.result)}"
  value_wo_version = 1
}

# La copia que tiene el cliente. En la vida real se la damos al cliente una vez; aquí la usa
# el cliente de prueba.
resource "aws_ssm_parameter" "webhook_client_secret" {
  name             = "/csv-imports/${local.environment}/webhook/client-secret"
  type             = "SecureString"
  value_wo         = "whsec_${base64encode(ephemeral.random_password.webhook_secret.result)}"
  value_wo_version = 1
}

# ── El mensajero ───────────────────────────────────────────────
resource "aws_lambda_function" "webhook_sender" {
  function_name = "imports-webhook-sender-${local.environment}"
  role          = aws_iam_role.webhook_sender.arn
  runtime       = "nodejs24.x"
  handler       = "dist/lambda.webhookSender"
  timeout       = 30
  memory_size   = 512

  s3_bucket = local.artifacts_bucket
  s3_key    = "${var.app_version}.zip"

  environment {
    variables = merge(local.app_env, {
      WEBHOOK_URL                = aws_lambda_function_url.webhook_client.function_url
      WEBHOOK_SECRETS_PARAMETER  = aws_ssm_parameter.webhook_signing_secrets.name
      WEBHOOKS_QUEUE_URL         = aws_sqs_queue.webhooks.url
      WEBHOOK_RETRY_BASE_SECONDS = local.webhook_retries.base_seconds
      WEBHOOK_MAX_ATTEMPTS       = local.webhook_retries.max_attempts
    })
  }
}

# El trigger: un aviso por llamada, así un cliente lento no retrasa a los demás.
resource "aws_lambda_event_source_mapping" "webhook_sender" {
  event_source_arn        = aws_sqs_queue.webhooks.arn
  function_name           = aws_lambda_function.webhook_sender.arn
  batch_size              = 1
  function_response_types = ["ReportBatchItemFailures"]
}

# ── El cliente de prueba ───────────────────────────────────────
# LocalStack no tiene a nadie fuera a quien avisar: esta Lambda hace de cliente. Comprueba la
# firma y anota cada intento en su buzón, para que las pruebas vean qué llegó.
resource "aws_sqs_queue" "webhook_client_inbox" {
  name = "webhook-client-inbox-${local.environment}"
}

resource "aws_lambda_function" "webhook_client" {
  function_name = "imports-webhook-client-${local.environment}"
  role          = aws_iam_role.webhook_client.arn
  runtime       = "nodejs24.x"
  handler       = "dist/lambda.webhookClient"
  timeout       = 10
  memory_size   = 512

  s3_bucket = local.artifacts_bucket
  s3_key    = "${var.app_version}.zip"

  environment {
    variables = merge(local.app_env, {
      WEBHOOK_CLIENT_SECRET_PARAMETER = aws_ssm_parameter.webhook_client_secret.name
      WEBHOOK_CLIENT_INBOX_URL        = aws_sqs_queue.webhook_client_inbox.url
    })
  }
}

# Su URL pública: la dirección a la que el mensajero hace el POST. Sin autenticación de AWS:
# como en un webhook real, lo que protege es la firma.
resource "aws_lambda_function_url" "webhook_client" {
  function_name      = aws_lambda_function.webhook_client.function_name
  authorization_type = "NONE"
}

# Una URL pública necesita dos permisos en AWS: invocar la URL, y la función a través de ella.
# LocalStack no aplica IAM, así que sin el segundo todo pasa aquí; en AWS real cada aviso
# recibiría un 403 y acabaría en la DLQ.
# Los nombres (statement_id) son propios a propósito: la consola de AWS, y LocalStack al crear
# la URL, añaden sus propios permisos llamados FunctionURLAllowPublicAccess y
# FunctionURLAllowInvokeAction. Con el mismo nombre, el nuestro chocaría (409).
resource "aws_lambda_permission" "webhook_client_url" {
  statement_id           = "webhook-client-url-public"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.webhook_client.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "webhook_client_invoke" {
  statement_id             = "webhook-client-url-invoke"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.webhook_client.function_name
  principal                = "*"
  invoked_via_function_url = true # solo a través de la URL, no con el API Invoke directo
}

# ── La alarma ──────────────────────────────────────────────────
# Un aviso agotó sus intentos: el cliente lleva un buen rato sin aceptarlo. Alguien tiene que
# mirarlo (y reenviarlo cuando el cliente vuelva).
resource "aws_cloudwatch_metric_alarm" "webhooks_dlq_not_empty" {
  alarm_name        = "webhooks-dlq-not-empty-${local.environment}"
  alarm_description = "Hay webhooks en la DLQ: el cliente no los aceptó en ningún intento"

  namespace   = "AWS/SQS"
  metric_name = "ApproximateNumberOfMessagesVisible"
  dimensions  = { QueueName = aws_sqs_queue.webhooks_dlq.name }
  statistic   = "Maximum"
  period      = 60

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching" # sin datos = DLQ vacía = todo bien

  alarm_actions = [aws_sns_topic.alerts.arn]
  ok_actions    = [aws_sns_topic.alerts.arn]
}

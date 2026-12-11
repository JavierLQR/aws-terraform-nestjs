locals {
  # Aquí deja el pipeline un zip por versión: <commit>.zip (scripts/upload-artifact.sh).
  artifacts_bucket = "csv-imports-artifacts"

  # El webhook de cada empresa: un parámetro de SSM por empresa bajo esta ruta, y el ARN de
  # cualquiera de ellos, para dar permisos solo ahí.
  webhooks_parameter_prefix = "/csv-imports/${local.environment}/webhooks/"
  webhooks_parameters_arn   = "arn:aws:ssm:*:*:parameter${local.webhooks_parameter_prefix}*"

  # Lo que en tu máquina venía de .env.development, aquí lo pone Terraform.
  app_env = {
    APP_ENV           = local.environment # dev o prod: el código puede saber dónde corre
    BUCKET            = aws_s3_bucket.files.bucket
    QUEUE_URL         = aws_sqs_queue.imports.url
    IMPORTS_TABLE     = aws_dynamodb_table.imports.name
    PRODUCTS_TABLE    = aws_dynamodb_table.products.name
    IDEMPOTENCY_TABLE = aws_dynamodb_table.idempotency_keys.name
    EVENT_BUS         = aws_cloudwatch_event_bus.imports.name
    # El worker sabe en qué intento va: en el último, da el import por perdido y avisa.
    MAX_RECEIVE_COUNT = local.max_receive_count
    # Dónde vive el webhook de cada empresa: un parámetro de SSM por empresa bajo esta ruta.
    WEBHOOKS_PARAMETER_PREFIX = local.webhooks_parameter_prefix
  }
}

resource "aws_lambda_function" "api" {
  function_name = "imports-api-${local.environment}"
  role          = aws_iam_role.api.arn
  runtime       = "nodejs24.x"
  handler       = "dist/lambda.api" # archivo dist/lambda.js, función api
  timeout       = 30
  memory_size   = 512

  # El código sale del zip de esa versión en S3: cambiar app_version es desplegar otra.
  s3_bucket = local.artifacts_bucket
  s3_key    = "${var.app_version}.zip"

  environment {
    # Con qué dirección de S3 firma las subidas directas: la que ve quien sube (ver aws.ts).
    variables = merge(local.app_env, { UPLOADS_ENDPOINT = local.localstack })
  }
}

resource "aws_lambda_function" "worker" {
  function_name = "imports-worker-${local.environment}"
  role          = aws_iam_role.worker.arn
  runtime       = "nodejs24.x"
  handler       = "dist/lambda.worker" # mismo zip, otra función
  # Un CSV de 10 MB (unas 300 000 filas) tardó 115 s, medido con todas las filas válidas
  # (2 600 filas por segundo, de punta a punta); las rechazadas también van por lotes.
  timeout     = 300
  memory_size = 512

  s3_bucket = local.artifacts_bucket
  s3_key    = "${var.app_version}.zip"

  environment {
    variables = local.app_env
  }
}

# El cartero: lo llama el stream de la tabla imports (trigger.tf). Encola cada import nuevo
# y publica el evento de cada uno que termina.
resource "aws_lambda_function" "relay" {
  function_name = "imports-relay-${local.environment}"
  role          = aws_iam_role.relay.arn
  runtime       = "nodejs24.x"
  handler       = "dist/lambda.relay" # mismo zip, tercera función
  timeout       = 30
  memory_size   = 512

  s3_bucket = local.artifacts_bucket
  s3_key    = "${var.app_version}.zip"

  environment {
    variables = local.app_env
  }
}

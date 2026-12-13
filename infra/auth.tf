# La protección de la API (paso 13). Cada empresa cliente tiene su clave y la manda en x-api-key.
# Los clientes se dan de alta con scripts/api-client.sh: este archivo no crea claves, así ninguna
# queda en el state. En la puerta (api.tf) hay dos controles:
#   - el plan de uso: la clave tiene que estar en él, y no pasarse de sus límites (403 / 429);
#   - el autorizador Lambda: busca la clave en la libreta y responde Allow o Deny.
# Dentro de la app, el Guard de Nest vuelve a comprobarla y sabe de qué cliente es.

locals {
  # Peticiones por segundo (rate), pico permitido (burst) y máximo al día, por cliente.
  api_limits = local.environment == "prod" ? { rate = 50, burst = 100, per_day = 100000 } : { rate = 5, burst = 10, per_day = 10000 }
}

# ── El plan de uso ─────────────────────────────────────────────
resource "aws_api_gateway_usage_plan" "standard" {
  name = "imports-standard-${local.environment}"

  api_stages {
    api_id = aws_api_gateway_rest_api.api.id
    stage  = aws_api_gateway_stage.api.stage_name
  }

  throttle_settings {
    rate_limit  = local.api_limits.rate
    burst_limit = local.api_limits.burst
  }

  quota_settings {
    limit  = local.api_limits.per_day
    period = "DAY"
  }
}

# ── El autorizador ─────────────────────────────────────────────
# Ojo: el LocalStack de este proyecto (licencia Hobby) no lo ejecuta en la puerta: deja pasar
# todo. Se prueba invocándolo directamente (test/authorizer.int-spec.ts, scripts/try-authorizer.sh).
resource "aws_lambda_function" "authorizer" {
  function_name = "imports-authorizer-${local.environment}"
  role          = aws_iam_role.authorizer.arn
  runtime       = "nodejs24.x"
  handler       = "dist/lambda.apiKeyAuthorizer"
  timeout       = 10
  memory_size   = 512

  s3_bucket = local.artifacts_bucket
  s3_key    = "${var.app_version}.zip"

  environment {
    variables = local.app_env
  }
}

resource "aws_api_gateway_authorizer" "api_key" {
  name           = "api-key"
  rest_api_id    = aws_api_gateway_rest_api.api.id
  type           = "TOKEN"
  authorizer_uri = aws_lambda_function.authorizer.invoke_arn
  # El "token" que recibe es el header x-api-key de la petición.
  identity_source = "method.request.header.x-api-key"
  # API Gateway guarda la respuesta 60 s por clave: menos llamadas al autorizador.
  authorizer_result_ttl_in_seconds = 60
}

# Permiso para que API Gateway pueda llamar al autorizador.
resource "aws_lambda_permission" "authorizer" {
  statement_id  = "AllowApiGatewayAuthorizer"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.authorizer.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_api_gateway_rest_api.api.execution_arn}/authorizers/${aws_api_gateway_authorizer.api_key.id}"
}

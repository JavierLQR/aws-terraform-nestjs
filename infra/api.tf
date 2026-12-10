locals {
  # La URL pública de la API dentro de LocalStack (en AWS real sería
  # aws_api_gateway_stage.api.invoke_url). La usan la salida api_url y el config.json de la web.
  api_url = "http://${aws_api_gateway_rest_api.api.id}.execute-api.localhost.localstack.cloud:4566/${aws_api_gateway_stage.api.stage_name}"
}

resource "aws_api_gateway_rest_api" "api" {
  name = "imports-${local.environment}"
}

# Una sola ruta comodín: todo pasa a la Lambda y Nest enruta por dentro.
resource "aws_api_gateway_resource" "proxy" {
  rest_api_id = aws_api_gateway_rest_api.api.id
  parent_id   = aws_api_gateway_rest_api.api.root_resource_id
  path_part   = "{proxy+}"
}

# Todas las peticiones, menos la previa del navegador (OPTIONS, abajo), tienen que pasar dos
# controles en la puerta (auth.tf):
#   - api_key_required: la clave del cliente en x-api-key, y dentro de su plan de uso (403/429);
#   - el autorizador Lambda, que decide Allow o Deny. Tu LocalStack no lo ejecuta (ver auth.tf).
resource "aws_api_gateway_method" "proxy" {
  rest_api_id      = aws_api_gateway_rest_api.api.id
  resource_id      = aws_api_gateway_resource.proxy.id
  http_method      = "ANY"
  authorization    = "CUSTOM"
  authorizer_id    = aws_api_gateway_authorizer.api_key.id
  api_key_required = true
}

resource "aws_api_gateway_integration" "proxy" {
  rest_api_id             = aws_api_gateway_rest_api.api.id
  resource_id             = aws_api_gateway_resource.proxy.id
  http_method             = aws_api_gateway_method.proxy.http_method
  type                    = "AWS_PROXY"
  integration_http_method = "POST"
  uri                     = aws_lambda_function.api.invoke_arn
}

# La petición previa del navegador (CORS) llega sin credenciales: si pidiera clave, la web no
# podría llamar a la API. Pasa libre y la contesta Nest, como siempre.
resource "aws_api_gateway_method" "proxy_options" {
  rest_api_id   = aws_api_gateway_rest_api.api.id
  resource_id   = aws_api_gateway_resource.proxy.id
  http_method   = "OPTIONS"
  authorization = "NONE"
}

resource "aws_api_gateway_integration" "proxy_options" {
  rest_api_id             = aws_api_gateway_rest_api.api.id
  resource_id             = aws_api_gateway_resource.proxy.id
  http_method             = aws_api_gateway_method.proxy_options.http_method
  type                    = "AWS_PROXY"
  integration_http_method = "POST"
  uri                     = aws_lambda_function.api.invoke_arn
}

# Las respuestas que da la propia puerta (403 sin clave, 429 por encima del plan) no pasan por
# Nest, así que no llevarían CORS: el navegador las vería como un error de red. Con esto, la web
# puede leer el error y decir "falta la clave".
resource "aws_api_gateway_gateway_response" "cors" {
  for_each      = toset(["DEFAULT_4XX", "DEFAULT_5XX"])
  rest_api_id   = aws_api_gateway_rest_api.api.id
  response_type = each.value

  response_parameters = {
    "gatewayresponse.header.Access-Control-Allow-Origin" = "'*'"
  }
}

resource "aws_api_gateway_deployment" "api" {
  rest_api_id = aws_api_gateway_rest_api.api.id

  # Vuelve a desplegar la API solo si cambia alguna de sus piezas.
  triggers = {
    # Además de los ids, la protección del método: cambiarla no cambia su id, y sin esto la
    # API seguiría desplegada sin ella.
    redeploy = sha1(jsonencode([
      aws_api_gateway_resource.proxy.id,
      aws_api_gateway_method.proxy.id,
      aws_api_gateway_method.proxy.authorization,
      aws_api_gateway_method.proxy.authorizer_id,
      aws_api_gateway_method.proxy.api_key_required,
      aws_api_gateway_integration.proxy.id,
      aws_api_gateway_method.proxy_options.id,
      aws_api_gateway_integration.proxy_options.id,
      [for response in aws_api_gateway_gateway_response.cors : response.id],
    ]))
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_api_gateway_stage" "api" {
  rest_api_id   = aws_api_gateway_rest_api.api.id
  deployment_id = aws_api_gateway_deployment.api.id
  stage_name    = local.environment
}

# Permiso para que API Gateway pueda invocar la Lambda.
resource "aws_lambda_permission" "api_gateway" {
  statement_id  = "AllowApiGateway"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_api_gateway_rest_api.api.execution_arn}/*/*"
}

# URL de la API dentro de LocalStack (en AWS real sería aws_api_gateway_stage.dev.invoke_url).
output "api_url" {
  value = "http://${aws_api_gateway_rest_api.api.id}.execute-api.localhost.localstack.cloud:4566/${aws_api_gateway_stage.dev.stage_name}"
}

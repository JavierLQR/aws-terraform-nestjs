# URL de la API dentro de LocalStack (se arma en api.tf).
output "api_url" {
  value = local.api_url
}

# URL de la web dentro de LocalStack. En AWS real sería el dominio de CloudFront.
output "web_url" {
  value = "http://${aws_s3_bucket.web.bucket}.s3-website.localhost.localstack.cloud:4566"
}

# El commit desplegado. Para volver a otro: terraform apply -var app_version=<commit>
output "app_version" {
  value = var.app_version
}

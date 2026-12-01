# Empaqueta app/.lambda (lo que genera "npm run build:lambda") en un zip.
data "archive_file" "app" {
  type        = "zip"
  source_dir  = "${path.module}/../app/.lambda"
  output_path = "${path.module}/../app/function.zip"
}

locals {
  # Lo que en tu máquina venía de .env.development, aquí lo pone Terraform.
  app_env = {
    BUCKET         = aws_s3_bucket.files.bucket
    QUEUE_URL      = aws_sqs_queue.imports.url
    IMPORTS_TABLE  = aws_dynamodb_table.imports.name
    PRODUCTS_TABLE = aws_dynamodb_table.products.name
  }
}

resource "aws_lambda_function" "api" {
  function_name = "imports-api"
  role          = aws_iam_role.api.arn
  runtime       = "nodejs24.x"
  handler       = "dist/lambda.api" # archivo dist/lambda.js, función api
  timeout       = 30
  memory_size   = 512

  filename         = data.archive_file.app.output_path
  source_code_hash = data.archive_file.app.output_base64sha256 # si cambia el código, Terraform redespliega

  environment {
    variables = local.app_env
  }
}

resource "aws_lambda_function" "worker" {
  function_name = "imports-worker"
  role          = aws_iam_role.worker.arn
  runtime       = "nodejs24.x"
  handler       = "dist/lambda.worker" # mismo zip, otra función
  timeout       = 30
  memory_size   = 512

  filename         = data.archive_file.app.output_path
  source_code_hash = data.archive_file.app.output_base64sha256

  environment {
    variables = local.app_env
  }
}

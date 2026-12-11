# La subida directa: el cliente sube el CSV a S3 con un permiso firmado (POST /imports/uploads),
# y S3 avisa a la Lambda de llegadas, que pone en marcha su import.

resource "aws_lambda_function" "arrivals" {
  function_name = "imports-arrivals-${local.environment}"
  role          = aws_iam_role.arrivals.arn
  runtime       = "nodejs24.x"
  handler       = "dist/lambda.arrivals" # mismo zip, la Lambda de llegadas
  timeout       = 30
  memory_size   = 256

  s3_bucket = local.artifacts_bucket
  s3_key    = "${var.app_version}.zip"

  environment {
    variables = local.app_env
  }
}

# S3 puede invocarla, pero solo con avisos de este bucket.
resource "aws_lambda_permission" "arrivals_from_s3" {
  statement_id  = "s3-uploads-arrived"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.arrivals.function_name
  principal     = "s3.amazonaws.com"
  source_arn    = aws_s3_bucket.files.arn
}

# El aviso: cada CSV nuevo en uploads/. También avisa de los archivos de POST /imports, y la
# Lambda no hace nada con ellos porque esos imports no esperan su archivo.
# ponytail: si la Lambda falla también en los reintentos de S3, el import se queda esperando;
# una alarma de errores como la del relay lo avisaría
resource "aws_s3_bucket_notification" "uploads" {
  bucket = aws_s3_bucket.files.id

  lambda_function {
    lambda_function_arn = aws_lambda_function.arrivals.arn
    events              = ["s3:ObjectCreated:*"]
    filter_prefix       = "uploads/"
    filter_suffix       = ".csv"
  }

  depends_on = [aws_lambda_permission.arrivals_from_s3]
}

# La web sube el archivo desde otro origen (el bucket de la web, u otro puerto): el navegador
# necesita que este bucket lo permita. Vale cualquier origen porque lo que protege es la firma
# del permiso, no de dónde viene la petición.
resource "aws_s3_bucket_cors_configuration" "uploads" {
  bucket = aws_s3_bucket.files.id

  cors_rule {
    allowed_methods = ["POST"]
    allowed_origins = ["*"]
    allowed_headers = ["*"]
    max_age_seconds = 3000
  }
}

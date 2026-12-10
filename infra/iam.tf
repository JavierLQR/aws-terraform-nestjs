# Un rol por Lambda. Cada rol responde a dos preguntas:
#   1. ¿Quién puede usarlo?   -> assume_role_policy
#   2. ¿Qué puede hacer?      -> las políticas que se le añaden

locals {
  # Quién puede usar estos roles: el servicio Lambda, y nadie más.
  lambda_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })

  # Política ya hecha por AWS: deja que una Lambda escriba sus logs.
  lambda_logs_policy = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

# ── Rol de la API ──────────────────────────────────────────────
resource "aws_iam_role" "api" {
  name               = "imports-api-${local.environment}"
  assume_role_policy = local.lambda_trust
}

resource "aws_iam_role_policy_attachment" "api_logs" {
  role       = aws_iam_role.api.name
  policy_arn = local.lambda_logs_policy
}

# Lo que la API puede tocar: subir a uploads/, crear y leer imports (con sus filas
# rechazadas), y guardar claves de
# idempotencia. No encola: eso lo hace el relay al ver cada import nuevo en el stream.
resource "aws_iam_role_policy" "api" {
  name = "imports-api-${local.environment}"
  role = aws_iam_role.api.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:PutObject"]
        Resource = "${aws_s3_bucket.files.arn}/uploads/*"
      },
      {
        Effect = "Allow"
        Action = ["dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:Query"]
        # La tabla y sus índices: consultar un índice es otro recurso para IAM.
        Resource = [aws_dynamodb_table.imports.arn, "${aws_dynamodb_table.imports.arn}/index/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem"]
        Resource = aws_dynamodb_table.idempotency_keys.arn
      },
    ]
  })
}

# ── Rol del worker ─────────────────────────────────────────────
resource "aws_iam_role" "worker" {
  name               = "imports-worker-${local.environment}"
  assume_role_policy = local.lambda_trust
}

resource "aws_iam_role_policy_attachment" "worker_logs" {
  role       = aws_iam_role.worker.name
  policy_arn = local.lambda_logs_policy
}

# Lo que el worker puede tocar: leer uploads/, actualizar imports y guardar sus filas
# rechazadas, guardar productos y consumir la cola.
resource "aws_iam_role_policy" "worker" {
  name = "imports-worker-${local.environment}"
  role = aws_iam_role.worker.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["s3:GetObject"]
        Resource = "${aws_s3_bucket.files.arn}/uploads/*"
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:UpdateItem", "dynamodb:PutItem"]
        Resource = aws_dynamodb_table.imports.arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem"]
        Resource = aws_dynamodb_table.products.arn
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.imports.arn
      },
    ]
  })
}

# ── Rol del relay (el cartero) ─────────────────────────────────
resource "aws_iam_role" "relay" {
  name               = "imports-relay-${local.environment}"
  assume_role_policy = local.lambda_trust
}

resource "aws_iam_role_policy_attachment" "relay_logs" {
  role       = aws_iam_role.relay.name
  policy_arn = local.lambda_logs_policy
}

# Lo que el relay puede tocar: leer el stream de la tabla imports, encolar y publicar los
# eventos de negocio.
resource "aws_iam_role_policy" "relay" {
  name = "imports-relay-${local.environment}"
  role = aws_iam_role.relay.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Lo que necesita el trigger para leer el stream en nombre del relay.
        Effect   = "Allow"
        Action   = ["dynamodb:DescribeStream", "dynamodb:GetRecords", "dynamodb:GetShardIterator", "dynamodb:ListStreams"]
        Resource = "${aws_dynamodb_table.imports.arn}/stream/*"
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = aws_sqs_queue.imports.arn
      },
      {
        Effect   = "Allow"
        Action   = ["events:PutEvents"]
        Resource = aws_cloudwatch_event_bus.imports.arn
      },
    ]
  })
}

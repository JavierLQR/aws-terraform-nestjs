locals {
  # Intentos antes de mandar un mensaje a la DLQ. El worker también lo usa,
  # para saber cuándo está en el último intento.
  max_receive_count = 3
}

# Cola de mensajes fallidos: aquí acaba un mensaje tras 3 intentos.
resource "aws_sqs_queue" "imports_dlq" {
  name = "imports-dlq-${local.environment}"
}

resource "aws_sqs_queue" "imports" {
  name = "imports-${local.environment}"

  # Tiempo que un mensaje queda invisible mientras se procesa.
  # Recomendación de AWS: al menos 6 veces el timeout de la Lambda (300 s).
  visibility_timeout_seconds = 1800

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.imports_dlq.arn
    maxReceiveCount     = local.max_receive_count
  })
}

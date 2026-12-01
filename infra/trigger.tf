# El trigger: AWS lee la cola, llama al worker con cada lote y borra lo que salió bien.
# Es lo que hacía a mano el bucle de poller.ts en la fase 2.
resource "aws_lambda_event_source_mapping" "worker" {
  event_source_arn = aws_sqs_queue.imports.arn
  function_name    = aws_lambda_function.worker.arn
  batch_size       = 5

  # Sin esto AWS ignora la lista de fallidos que devuelve el worker
  # y borra el lote entero aunque algún mensaje haya fallado.
  function_response_types = ["ReportBatchItemFailures"]
}

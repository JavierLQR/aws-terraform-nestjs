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

# El trigger del cartero: AWS lee el stream de la tabla imports y llama al relay con cada
# lote de cambios, en orden. Si el relay falla, AWS reintenta el mismo lote.
# ponytail: sin alarma propia; si el relay falla sin parar, los imports se quedan en PENDING.
# Si importa, una alarma de Errors como la del worker (alarms.tf).
resource "aws_lambda_event_source_mapping" "relay" {
  event_source_arn = aws_dynamodb_table.imports.stream_arn
  function_name    = aws_lambda_function.relay.arn

  # LATEST: empieza por los cambios que lleguen desde ahora. TRIM_HORIZON leería también
  # los de las últimas 24 horas, y volvería a encolar imports viejos al crear el trigger.
  starting_position = "LATEST"
}

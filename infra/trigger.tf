# El trigger: AWS lee la cola, llama al worker con cada lote y borra lo que salió bien.
# Es lo que hacía a mano el bucle de poller.ts en la fase 2.
resource "aws_lambda_event_source_mapping" "worker" {
  event_source_arn = aws_sqs_queue.imports.arn
  function_name    = aws_lambda_function.worker.arn
  # Un import por llamada: uno grande ocupa al worker minutos, y en un lote arrastraría a los
  # demás (si se pasa del tiempo, falla la llamada entera).
  batch_size = 1

  # Sin esto AWS ignora la lista de fallidos que devuelve el worker
  # y borra el lote entero aunque algún mensaje haya fallado.
  function_response_types = ["ReportBatchItemFailures"]
}

# El trigger del cartero: AWS lee el stream de la tabla imports y llama al relay con cada
# lote de cambios, en orden. Si el relay falla, AWS reintenta el mismo lote y salta la
# alarma relay-errors (alarms.tf).
resource "aws_lambda_event_source_mapping" "relay" {
  event_source_arn = aws_dynamodb_table.imports.stream_arn
  function_name    = aws_lambda_function.relay.arn

  # LATEST: empieza por los cambios que lleguen desde ahora. TRIM_HORIZON leería también
  # los de las últimas 24 horas, y volvería a encolar imports viejos al crear el trigger.
  starting_position = "LATEST"

  # Hasta 1 000 cambios por lote (por defecto, 100): así el relay se pone al día antes cuando
  # llegan muchos de golpe, como las filas rechazadas de un archivo grande.
  batch_size = 1000

  # Solo los cambios de imports despiertan al relay. Las filas rechazadas viven en la misma
  # tabla, y un archivo grande puede traer miles: sin este filtro, el relay tendría que pasar
  # por todas antes de llegar a los cambios de estado de los demás imports, y su encolado y sus
  # avisos llegarían tarde para todos. AWS descarta lo que no encaja sin invocar la Lambda.
  filter_criteria {
    filter {
      pattern = jsonencode({ dynamodb = { NewImage = { entity = { S = ["Import"] } } } })
    }
  }
}

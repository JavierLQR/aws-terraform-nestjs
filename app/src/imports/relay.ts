import { SendMessageCommand } from '@aws-sdk/client-sqs';
import type { DynamoDBStreamEvent } from 'aws-lambda';

import { QUEUE_URL, sqs } from '../aws';
import { log } from '../log';

/**
 * El cartero: lee los cambios de la tabla imports (su stream) y, por cada import nuevo,
 * deja en la cola el aviso para el worker. La API solo guarda en DynamoDB: si el guardado
 * ocurrió, el aviso sale, aunque la API muera justo después.
 */
export async function relay(event: DynamoDBStreamEvent): Promise<void> {
  for (const record of event.Records) {
    // Solo los imports que nacen en PENDING, que es como los crea la API. Los cambios de
    // estado (MODIFY) se ignoran: si no, cada cambio del worker volvería a encolar el import.
    const status = record.dynamodb?.NewImage?.status?.S;
    if (record.eventName !== 'INSERT' || status !== 'PENDING') continue;

    const importId = record.dynamodb?.Keys?.id?.S;
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: QUEUE_URL,
        MessageBody: JSON.stringify({ importId }),
      }),
    );
    log('Import encolado', { importId });
  }
  // Si un envío falla, la Lambda termina con error y AWS reintenta el lote entero: los avisos
  // que ya habían salido se repiten, y el worker ignora los imports que ya terminaron.
}

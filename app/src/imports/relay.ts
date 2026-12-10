import { SendMessageCommand } from '@aws-sdk/client-sqs';
import type { DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';

import { QUEUE_URL, sqs } from '../aws';
import { log } from '../log';
import { type ImportEvent, publishImportEvent } from './events';
import { ENTITY } from './table';

/**
 * El cartero: convierte los cambios de la tabla imports (su stream) en avisos.
 *   - Un import nuevo: un mensaje en la cola, para el worker.
 *   - Un import que termina (DONE o FAILED): un evento de negocio en EventBridge.
 * Quien escribe en la tabla no avisa a nadie: si el cambio se guardó, el aviso sale,
 * aunque la API o el worker mueran justo después.
 */
export async function relay(event: DynamoDBStreamEvent): Promise<void> {
  for (const record of event.Records) {
    const importId = record.dynamodb?.NewImage?.id?.S;

    if (isNewImport(record)) {
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: QUEUE_URL,
          MessageBody: JSON.stringify({ importId }),
        }),
      );
      log('Import encolado', { importId });
      continue;
    }

    const finished = finishedEvent(record);
    if (finished) {
      await publishImportEvent(finished);
      log('Evento publicado', { importId, type: finished.type });
    }
  }
  // Si algo falla, la Lambda termina con error y AWS reintenta el lote entero. Lo que ya
  // había salido se repite: el worker ignora los imports terminados, y quien recibe los
  // eventos los deduplica por importId y tipo.
}

/** Un import recién creado en PENDING, que es como los crea la API. */
function isNewImport(record: DynamoDBRecord): boolean {
  const item = record.dynamodb?.NewImage;
  return (
    record.eventName === 'INSERT' &&
    item?.entity?.S === ENTITY.import &&
    item.status?.S === 'PENDING'
  );
}

/**
 * El evento que toca si el import acaba de terminar: su estado cambió a DONE o a FAILED.
 * Los demás cambios, como PENDING → PROCESSING, no avisan a nadie.
 */
function finishedEvent(record: DynamoDBRecord): ImportEvent | undefined {
  const after = record.dynamodb?.NewImage;
  const before = record.dynamodb?.OldImage;
  const importId = after?.id?.S;
  if (record.eventName !== 'MODIFY' || !importId || !after) return undefined;
  if (after.entity?.S !== ENTITY.import) return undefined; // una fila rechazada no termina
  if (after.status?.S === before?.status?.S) return undefined;

  // Formato crudo de DynamoDB: los números llegan como texto, { N: '3' }.
  if (after.status?.S === 'DONE') {
    return {
      type: 'ImportCompleted',
      importId,
      total: Number(after.total?.N),
      imported: Number(after.imported?.N),
      rejected: Number(after.rejected?.N),
    };
  }
  if (after.status?.S === 'FAILED') {
    return {
      type: 'ImportFailed',
      importId,
      reason: after.error?.S ?? 'sin motivo',
    };
  }
  return undefined;
}

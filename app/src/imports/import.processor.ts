import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

import { BUCKET, IMPORTS_TABLE, PRODUCTS_TABLE, db, s3 } from '../aws';
import { log, logError } from '../log';
import { InvalidCsvError, parseProducts } from './csv';
import { publishImportEvent } from './events';

/** Lo que hace el worker con un import. Si lanza error, el mensaje se reintenta. */
export async function processImport(importId: string): Promise<void> {
  // Un mensaje repetido de un import que ya terminó no lo reprocesa ni vuelve a avisar.
  if (!(await claimImport(importId))) {
    log('Import ya terminado: se ignora el mensaje repetido', { importId });
    return;
  }
  log('Procesando import', { importId });

  const file = await s3.send(
    new GetObjectCommand({ Bucket: BUCKET, Key: `uploads/${importId}.csv` }),
  );
  const csv = (await file.Body?.transformToString()) ?? '';

  let parsed: ReturnType<typeof parseProducts>;
  try {
    parsed = parseProducts(csv);
  } catch (error) {
    if (!(error instanceof InvalidCsvError)) throw error;
    // Archivo inservible: se marca y se da por atendido, porque reintentar no lo arregla.
    await markImportFailed(importId, error.message);
    return;
  }
  const { valid, rejected } = parsed;

  // ponytail: un PutItem por fila; pasar a BatchWrite (25 por llamada) si los archivos crecen
  for (const product of valid) {
    await db.send(new PutCommand({ TableName: PRODUCTS_TABLE, Item: product }));
  }

  const reportKey = `reports/${importId}.json`;
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: reportKey,
      Body: JSON.stringify(rejected, null, 2),
      ContentType: 'application/json',
    }),
  );

  const summary = {
    total: valid.length + rejected.length,
    imported: valid.length,
    rejected: rejected.length,
  };
  await updateImport(importId, { status: 'DONE', ...summary, reportKey });
  // Si el evento no se publica, el error hace que se reintente: el reproceso es
  // idempotente y el evento podría llegar dos veces, nunca ninguna.
  await publishImportEvent({ type: 'ImportCompleted', importId, ...summary });
  log('Import terminado', { importId, ...summary });
}

/** Da un import por fallido para siempre y avisa con un evento ImportFailed. */
export async function markImportFailed(
  importId: string,
  reason: string,
): Promise<void> {
  await updateImport(importId, { status: 'FAILED', error: reason });
  await publishImportEvent({ type: 'ImportFailed', importId, reason });
  logError('Import fallido', { importId, reason });
}

/**
 * Pasa el import a PROCESSING, solo si todavía no ha terminado. Devuelve false si ya
 * estaba DONE o FAILED: es un mensaje repetido y no queda nada que hacer.
 * Se acepta PROCESSING para poder retomar un intento que se cortó a medias.
 */
async function claimImport(importId: string): Promise<boolean> {
  try {
    await db.send(
      new UpdateCommand({
        TableName: IMPORTS_TABLE,
        Key: { id: importId },
        UpdateExpression: 'SET #status = :processing',
        // ponytail: dos copias del mensaje a la vez pasan las dos (PROCESSING → PROCESSING):
        // el resultado es el mismo, pero ImportCompleted sale dos veces. Si importa, un lease.
        ConditionExpression:
          'attribute_exists(id) AND #status IN (:pending, :processing)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':pending': 'PENDING',
          ':processing': 'PROCESSING',
        },
        // Si la condición falla, DynamoDB devuelve el registro que encontró, sin otra lectura.
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }),
    );
    return true;
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
    // Sin registro, el import no existe; con registro, es que ya terminó.
    if (!error.Item) throw new Error(`No existe el import ${importId}`);
    return false;
  }
}

// Los alias (#k0, :v0) evitan chocar con palabras reservadas de DynamoDB como "status".
async function updateImport(
  id: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const keys = Object.keys(fields);
  await db.send(
    new UpdateCommand({
      TableName: IMPORTS_TABLE,
      Key: { id },
      // Sin esto, actualizar un import que no existe lo crearía de la nada.
      ConditionExpression: 'attribute_exists(id)',
      UpdateExpression: `SET ${keys.map((_, i) => `#k${i} = :v${i}`).join(', ')}`,
      ExpressionAttributeNames: Object.fromEntries(
        keys.map((key, i) => [`#k${i}`, key]),
      ),
      ExpressionAttributeValues: Object.fromEntries(
        keys.map((key, i) => [`:v${i}`, fields[key]]),
      ),
    }),
  );
}

import { GetObjectCommand } from '@aws-sdk/client-s3';

import { BUCKET, PRODUCTS_TABLE, s3 } from '../aws';
import { dynamoTable } from '../dynamo';
import { log, logError } from '../log';
import { InvalidCsvError, parseProducts } from './csv';
import { importsStore } from './imports.store';

const products = dynamoTable(PRODUCTS_TABLE, ['sku']);

/** Lo que hace el worker con un import. Si lanza error, el mensaje se reintenta. */
export async function processImport(importId: string): Promise<void> {
  // Un mensaje repetido de un import que ya terminó no lo reprocesa ni vuelve a avisar.
  // Si el import no existe, claim lanza error.
  if (!(await importsStore.claim(importId))) {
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
    await products.put(product);
  }

  // Cada rechazada, como una hoja más en la carpeta del import (GET /imports/:id/rejected).
  // ponytail: un PutItem por fila, igual que los productos
  for (const row of rejected) {
    await importsStore.addRejectedRow(importId, row);
  }

  const summary = {
    total: valid.length + rejected.length,
    imported: valid.length,
    rejected: rejected.length,
  };
  // Al guardar DONE, el stream lo anota y el relay publica ImportCompleted: el aviso sale
  // aunque el worker muera justo después.
  await importsStore.update(importId, { status: 'DONE', ...summary });
  log('Import terminado', { importId, ...summary });
}

/** Da un import por fallido para siempre. El relay publica ImportFailed al ver el FAILED. */
export async function markImportFailed(
  importId: string,
  reason: string,
): Promise<void> {
  await importsStore.update(importId, { status: 'FAILED', error: reason });
  logError('Import fallido', { importId, reason });
}

// La Lambda de llegadas: S3 la avisa de cada CSV nuevo en uploads/. Si es el archivo de una
// subida directa (POST /imports/uploads), pone en marcha su import; el relay lo ve en el stream
// y lo encola para el worker, como cualquier otro.
import type { S3Event } from 'aws-lambda';

import { log } from '../log';
import { importsStore } from './imports.store';

/** El id del import de un archivo de uploads/, o undefined si el archivo no es de ahí. */
export function importIdFromKey(key: string): string | undefined {
  // S3 manda la clave codificada como en una URL, con los espacios como +.
  const decoded = decodeURIComponent(key.replace(/\+/g, ' '));
  return /^uploads\/([^/]+)\.csv$/.exec(decoded)?.[1];
}

export async function fileArrived(event: S3Event): Promise<void> {
  for (const record of event.Records) {
    const importId = importIdFromKey(record.s3.object.key);
    if (!importId) continue;
    // false: no esperaba nada (un aviso repetido, o el archivo de un POST /imports de siempre).
    const started = await importsStore.markUploaded(importId);
    log(
      started
        ? 'Archivo recibido: import en marcha'
        : 'Archivo recibido: nada que hacer',
      {
        importId,
      },
    );
  }
  // Si DynamoDB falla, la Lambda termina con error y S3 reintenta el aviso (dos veces más).
}

// Las entidades de la tabla de imports, con diseño de una sola tabla: la forma de cada
// tipo de item y cómo se arman sus claves. PK y SK solo se arman aquí.
//   Import       PK = IMPORT#<id>   SK = META
//   RejectedRow  PK = IMPORT#<id>   SK = REJECTED#<línea con ceros delante>
// Los ceros importan: la SK se ordena como texto, y sin ellos la línea 12 iría antes que la 5.

/** El atributo entity de cada item dice de qué tipo es. */
export const ENTITY = {
  import: 'Import',
  rejectedRow: 'RejectedRow',
  apiKey: 'ApiKey',
} as const;

export type RejectedRow = { line: number; raw: string; reason: string };

/**
 * La clave de API de un cliente, guardada por su huella (SHA-256): la clave entera no se guarda
 * nunca, como una contraseña. Ver auth/api-keys.ts.
 *   ApiKey  PK = APIKEY#<huella>  SK = META
 */
export const apiKeyKey = (hash: string) => ({
  PK: `APIKEY#${hash}`,
  SK: 'META',
});

export const importKey = (id: string) => ({ PK: `IMPORT#${id}`, SK: 'META' });

export const rejectedRowKey = (id: string, line: number) => ({
  PK: `IMPORT#${id}`,
  SK: `REJECTED#${String(line).padStart(6, '0')}`,
});

/**
 * La etiqueta de orden de un import en las listas: su cliente y su fecha. Con el cliente
 * delante, los de cada cliente quedan juntos y en orden dentro de cada partición del índice.
 * El # separa bien: un clientId solo lleva minúsculas, números y guiones.
 */
export const clientCreatedAt = (clientId: string, createdAt: string) =>
  `${clientId}#${createdAt}`;

/**
 * Un import listo para guardar: sus claves, su tipo y sus datos. Si tiene cliente y fecha,
 * también su etiqueta para las listas; sin ella no sale en ninguna (los índices son dispersos).
 */
export const importItem = (id: string, fields: Record<string, unknown>) => ({
  ...importKey(id),
  entity: ENTITY.import,
  id,
  ...fields,
  ...(typeof fields.clientId === 'string' &&
    typeof fields.createdAt === 'string' && {
      clientCreatedAt: clientCreatedAt(fields.clientId, fields.createdAt),
    }),
});

/** Una fila rechazada lista para guardar, dentro de la carpeta de su import. */
export const rejectedRowItem = (id: string, row: RejectedRow) => ({
  ...rejectedRowKey(id, row.line),
  entity: ENTITY.rejectedRow,
  ...row,
});

/** Lo que ve el resto de la app: el item sin sus claves ni su tipo. */
export function withoutKeys(
  item: Record<string, unknown>,
): Record<string, unknown> {
  const rest = { ...item };
  delete rest.PK;
  delete rest.SK;
  delete rest.entity;
  return rest;
}

/** El cursor de una página: la última clave leída, en base64 para que viaje en la URL. */
export const encodeCursor = (key: Record<string, unknown>): string =>
  Buffer.from(JSON.stringify(key)).toString('base64url');

/** El cursor tal como llegó, ya decodificado, o undefined si ni siquiera es JSON en base64. */
function parseCursor(cursor: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString()) as Record<
      string,
      unknown
    >;
  } catch {
    return undefined; // un cursor inventado o cortado
  }
}

/**
 * Desde dónde seguir leyendo las filas rechazadas de ese import. undefined si el cursor no
 * es uno de los nuestros: así nadie lo usa para leer la carpeta de otro import.
 */
export function decodeRejectedCursor(
  cursor: string,
  id: string,
): { PK: string; SK: string } | undefined {
  const key = parseCursor(cursor);
  if (
    key?.PK === importKey(id).PK &&
    typeof key.SK === 'string' &&
    key.SK.startsWith('REJECTED#')
  ) {
    return { PK: key.PK, SK: key.SK };
  }
  return undefined;
}

/** Los índices para listar los imports de un cliente, del más nuevo al más viejo (GET /imports). */
export const INDEX = {
  byClientStatus: 'by-client-status',
  byClientDate: 'by-client-date',
} as const;

// AWAITING_UPLOAD: creado con POST /imports/uploads, esperando que su archivo llegue a S3.
export const IMPORT_STATUSES = [
  'AWAITING_UPLOAD',
  'PENDING',
  'PROCESSING',
  'DONE',
  'FAILED',
];

/**
 * La consulta de la lista de imports de un cliente: con estado, el índice by-client-status; sin
 * él, by-client-date, donde están todos (entity = Import). En los dos, solo las etiquetas que
 * empiezan por "<clientId>#". Las lecturas de un índice son eventualmente consistentes: un
 * import recién creado puede tardar un instante en salir.
 */
export function importsQuery(clientId: string, status?: string) {
  const sortBeginsWith: [string, string] = ['clientCreatedAt', `${clientId}#`];
  return status === undefined
    ? {
        index: INDEX.byClientDate,
        partition: ['entity', ENTITY.import] as [string, string],
        sortBeginsWith,
      }
    : {
        index: INDEX.byClientStatus,
        partition: ['status', status] as [string, string],
        sortBeginsWith,
      };
}

/** La consulta de las filas rechazadas: la carpeta del import (PK) y sus hojas REJECTED#. */
export const rejectedRowsQuery = (id: string) => ({
  partition: ['PK', importKey(id).PK] as [string, string],
  sortBeginsWith: ['SK', 'REJECTED#'] as [string, string],
});

/**
 * Desde dónde seguir la lista de imports de un cliente. undefined si el cursor no es de esa
 * misma lista: el de otro cliente no vale, ni el de "Todos" para un estado, ni el de un estado
 * para otro.
 */
export function decodeImportsCursor(
  cursor: string,
  clientId: string,
  status?: string,
): Record<string, string> | undefined {
  const key = parseCursor(cursor);
  if (
    typeof key?.PK !== 'string' ||
    !key.PK.startsWith('IMPORT#') ||
    key.SK !== 'META' ||
    typeof key.clientCreatedAt !== 'string' ||
    !key.clientCreatedAt.startsWith(`${clientId}#`)
  ) {
    return undefined;
  }
  const base = {
    PK: key.PK,
    SK: key.SK,
    clientCreatedAt: key.clientCreatedAt,
  };
  if (status === undefined) {
    return key.entity === ENTITY.import
      ? { ...base, entity: ENTITY.import }
      : undefined;
  }
  return key.status === status ? { ...base, status } : undefined;
}

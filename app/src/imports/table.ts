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

/** Un import listo para guardar: sus claves, su tipo y sus datos. */
export const importItem = (id: string, fields: Record<string, unknown>) => ({
  ...importKey(id),
  entity: ENTITY.import,
  id,
  ...fields,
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

/** Los índices para listar imports del más nuevo al más viejo (GET /imports). */
export const INDEX = { byStatus: 'by-status', byDate: 'by-date' } as const;

export const IMPORT_STATUSES = ['PENDING', 'PROCESSING', 'DONE', 'FAILED'];

/**
 * La consulta de una lista de imports: con estado, el índice by-status; sin él, by-date, donde
 * están todos (entity = Import). Las lecturas de un índice son eventualmente consistentes: un
 * import recién creado puede tardar un instante en salir.
 */
export function importsQuery(status?: string) {
  return status === undefined
    ? {
        index: INDEX.byDate,
        partition: ['entity', ENTITY.import] as [string, string],
      }
    : {
        index: INDEX.byStatus,
        partition: ['status', status] as [string, string],
      };
}

/** La consulta de las filas rechazadas: la carpeta del import (PK) y sus hojas REJECTED#. */
export const rejectedRowsQuery = (id: string) => ({
  partition: ['PK', importKey(id).PK] as [string, string],
  sortBeginsWith: ['SK', 'REJECTED#'] as [string, string],
});

/**
 * Desde dónde seguir una lista de imports. undefined si el cursor no es de esa misma lista:
 * el de "Todos" no vale para un estado, ni el de un estado para otro.
 */
export function decodeImportsCursor(
  cursor: string,
  status?: string,
): Record<string, string> | undefined {
  const key = parseCursor(cursor);
  if (
    typeof key?.PK !== 'string' ||
    !key.PK.startsWith('IMPORT#') ||
    key.SK !== 'META' ||
    typeof key.createdAt !== 'string'
  ) {
    return undefined;
  }
  const base = { PK: key.PK, SK: key.SK, createdAt: key.createdAt };
  if (status === undefined) {
    return key.entity === ENTITY.import
      ? { ...base, entity: ENTITY.import }
      : undefined;
  }
  return key.status === status ? { ...base, status } : undefined;
}

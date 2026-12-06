// Las entidades de la tabla de imports, con diseño de una sola tabla: la forma de cada
// tipo de item y cómo se arman sus claves. PK y SK solo se arman aquí.
//   Import       PK = IMPORT#<id>   SK = META
//   RejectedRow  PK = IMPORT#<id>   SK = REJECTED#<línea con ceros delante>
// Los ceros importan: la SK se ordena como texto, y sin ellos la línea 12 iría antes que la 5.

/** El atributo entity de cada item dice de qué tipo es. */
export const ENTITY = { import: 'Import', rejectedRow: 'RejectedRow' } as const;

export type RejectedRow = { line: number; raw: string; reason: string };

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

/**
 * Desde dónde seguir leyendo las filas rechazadas de ese import. undefined si el cursor no
 * es uno de los nuestros: así nadie lo usa para leer la carpeta de otro import.
 */
export function decodeRejectedCursor(
  cursor: string,
  id: string,
): { PK: string; SK: string } | undefined {
  try {
    const key = JSON.parse(
      Buffer.from(cursor, 'base64url').toString(),
    ) as Record<string, unknown>;
    if (
      key.PK === importKey(id).PK &&
      typeof key.SK === 'string' &&
      key.SK.startsWith('REJECTED#')
    ) {
      return { PK: key.PK, SK: key.SK };
    }
  } catch {
    // No era JSON: un cursor inventado o cortado.
  }
  return undefined;
}

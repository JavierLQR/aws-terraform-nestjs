// Todo lo que la app hace con la tabla de imports, como un contrato: ImportsStore. Aquí está la
// implementación con nuestro mini-SDK (dynamo.ts), que es la que usan la API y el worker. En
// test/stores/ está el mismo contrato con DynamoDB-Toolbox y con ElectroDB, y una sola batería
// de pruebas (test/stores.int-spec.ts) comprueba que las tres se comportan igual.
import { IMPORTS_TABLE } from '../aws';
import { type Item, type Key, dynamoTable } from '../dynamo';
import {
  type RejectedRow,
  decodeImportsCursor,
  decodeRejectedCursor,
  encodeCursor,
  importItem,
  importKey,
  importsQuery,
  rejectedRowItem,
  rejectedRowsQuery,
} from './table';

export type ImportRecord = {
  id: string;
  status: string;
  createdAt?: string;
  total?: number;
  imported?: number;
  rejected?: number;
  error?: string;
  /** El cliente de API que lo subió (auth/api-keys.ts). */
  clientId?: string;
};

export type Page<T> = { items: T[]; nextCursor?: string };

export type ImportsStore = {
  /** Guarda un import nuevo de ese cliente. Si ese id ya existe, no lo toca y dice en qué estado está. */
  create(item: {
    id: string;
    status: string;
    createdAt: string;
    clientId: string;
  }): Promise<{ created: true } | { created: false; status: string }>;
  /** El import sin sus claves internas, o undefined si no existe. */
  get(id: string): Promise<ImportRecord | undefined>;
  /** Los imports de un cliente, del más nuevo al más viejo, todos o los de un estado, por páginas. */
  list(options: {
    clientId: string;
    status?: string;
    limit: number;
    cursor?: string;
  }): Promise<Page<ImportRecord>>;
  /**
   * Lo pasa a PROCESSING si aún no terminó (también desde PROCESSING, para retomar un intento
   * cortado). false si ya estaba DONE o FAILED; error si no existe.
   */
  claim(id: string): Promise<boolean>;
  /**
   * Su archivo llegó a S3 (subida directa): lo pasa de AWAITING_UPLOAD a PENDING. false si no
   * estaba esperando (un aviso repetido, o el archivo de un POST /imports de siempre) o si no
   * existe; nunca lo crea.
   */
  markUploaded(id: string): Promise<boolean>;
  /** Cambia campos de un import. Error si no existe: nunca lo crea. */
  update(id: string, fields: Partial<Omit<ImportRecord, 'id'>>): Promise<void>;
  /** Guarda las filas rechazadas en la carpeta del import (por lotes, en la nuestra). */
  addRejectedRows(id: string, rows: RejectedRow[]): Promise<void>;
  /** Las filas rechazadas de un import, en orden de línea, por páginas. */
  listRejected(
    id: string,
    options: { limit: number; cursor?: string },
  ): Promise<Page<RejectedRow>>;
};

/** El cursor no es de esa lista: de otro estado, de otro import, o inventado. */
export class InvalidCursorError extends Error {
  constructor() {
    super('cursor inválido para esta lista');
  }
}

export class ImportNotFoundError extends Error {
  constructor(id: string) {
    super(`No existe el import ${id}`);
  }
}

const imports = dynamoTable(IMPORTS_TABLE, ['PK', 'SK']);

// Solo los campos del contrato: así no se cuela nada que haya dejado otra implementación en el
// item (por ejemplo, las marcas __edb_e__ y __edb_v__ de ElectroDB), ni las claves.
const IMPORT_FIELDS = [
  'id',
  'status',
  'createdAt',
  'total',
  'imported',
  'rejected',
  'error',
  'clientId',
] as const;

const toImportRecord = (item: Item) =>
  Object.fromEntries(
    IMPORT_FIELDS.filter((name) => name in item).map((name) => [
      name,
      item[name],
    ]),
  ) as ImportRecord;

const toRejectedRow = ({ line, raw, reason }: Item) =>
  ({ line, raw, reason }) as RejectedRow;

/** Una página para la API: los items con sus campos y, si hay más, el cursor para seguir. */
const toPage = <T>(
  items: Item[],
  lastKey: Key | undefined,
  fields: (item: Item) => T,
): Page<T> => ({
  items: items.map(fields),
  nextCursor: lastKey && encodeCursor(lastKey),
});

export const importsStore: ImportsStore = {
  async create({ id, status, createdAt, clientId }) {
    // importItem le añade la etiqueta de las listas (clientCreatedAt).
    const existing = await imports.putNew(
      importItem(id, { status, createdAt, clientId }),
    );
    return existing
      ? { created: false, status: existing.status as string }
      : { created: true };
  },

  async get(id) {
    const item = await imports.get(importKey(id));
    return item && toImportRecord(item);
  },

  async list({ clientId, status, limit, cursor }) {
    const startKey =
      cursor === undefined
        ? undefined
        : decodeImportsCursor(cursor, clientId, status);
    if (cursor !== undefined && !startKey) throw new InvalidCursorError();
    const { items, lastKey } = await imports.queryPage({
      ...importsQuery(clientId, status),
      newestFirst: true,
      limit,
      startKey,
    });
    return toPage(items, lastKey, toImportRecord);
  },

  async claim(id) {
    const result = await imports.update(
      importKey(id),
      { status: 'PROCESSING' },
      // ponytail: dos copias del mensaje a la vez pasan las dos (PROCESSING → PROCESSING) y el
      // trabajo se hace dos veces, con el mismo resultado. Si importa, un lease.
      { status: ['PENDING', 'PROCESSING'] },
    );
    if (result.updated) return true;
    if (!result.current) throw new ImportNotFoundError(id);
    return false; // ya terminó: un mensaje repetido
  },

  async markUploaded(id) {
    const result = await imports.update(
      importKey(id),
      { status: 'PENDING' },
      { status: ['AWAITING_UPLOAD'] },
    );
    return result.updated;
  },

  async update(id, fields) {
    const result = await imports.update(importKey(id), fields);
    if (!result.updated) throw new ImportNotFoundError(id);
  },

  async addRejectedRows(id, rows) {
    await imports.putMany(rows.map((row) => rejectedRowItem(id, row)));
  },

  async listRejected(id, { limit, cursor }) {
    const startKey =
      cursor === undefined ? undefined : decodeRejectedCursor(cursor, id);
    if (cursor !== undefined && !startKey) throw new InvalidCursorError();
    const { items, lastKey } = await imports.queryPage({
      ...rejectedRowsQuery(id),
      limit,
      startKey,
    });
    return toPage(items, lastKey, toRejectedRow);
  },
};

// El contrato ImportsStore con ElectroDB. Se describen las entidades por sus patrones de acceso
// (indexes) y ElectroDB arma las claves solo. Por defecto usaría su propio formato de claves
// ($servicio#entidad_1#id_...), en minúsculas, y marcaría cada item como suyo; aquí se ajusta a
// una tabla que ya existe, como explica su receta "use ElectroDB with existing table":
// - template + casing 'none': las claves de siempre (IMPORT#<id>, META, REJECTED#000003);
// - atributos como índices: status, entity y createdAt son a la vez campos de los GSI;
// - ignoreOwnership: lee también los items que no escribió ElectroDB.
import { Entity } from 'electrodb';

import { IMPORTS_TABLE, db } from '../../src/aws';
import {
  type ImportsStore,
  ImportNotFoundError,
  InvalidCursorError,
} from '../../src/imports/imports.store';
import {
  ENTITY,
  INDEX,
  clientCreatedAt,
  decodeImportsCursor,
  decodeRejectedCursor,
  encodeCursor,
} from '../../src/imports/table';

const config = { table: IMPORTS_TABLE, client: db, ignoreOwnership: true };

const ImportEntity = new Entity(
  {
    model: { entity: ENTITY.import, version: '1', service: 'csv-imports' },
    attributes: {
      id: { type: 'string', required: true },
      status: { type: 'string', required: true },
      createdAt: { type: 'string' },
      total: { type: 'number' },
      imported: { type: 'number' },
      rejected: { type: 'number' },
      error: { type: 'string' },
      clientId: { type: 'string' },
      // La etiqueta de orden de las listas (table.ts): se calcula sola al guardar, cuando hay
      // cliente y fecha, y no se lee.
      clientCreatedAt: {
        type: 'string',
        hidden: true,
        watch: ['clientId', 'createdAt'],
        set: (_, { clientId, createdAt }) =>
          typeof clientId === 'string' && typeof createdAt === 'string'
            ? clientCreatedAt(clientId, createdAt)
            : undefined,
      },
      // La partición del índice by-client-date: todos los imports llevan entity = Import.
      entity: {
        type: 'string',
        default: ENTITY.import,
        readOnly: true,
        hidden: true,
      },
    },
    indexes: {
      byId: {
        pk: {
          field: 'PK',
          composite: ['id'],
          template: 'IMPORT#${id}',
          casing: 'none',
        },
        sk: { field: 'SK', composite: [], template: 'META', casing: 'none' },
      },
      // La SK es la etiqueta ya calculada, un solo atributo: así cambiar el estado no obliga a
      // pasar también el cliente y la fecha para rehacer la clave.
      byClientStatus: {
        index: INDEX.byClientStatus,
        pk: { field: 'status', composite: ['status'], casing: 'none' },
        sk: {
          field: 'clientCreatedAt',
          composite: ['clientCreatedAt'],
          casing: 'none',
        },
      },
      byClientDate: {
        index: INDEX.byClientDate,
        pk: { field: 'entity', composite: ['entity'], casing: 'none' },
        sk: {
          field: 'clientCreatedAt',
          composite: ['clientCreatedAt'],
          casing: 'none',
        },
      },
    },
  },
  config,
);

const RejectedRowEntity = new Entity(
  {
    model: { entity: ENTITY.rejectedRow, version: '1', service: 'csv-imports' },
    attributes: {
      importId: { type: 'string', required: true },
      // padding: la línea va con ceros delante dentro de la SK, para que se ordene bien.
      line: {
        type: 'number',
        required: true,
        padding: { length: 6, char: '0' },
      },
      raw: { type: 'string', required: true },
      reason: { type: 'string', required: true },
      entity: {
        type: 'string',
        default: ENTITY.rejectedRow,
        readOnly: true,
        hidden: true,
      },
    },
    indexes: {
      byImport: {
        pk: {
          field: 'PK',
          composite: ['importId'],
          template: 'IMPORT#${importId}',
          casing: 'none',
        },
        sk: {
          field: 'SK',
          composite: ['line'],
          template: 'REJECTED#${line}',
          casing: 'none',
        },
      },
    },
  },
  config,
);

export const electroStore: ImportsStore = {
  async create({ id, status, createdAt, clientId }) {
    // create = put solo si no existe (attribute_not_exists en PK y SK). Con 'all_old', si ya
    // existía no lanza error: devuelve rejected y lo que había, ya convertido.
    const result = await ImportEntity.create({
      id,
      status,
      createdAt,
      clientId,
    }).go({
      returnOnConditionCheckFailure: 'all_old',
    });
    if (!result.rejected) return { created: true };
    return { created: false, status: result.data?.status as string };
  },

  async get(id) {
    const { data } = await ImportEntity.get({ id }).go();
    return data ?? undefined;
  },

  async list({ clientId, status, limit, cursor }) {
    // El cursor de ElectroDB es el mismo que el nuestro (LastEvaluatedKey en base64), pero
    // no lo valida: se valida aquí y se le pasa solo la clave ya comprobada.
    const startKey =
      cursor === undefined
        ? undefined
        : decodeImportsCursor(cursor, clientId, status);
    if (cursor !== undefined && !startKey) throw new InvalidCursorError();
    const options = {
      order: 'desc',
      limit,
      cursor: startKey && encodeCursor(startKey),
    } as const;
    // Solo las etiquetas de ese cliente: "empieza por <clientId>#".
    const mine = { clientCreatedAt: `${clientId}#` };
    const { data, cursor: next } =
      status === undefined
        ? await ImportEntity.query
            .byClientDate({ entity: ENTITY.import })
            .begins(mine)
            .go(options)
        : await ImportEntity.query
            .byClientStatus({ status })
            .begins(mine)
            .go(options);
    return { items: data, nextCursor: next ?? undefined };
  },

  async claim(id) {
    // patch = update solo si existe (attribute_exists), más nuestra condición.
    const result = await ImportEntity.patch({ id })
      .set({ status: 'PROCESSING' })
      .where(
        ({ status }, { eq }) =>
          `${eq(status, 'PENDING')} OR ${eq(status, 'PROCESSING')}`,
      )
      .go({ returnOnConditionCheckFailure: 'all_old' });
    if (!result.rejected) return true;
    // Lo que había distingue "no existe" (null) de "ya terminó".
    if (!result.data) throw new ImportNotFoundError(id);
    return false;
  },

  async markUploaded(id) {
    // patch = update solo si existe, más nuestra condición; rechazado si no se cumple.
    const result = await ImportEntity.patch({ id })
      .set({ status: 'PENDING' })
      .where(({ status }, { eq }) => eq(status, 'AWAITING_UPLOAD'))
      .go({ returnOnConditionCheckFailure: 'all_old' });
    return !result.rejected;
  },

  async update(id, fields) {
    // Con true, una condición que falla no lanza error: solo marca rejected.
    const result = await ImportEntity.patch({ id })
      .set(fields)
      .go({ returnOnConditionCheckFailure: true });
    if (result.rejected) throw new ImportNotFoundError(id);
  },

  async addRejectedRows(id, rows) {
    // Con una lista, ElectroDB hace BatchWrite él solo (en lotes de 25) y devuelve lo que
    // DynamoDB no procesó.
    const { unprocessed } = await RejectedRowEntity.put(
      rows.map((row) => ({ importId: id, ...row })),
    ).go();
    if (unprocessed.length > 0) {
      throw new Error(
        `DynamoDB no guardó ${unprocessed.length} filas rechazadas`,
      );
    }
  },

  async listRejected(id, { limit, cursor }) {
    const startKey =
      cursor === undefined ? undefined : decodeRejectedCursor(cursor, id);
    if (cursor !== undefined && !startKey) throw new InvalidCursorError();
    const { data, cursor: next } = await RejectedRowEntity.query
      .byImport({ importId: id })
      .go({ limit, cursor: startKey && encodeCursor(startKey) });
    return {
      items: data.map(({ line, raw, reason }) => ({ line, raw, reason })),
      nextCursor: next ?? undefined,
    };
  },
};

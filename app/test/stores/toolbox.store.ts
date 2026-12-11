// El contrato ImportsStore con DynamoDB-Toolbox. Se describe la tabla (sus claves e índices) y
// cada tipo de item con un esquema; la librería arma las peticiones y valida lo que entra y lo
// que sale. Las condiciones se escriben como objetos ({ attr: 'status', in: [...] }) en vez de
// texto. Cursores no trae: se usan los de table.ts.
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { Entity } from 'dynamodb-toolbox/entity';
import { GetItemCommand } from 'dynamodb-toolbox/entity/actions/get';
import { PutItemCommand } from 'dynamodb-toolbox/entity/actions/put';
import { UpdateItemCommand } from 'dynamodb-toolbox/entity/actions/update';
import { item } from 'dynamodb-toolbox/schema/item';
import { number } from 'dynamodb-toolbox/schema/number';
import { string } from 'dynamodb-toolbox/schema/string';
import { Table } from 'dynamodb-toolbox/table';
import { QueryCommand } from 'dynamodb-toolbox/table/actions/query';
import { prefix } from 'dynamodb-toolbox/transformers/prefix';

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
  importKey,
} from '../../src/imports/table';

const ImportsTable = new Table({
  name: IMPORTS_TABLE,
  documentClient: db,
  partitionKey: { name: 'PK', type: 'string' },
  sortKey: { name: 'SK', type: 'string' },
  indexes: {
    [INDEX.byClientStatus]: {
      type: 'global',
      partitionKey: { name: 'status', type: 'string' },
      sortKey: { name: 'clientCreatedAt', type: 'string' },
    },
    [INDEX.byClientDate]: {
      type: 'global',
      partitionKey: { name: 'entity', type: 'string' },
      sortKey: { name: 'clientCreatedAt', type: 'string' },
    },
  },
  // Toolbox etiqueta cada item con el nombre de su entidad: que lo guarde en nuestro `entity`.
  entityAttributeSavedAs: 'entity',
});

const importFields = item({
  id: string().key(),
  status: string(),
  createdAt: string().optional(),
  total: number().optional(),
  imported: number().optional(),
  rejected: number().optional(),
  error: string().optional(),
  clientId: string().optional(),
});

const ImportEntity = new Entity({
  name: ENTITY.import,
  table: ImportsTable,
  schema: importFields.and({
    // La etiqueta de orden de las listas (table.ts): sale del cliente y la fecha al guardar, y
    // no se lee. Sin alguno de los dos no se guarda, y el import no sale en las listas.
    clientCreatedAt: string()
      .optional()
      .hidden()
      .link<typeof importFields>(({ clientId, createdAt }) =>
        clientId && createdAt
          ? clientCreatedAt(clientId, createdAt)
          : undefined,
      ),
  }),
  // Las claves salen del id, como en table.ts; el id también se guarda como atributo.
  computeKey: ({ id }) => importKey(id),
  timestamps: false, // createdAt lo pone la app
});

const rejectedRowFields = item({
  // El id del import vive dentro de la PK (IMPORT#<id>): prefix lo pone al guardar y lo quita
  // al leer, así que no hace falta otro atributo.
  importId: string().key().transform(prefix('IMPORT')).savedAs('PK'),
  line: number().key(),
  raw: string(),
  reason: string(),
});

const RejectedRowEntity = new Entity({
  name: ENTITY.rejectedRow,
  table: ImportsTable,
  schema: rejectedRowFields.and({
    // La SK sale de la línea, con ceros delante para que se ordene bien como texto. Oculta:
    // no sale en lo que se lee.
    SK: string()
      .key()
      .hidden()
      .link<typeof rejectedRowFields>(
        ({ line }) => `REJECTED#${String(line).padStart(6, '0')}`,
      ),
  }),
  timestamps: false,
});

export const toolboxStore: ImportsStore = {
  async create({ id, status, createdAt, clientId }) {
    try {
      await ImportEntity.build(PutItemCommand)
        .item({ id, status, createdAt, clientId })
        .options({
          condition: { attr: 'id', exists: false },
          returnValuesOnConditionFalse: 'ALL_OLD',
        })
        .send();
      return { created: true };
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
      // Lo que había viene crudo, como con el SDK: { status: { S: 'DONE' } }.
      return { created: false, status: error.Item?.status?.S as string };
    }
  },

  async get(id) {
    const { Item } = await ImportEntity.build(GetItemCommand)
      .key({ id })
      .send();
    return Item;
  },

  async list({ clientId, status, limit, cursor }) {
    const startKey =
      cursor === undefined
        ? undefined
        : decodeImportsCursor(cursor, clientId, status);
    if (cursor !== undefined && !startKey) throw new InvalidCursorError();
    // La entidad y las opciones primero: así Toolbox sabe el tipo de los items en las dos ramas.
    const command = ImportsTable.build(QueryCommand)
      .entities(ImportEntity)
      .options({ reverse: true, limit, exclusiveStartKey: startKey });
    // Con estado, el índice by-client-status; sin él, by-client-date, donde están todos
    // (entity = Import). En los dos, solo las etiquetas de ese cliente.
    const range = { beginsWith: `${clientId}#` };
    const { Items = [], LastEvaluatedKey } = await (
      status === undefined
        ? command.query({
            index: INDEX.byClientDate,
            partition: ENTITY.import,
            range,
          })
        : command.query({
            index: INDEX.byClientStatus,
            partition: status,
            range,
          })
    ).send();
    return {
      items: Items,
      nextCursor: LastEvaluatedKey && encodeCursor(LastEvaluatedKey),
    };
  },

  async claim(id) {
    try {
      await ImportEntity.build(UpdateItemCommand)
        .item({ id, status: 'PROCESSING' })
        .options({
          condition: {
            and: [
              { attr: 'id', exists: true },
              { attr: 'status', in: ['PENDING', 'PROCESSING'] },
            ],
          },
          returnValuesOnConditionFalse: 'ALL_OLD',
        })
        .send();
      return true;
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
      if (!error.Item) throw new ImportNotFoundError(id);
      return false; // ya terminó
    }
  },

  async markUploaded(id) {
    try {
      await ImportEntity.build(UpdateItemCommand)
        .item({ id, status: 'PENDING' })
        .options({
          condition: {
            and: [
              { attr: 'id', exists: true },
              { attr: 'status', eq: 'AWAITING_UPLOAD' },
            ],
          },
        })
        .send();
      return true;
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
      return false; // no esperaba nada, o no existe
    }
  },

  async update(id, fields) {
    try {
      await ImportEntity.build(UpdateItemCommand)
        .item({ id, ...fields })
        .options({ condition: { attr: 'id', exists: true } })
        .send();
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        throw new ImportNotFoundError(id);
      }
      throw error;
    }
  },

  async addRejectedRows(id, rows) {
    // Una a una: en esta implementación de comparación solo importa que deje lo mismo.
    for (const row of rows) {
      await RejectedRowEntity.build(PutItemCommand)
        .item({ importId: id, ...row })
        .send();
    }
  },

  async listRejected(id, { limit, cursor }) {
    const startKey =
      cursor === undefined ? undefined : decodeRejectedCursor(cursor, id);
    if (cursor !== undefined && !startKey) throw new InvalidCursorError();
    const { Items = [], LastEvaluatedKey } = await ImportsTable.build(
      QueryCommand,
    )
      .query({
        partition: importKey(id).PK,
        range: { beginsWith: 'REJECTED#' },
      })
      .entities(RejectedRowEntity)
      .options({ limit, exclusiveStartKey: startKey })
      .send();
    return {
      items: Items.map(({ line, raw, reason }) => ({ line, raw, reason })),
      nextCursor: LastEvaluatedKey && encodeCursor(LastEvaluatedKey),
    };
  },
};

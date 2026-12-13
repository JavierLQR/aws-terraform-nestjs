// Nuestro mini-SDK: lo poco que esta app necesita de DynamoDB, para cualquier tabla. Es lo que
// las librerías hacen por dentro:
// - armar las expresiones con alias (#n0 = :v0), para que ninguna palabra reservada choque
//   (status lo es, y hay cientos más);
// - convertir lo que DynamoDB devuelve en crudo cuando falla una condición ({ S: 'DONE' }).
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  BatchWriteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';

import { db } from './aws';

export type Item = Record<string, unknown>;
export type Key = Record<string, unknown>;

/** Una consulta a una partición: de la tabla o de un índice. */
export type PageQuery = {
  index?: string;
  /** El atributo de partición y su valor. */
  partition: [name: string, value: unknown];
  /** Si hace falta, solo las claves de orden que empiezan así. */
  sortBeginsWith?: [name: string, prefix: string];
  /** De la clave de orden mayor a la menor (por ejemplo, del más nuevo al más viejo). */
  newestFirst?: boolean;
  limit: number;
  /** Desde dónde seguir: la última clave de la página anterior. */
  startKey?: Key;
};

/** Si no se actualizó, current es lo que había (undefined si el item no existe). */
export type UpdateResult =
  { updated: true } | { updated: false; current?: Item };

/** BatchWrite admite hasta 25 items por llamada. */
const BATCH_SIZE = 25;
// ponytail: tandas de 8 lotes a la vez; con más volumen, una cola de trabajo que no espere a
// la tanda entera
const BATCHES_AT_ONCE = 8;
const BATCH_ATTEMPTS = 5;

/**
 * Escribe un lote. Lo que DynamoDB no procese a la primera (UnprocessedItems, por ejemplo si va
 * justo de capacidad) se reintenta esperando cada vez el doble.
 */
async function writeBatch(TableName: string, items: Item[]): Promise<void> {
  let pending = items.map((Item) => ({ PutRequest: { Item } }));
  for (let attempt = 1; pending.length > 0; attempt++) {
    if (attempt > BATCH_ATTEMPTS) {
      throw new Error(
        `DynamoDB no guardó ${pending.length} items tras ${BATCH_ATTEMPTS} intentos`,
      );
    }
    if (attempt > 1) {
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
    }
    const { UnprocessedItems } = await db.send(
      new BatchWriteCommand({ RequestItems: { [TableName]: pending } }),
    );
    pending = (UnprocessedItems?.[TableName] ?? []) as typeof pending;
  }
}

/** Alias para los nombres (#n0) y los valores (:v0) de una expresión. */
function aliases() {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  return {
    names,
    values,
    name(attribute: string): string {
      const alias = `#n${Object.keys(names).length}`;
      names[alias] = attribute;
      return alias;
    },
    value(value: unknown): string {
      const alias = `:v${Object.keys(values).length}`;
      values[alias] = value;
      return alias;
    },
  };
}

/** Las operaciones sobre una tabla. keyNames[0] es su clave de partición. */
export function dynamoTable(TableName: string, keyNames: readonly string[]) {
  const [partitionKey] = keyNames;

  return {
    async get(key: Key): Promise<Item | undefined> {
      const { Item } = await db.send(new GetCommand({ TableName, Key: key }));
      return Item;
    },

    async put(item: Item): Promise<void> {
      await db.send(new PutCommand({ TableName, Item: item }));
    },

    /**
     * Guarda muchos: lotes de 25, varios a la vez. Si dos tienen la misma clave, gana el último,
     * como si se guardaran uno a uno (y porque BatchWrite rechaza claves repetidas en un lote).
     */
    async putMany(items: Item[]): Promise<void> {
      const byKey = new Map(
        items.map((item) => [
          JSON.stringify(keyNames.map((name) => item[name])),
          item,
        ]),
      );
      const unique = [...byKey.values()];
      const batches: Item[][] = [];
      for (let i = 0; i < unique.length; i += BATCH_SIZE) {
        batches.push(unique.slice(i, i + BATCH_SIZE));
      }
      for (let i = 0; i < batches.length; i += BATCHES_AT_ONCE) {
        await Promise.all(
          batches
            .slice(i, i + BATCHES_AT_ONCE)
            .map((batch) => writeBatch(TableName, batch)),
        );
      }
    },

    /** Lo guarda solo si su clave no existe. undefined si lo guardó; si no, el item que ya había. */
    async putNew(item: Item): Promise<Item | undefined> {
      const a = aliases();
      try {
        await db.send(
          new PutCommand({
            TableName,
            Item: item,
            ConditionExpression: `attribute_not_exists(${a.name(partitionKey)})`,
            ExpressionAttributeNames: a.names,
            // Si la condición falla, DynamoDB devuelve el que había, sin otra lectura.
            ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
          }),
        );
        return undefined;
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
        return unmarshall(error.Item ?? {});
      }
    },

    /**
     * Cambia esos campos, solo si el item existe: sin esto, DynamoDB lo crearía de la nada.
     * onlyIf añade "este campo vale uno de estos": { status: ['PENDING', 'PROCESSING'] }.
     */
    async update(
      key: Key,
      fields: Item,
      onlyIf: Record<string, readonly unknown[]> = {},
    ): Promise<UpdateResult> {
      const a = aliases();
      const sets = Object.entries(fields).map(
        ([name, value]) => `${a.name(name)} = ${a.value(value)}`,
      );
      const conditions = [
        `attribute_exists(${a.name(partitionKey)})`,
        ...Object.entries(onlyIf).map(
          ([name, allowed]) =>
            `${a.name(name)} IN (${allowed.map((value) => a.value(value)).join(', ')})`,
        ),
      ];
      try {
        await db.send(
          new UpdateCommand({
            TableName,
            Key: key,
            UpdateExpression: `SET ${sets.join(', ')}`,
            ConditionExpression: conditions.join(' AND '),
            ExpressionAttributeNames: a.names,
            ExpressionAttributeValues: a.values,
            ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
          }),
        );
        return { updated: true };
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
        return {
          updated: false,
          current: error.Item && unmarshall(error.Item),
        };
      }
    },

    /** Una página de una partición. lastKey dice dónde siguió DynamoDB, si paró por el límite. */
    async queryPage(
      query: PageQuery,
    ): Promise<{ items: Item[]; lastKey?: Key }> {
      const a = aliases();
      const [name, value] = query.partition;
      let condition = `${a.name(name)} = ${a.value(value)}`;
      if (query.sortBeginsWith) {
        const [sortName, prefix] = query.sortBeginsWith;
        condition += ` AND begins_with(${a.name(sortName)}, ${a.value(prefix)})`;
      }
      const { Items = [], LastEvaluatedKey } = await db.send(
        new QueryCommand({
          TableName,
          IndexName: query.index,
          KeyConditionExpression: condition,
          ExpressionAttributeNames: a.names,
          ExpressionAttributeValues: a.values,
          ScanIndexForward: !query.newestFirst,
          Limit: query.limit,
          ExclusiveStartKey: query.startKey,
        }),
      );
      return { items: Items, lastKey: LastEvaluatedKey };
    },
  };
}

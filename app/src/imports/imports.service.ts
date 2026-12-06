import { createHash, randomUUID } from 'node:crypto';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { BUCKET, IDEMPOTENCY_TABLE, IMPORTS_TABLE, db, s3 } from '../aws';
import {
  ENTITY,
  INDEX,
  decodeImportsCursor,
  decodeRejectedCursor,
  encodeCursor,
  importItem,
  importKey,
  withoutKeys,
} from './table';

// Durante cuánto tiempo una Idempotency-Key sirve para reintentar la misma petición.
const KEY_TTL_SECONDS = 24 * 60 * 60;

@Injectable()
export class ImportsService {
  /**
   * Crea un import. Con Idempotency-Key, un reintento devuelve el mismo import en vez de
   * crear otro: repite estos mismos pasos, y todos se pueden repetir sin hacer daño.
   */
  async create(csv: string, idempotencyKey?: string) {
    const id = idempotencyKey
      ? await this.reserveKey(idempotencyKey, csv)
      : randomUUID();

    // 1. El archivo tal cual, a S3. Un reintento lo sobrescribe con el mismo contenido.
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: `uploads/${id}.csv`,
        Body: csv,
      }),
    );

    // 2. El registro del import, a DynamoDB, si no existe ya. Al guardarlo, el stream de la
    //    tabla lo anota y el relay avisa al worker: la API no habla con la cola, así que no
    //    hay doble escritura. Si ya existía, es un reintento y se responde con su estado.
    try {
      await db.send(
        new PutCommand({
          TableName: IMPORTS_TABLE,
          Item: importItem(id, {
            status: 'PENDING',
            createdAt: new Date().toISOString(),
          }),
          ConditionExpression: 'attribute_not_exists(PK)',
          // Si la condición falla, DynamoDB devuelve el registro que encontró, sin otra
          // lectura. Viene en su formato crudo: { status: { S: 'DONE' } }, S = texto.
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
      return { id, status: error.Item?.status?.S as string };
    }

    return { id, status: 'PENDING' };
  }

  async get(id: string) {
    const { Item } = await db.send(
      new GetCommand({ TableName: IMPORTS_TABLE, Key: importKey(id) }),
    );
    if (!Item) throw new NotFoundException(`No existe el import ${id}`);
    return withoutKeys(Item);
  }

  /** Imports del más nuevo al más viejo, todos o solo los de un estado, por páginas. */
  async listImports(
    status: string | undefined,
    limit: number,
    cursor?: string,
  ) {
    const startKey =
      cursor === undefined ? undefined : decodeImportsCursor(cursor, status);
    if (cursor !== undefined && !startKey) {
      throw new BadRequestException('cursor inválido para esta lista');
    }

    // Con estado, el índice by-status; sin él, by-date, donde están todos (entity = Import).
    // Las lecturas de un índice son eventualmente consistentes: un import recién creado puede
    // tardar un instante en salir.
    const index =
      status === undefined
        ? {
            IndexName: INDEX.byDate,
            KeyConditionExpression: 'entity = :value',
            ExpressionAttributeValues: { ':value': ENTITY.import },
          }
        : {
            IndexName: INDEX.byStatus,
            KeyConditionExpression: '#status = :value',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':value': status },
          };
    const { Items = [], LastEvaluatedKey } = await db.send(
      new QueryCommand({
        TableName: IMPORTS_TABLE,
        ...index,
        ScanIndexForward: false, // de la fecha más nueva a la más vieja
        Limit: limit,
        ExclusiveStartKey: startKey,
      }),
    );

    return {
      items: Items.map(withoutKeys),
      nextCursor: LastEvaluatedKey ? encodeCursor(LastEvaluatedKey) : undefined,
    };
  }

  /** Las filas rechazadas de un import, en orden de línea y por páginas. */
  async listRejected(id: string, limit: number, cursor?: string) {
    await this.get(id); // 404 si el import no existe

    const startKey =
      cursor === undefined ? undefined : decodeRejectedCursor(cursor, id);
    if (cursor !== undefined && !startKey) {
      throw new BadRequestException('cursor inválido');
    }

    // Una sola consulta: la carpeta del import (PK) y, dentro, las hojas que empiezan
    // por REJECTED#. Vienen ordenadas por la SK, es decir, por número de línea.
    const { Items = [], LastEvaluatedKey } = await db.send(
      new QueryCommand({
        TableName: IMPORTS_TABLE,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :rejected)',
        ExpressionAttributeValues: {
          ':pk': importKey(id).PK,
          ':rejected': 'REJECTED#',
        },
        Limit: limit,
        ExclusiveStartKey: startKey,
      }),
    );

    return {
      items: Items.map(withoutKeys),
      // Si DynamoDB paró por el Limit, dice dónde se quedó: de ahí sale la siguiente página.
      nextCursor: LastEvaluatedKey ? encodeCursor(LastEvaluatedKey) : undefined,
    };
  }

  /**
   * Devuelve el id de import de esa clave, y reserva uno nuevo si es la primera vez.
   * Guarda también la huella del archivo: reusar la clave con otro archivo es un error.
   */
  private async reserveKey(
    idempotencyKey: string,
    csv: string,
  ): Promise<string> {
    const bodyHash = createHash('sha256').update(csv).digest('hex');
    const importId = randomUUID();

    try {
      await db.send(
        new PutCommand({
          TableName: IDEMPOTENCY_TABLE,
          Item: {
            idempotencyKey,
            importId,
            bodyHash,
            expiresAt: Math.floor(Date.now() / 1000) + KEY_TTL_SECONDS,
          },
          // Solo la primera petición con esta clave consigue guardarla.
          ConditionExpression: 'attribute_not_exists(idempotencyKey)',
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
      return importId;
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
      // La clave ya estaba: es un reintento, y error.Item es la fila que guardó el primero.
      if (error.Item?.bodyHash?.S !== bodyHash) {
        throw new UnprocessableEntityException(
          'Esa Idempotency-Key ya se usó con otro archivo',
        );
      }
      return error.Item.importId?.S as string;
    }
  }
}

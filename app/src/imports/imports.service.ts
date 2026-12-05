import { createHash, randomUUID } from 'node:crypto';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import {
  BUCKET,
  IDEMPOTENCY_TABLE,
  IMPORTS_TABLE,
  QUEUE_URL,
  db,
  s3,
  sqs,
} from '../aws';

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

    // 2. El registro del import, a DynamoDB, si no existe ya. Si existe, es un reintento
    //    y se responde con el estado que tenga.
    let status = 'PENDING';
    try {
      await db.send(
        new PutCommand({
          TableName: IMPORTS_TABLE,
          Item: { id, status: 'PENDING', createdAt: new Date().toISOString() },
          ConditionExpression: 'attribute_not_exists(id)',
          // Si la condición falla, DynamoDB devuelve el registro que encontró, sin otra
          // lectura. Viene en su formato crudo: { status: { S: 'DONE' } }, S = texto.
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
      status = error.Item?.status?.S as string;
    }

    // 3. El aviso para el worker, a SQS, mientras siga pendiente: si el intento anterior
    //    murió antes de llegar aquí, el reintento lo arregla. Un aviso de más no hace daño,
    //    porque el worker ignora los imports que ya terminaron.
    if (status === 'PENDING') {
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: QUEUE_URL,
          MessageBody: JSON.stringify({ importId: id }),
        }),
      );
    }

    return { id, status };
  }

  async get(id: string) {
    const { Item } = await db.send(
      new GetCommand({ TableName: IMPORTS_TABLE, Key: { id } }),
    );
    if (!Item) throw new NotFoundException(`No existe el import ${id}`);
    return Item;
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

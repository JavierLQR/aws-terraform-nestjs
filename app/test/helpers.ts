// Utilidades para los tests de integración (los que hablan con LocalStack).
import { createHash, randomUUID } from 'node:crypto';
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import {
  DeleteMessageCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
} from '@aws-sdk/client-sqs';

import {
  BUCKET,
  IDEMPOTENCY_TABLE,
  IMPORTS_TABLE,
  PRODUCTS_TABLE,
  db,
  s3,
  sqs,
} from '../src/aws';

const createdImports: string[] = [];
const createdSkus: string[] = [];
const createdIdempotencyKeys: string[] = [];

/** Anota un import para borrarlo al final: archivo, reporte y registro. */
export function trackImport(id: string): void {
  createdImports.push(id);
}

/** Anota una Idempotency-Key para borrarla al final. */
export function trackIdempotencyKey(key: string): void {
  createdIdempotencyKeys.push(key);
}

/** Un id de import nuevo. Se anota para limpiarlo al final, exista o no. */
export function newImportId(): string {
  const id = randomUUID();
  trackImport(id);
  return id;
}

/** Un sku único, para no chocar con otras ejecuciones. */
export function uniqueSku(): string {
  const sku = `TEST-${randomUUID()}`;
  createdSkus.push(sku);
  return sku;
}

/** Crea solo el registro del import, en PENDING. */
export async function givenImportRecord(): Promise<string> {
  const id = newImportId();
  await db.send(
    new PutCommand({
      TableName: IMPORTS_TABLE,
      Item: { id, status: 'PENDING' },
    }),
  );
  return id;
}

/** Deja un import listo para procesar: el archivo en S3 y su registro en PENDING. */
export async function givenImport(csv: string): Promise<string> {
  const id = await givenImportRecord();
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: `uploads/${id}.csv`,
      Body: csv,
    }),
  );
  return id;
}

/** Guarda una Idempotency-Key que apunta a ese import, como la deja un POST con ese archivo. */
export async function givenIdempotencyKey(
  importId: string,
  csv: string,
): Promise<string> {
  const idempotencyKey = randomUUID();
  trackIdempotencyKey(idempotencyKey);
  await db.send(
    new PutCommand({
      TableName: IDEMPOTENCY_TABLE,
      Item: {
        idempotencyKey,
        importId,
        bodyHash: createHash('sha256').update(csv).digest('hex'),
      },
    }),
  );
  return idempotencyKey;
}

export async function getImport(id: string) {
  const { Item } = await db.send(
    new GetCommand({ TableName: IMPORTS_TABLE, Key: { id } }),
  );
  return Item;
}

/** Borra de LocalStack lo que dejaron los tests, para no ensuciar tu entorno local. */
export async function cleanup(): Promise<void> {
  await Promise.all([
    ...createdImports.flatMap((id) => [
      s3.send(
        new DeleteObjectCommand({ Bucket: BUCKET, Key: `uploads/${id}.csv` }),
      ),
      s3.send(
        new DeleteObjectCommand({ Bucket: BUCKET, Key: `reports/${id}.json` }),
      ),
      db.send(new DeleteCommand({ TableName: IMPORTS_TABLE, Key: { id } })),
    ]),
    ...createdSkus.map((sku) =>
      db.send(new DeleteCommand({ TableName: PRODUCTS_TABLE, Key: { sku } })),
    ),
    ...createdIdempotencyKeys.map((idempotencyKey) =>
      db.send(
        new DeleteCommand({
          TableName: IDEMPOTENCY_TABLE,
          Key: { idempotencyKey },
        }),
      ),
    ),
  ]);
}

type ImportEventMessage = {
  'detail-type': string;
  detail: { importId: string } & Record<string, unknown>;
};

/**
 * Espera a que llegue al buzón (team o user) el evento de ese import, lo saca del
 * buzón y lo devuelve. undefined si no llega en unos `seconds` segundos.
 */
export async function takeEvent(
  inbox: 'team' | 'user',
  importId: string,
  seconds = 30,
): Promise<ImportEventMessage | undefined> {
  const QueueName =
    inbox === 'team' ? process.env.TEAM_INBOX : process.env.USER_INBOX;
  const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName }));

  for (let attempt = 0; attempt < seconds; attempt++) {
    const { Messages = [] } = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
        VisibilityTimeout: 2, // lo que no es nuestro reaparece enseguida para otros tests
      }),
    );
    for (const message of Messages) {
      const event = JSON.parse(message.Body ?? '{}') as ImportEventMessage;
      if (event.detail?.importId === importId) {
        await sqs.send(
          new DeleteMessageCommand({
            QueueUrl,
            ReceiptHandle: message.ReceiptHandle,
          }),
        );
        return event;
      }
    }
  }
  return undefined;
}

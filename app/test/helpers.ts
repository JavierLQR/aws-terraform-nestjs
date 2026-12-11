// Utilidades para los tests de integración (los que hablan con LocalStack).
import { randomUUID } from 'node:crypto';
import {
  GetFunctionUrlConfigCommand,
  LambdaClient,
} from '@aws-sdk/client-lambda';
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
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
import { hashApiKey, newApiKey } from '../src/auth/api-keys';
import {
  deleteSubscription,
  newWebhookSecret,
  saveSubscription,
} from '../src/webhooks/subscriptions';
import {
  ENTITY,
  type RejectedRow,
  apiKeyKey,
  importItem,
  importKey,
  rejectedRowItem,
  withoutKeys,
} from '../src/imports/table';

const createdImports: string[] = [];
// Para pedirle a Lambda la URL del cliente de prueba.
const lambda = new LambdaClient({ endpoint: process.env.AWS_ENDPOINT_URL });
const createdSkus: string[] = [];
const createdWebhooks: string[] = [];
const createdIdempotencyKeys: string[] = [];
const createdApiKeyHashes: string[] = [];

/** Anota un import para borrarlo al final: archivo, reporte y registro. */
export function trackImport(id: string): void {
  createdImports.push(id);
}

/**
 * Da de alta un cliente de API solo en la tabla (su huella), como haría el script
 * scripts/api-client.sh, y devuelve su clave. Se borra al final.
 */
export async function givenApiClient(clientId = 'tests'): Promise<string> {
  const key = newApiKey();
  const hash = hashApiKey(key);
  await db.send(
    new PutCommand({
      TableName: IMPORTS_TABLE,
      Item: {
        ...apiKeyKey(hash),
        entity: ENTITY.apiKey,
        clientId,
        createdAt: new Date().toISOString(),
      },
    }),
  );
  createdApiKeyHashes.push(hash);
  return key;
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

/** Un cliente nuevo para una prueba: así sus listas solo tienen lo que esa prueba crea. */
export function newClientId(): string {
  return `c-${randomUUID().slice(0, 8)}`;
}

/**
 * Registra el cliente de prueba (la Lambda con URL) como webhook de esa empresa, como haría ella
 * con PUT /webhook, y devuelve su secreto. Se borra al final.
 */
export async function givenWebhook(clientId: string): Promise<string> {
  const { FunctionUrl } = await lambda.send(
    new GetFunctionUrlConfigCommand({
      FunctionName: process.env.WEBHOOK_CLIENT_FUNCTION,
    }),
  );
  if (!FunctionUrl) throw new Error('El cliente de prueba no tiene URL');
  const secret = newWebhookSecret();
  await saveSubscription(clientId, {
    url: FunctionUrl,
    secrets: [{ value: secret }],
  });
  createdWebhooks.push(clientId);
  return secret;
}

/** Un sku único, para no chocar con otras ejecuciones. */
export function uniqueSku(): string {
  const sku = `TEST-${randomUUID()}`;
  createdSkus.push(sku);
  return sku;
}

/**
 * Crea solo el registro del import. Por defecto en PROCESSING, "ya tomado": así el relay
 * no lo encola y el test decide qué hacer con él. En PENDING, el sistema desplegado lo
 * procesa solo, como uno que llega por la API. Es del cliente `tests`, el de givenApiClient;
 * con null, no tiene dueño, como los de antes del paso 13.
 */
export async function givenImportRecord(
  status = 'PROCESSING',
  id = newImportId(),
  clientId: string | null = 'tests',
): Promise<string> {
  await db.send(
    new PutCommand({
      TableName: IMPORTS_TABLE,
      Item: importItem(id, { status, ...(clientId && { clientId }) }),
    }),
  );
  return id;
}

/** Deja un import listo para procesar: el archivo en S3 y su registro (ver givenImportRecord). */
export async function givenImport(
  csv: string,
  status?: string,
): Promise<string> {
  const id = newImportId();
  // Primero el archivo, como hace la API: el registro es lo que pone en marcha el proceso.
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: `uploads/${id}.csv`,
      Body: csv,
    }),
  );
  return givenImportRecord(status, id);
}

/**
 * Guarda un import de ese cliente con ese estado y esa fecha de creación, así que sale en sus
 * listas (los índices). Nunca en PENDING: el cartero lo encolaría y el worker intentaría
 * procesarlo.
 */
export async function givenListedImport(
  status: string,
  createdAt: string,
  clientId = 'tests',
): Promise<string> {
  const id = newImportId();
  await db.send(
    new PutCommand({
      TableName: IMPORTS_TABLE,
      Item: importItem(id, { status, createdAt, clientId }),
    }),
  );
  return id;
}

/** Guarda filas rechazadas de un import, como las deja el worker. */
export async function givenRejectedRows(
  id: string,
  rows: RejectedRow[],
): Promise<void> {
  for (const row of rows) {
    await db.send(
      new PutCommand({
        TableName: IMPORTS_TABLE,
        Item: rejectedRowItem(id, row),
      }),
    );
  }
}

// La primera fecha que futureDates aún no ha dado en este archivo de pruebas.
let nextDate = 0;

/**
 * Fechas de dentro de 100 años, así estos imports son los más nuevos de su lista. Parten de
 * la hora actual: cada ejecución es más nueva que la anterior, y si una ejecución cortada
 * (un Ctrl-C) deja restos, la siguiente sigue saliendo por delante. Además, nunca repite ni
 * retrocede: cada llamada empieza después de la última fecha que dio, así los imports de una
 * prueba no se intercalan con los de la anterior aunque vayan muy seguidas.
 */
export function futureDates(count: number): string[] {
  const start = Math.max(Date.now() + 100 * 365 * 24 * 3600 * 1000, nextDate);
  nextDate = start + count * 1000;
  return Array.from({ length: count }, (_, i) =>
    new Date(start + i * 1000).toISOString(),
  );
}

/** Espera a que el worker (la Lambda que dispara la cola) termine el import. Se rinde a los 30 s. */
export async function waitUntilProcessed(id: string) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const item = await getImport(id);
    if (item?.status === 'DONE' || item?.status === 'FAILED') return item;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return getImport(id);
}

/** Un item tal cual está en la tabla de imports, con sus claves: para mirar su forma. */
export async function getItem(key: { PK: string; SK: string }) {
  const { Item } = await db.send(
    new GetCommand({ TableName: IMPORTS_TABLE, Key: key }),
  );
  return Item;
}

export async function getImport(id: string) {
  const { Item } = await db.send(
    new GetCommand({ TableName: IMPORTS_TABLE, Key: importKey(id) }),
  );
  return Item;
}

/** Las filas rechazadas de un import, en orden de línea. */
export async function getRejectedRows(id: string) {
  const { Items = [] } = await db.send(
    new QueryCommand({
      TableName: IMPORTS_TABLE,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :rejected)',
      ExpressionAttributeValues: {
        ':pk': importKey(id).PK,
        ':rejected': 'REJECTED#',
      },
    }),
  );
  return Items.map(withoutKeys);
}

/** Borra todos los items de un import: el import y sus filas rechazadas. */
/**
 * Borra esas claves de una tabla por lotes de 25, ocho lotes a la vez: una a una, las miles de
 * filas de las pruebas grandes tardaban más que el tiempo de la limpieza.
 */
async function deleteKeys(
  TableName: string,
  keys: Record<string, unknown>[],
): Promise<void> {
  const batches: Record<string, unknown>[][] = [];
  for (let i = 0; i < keys.length; i += 25) batches.push(keys.slice(i, i + 25));
  for (let i = 0; i < batches.length; i += 8) {
    await Promise.all(
      batches.slice(i, i + 8).map(async (batch) => {
        let pending = batch.map((Key) => ({ DeleteRequest: { Key } }));
        while (pending.length > 0) {
          const { UnprocessedItems } = await db.send(
            new BatchWriteCommand({ RequestItems: { [TableName]: pending } }),
          );
          pending = (UnprocessedItems?.[TableName] ?? []) as typeof pending;
        }
      }),
    );
  }
}

/** Todo lo de la carpeta de un import (su registro y sus filas rechazadas), página a página. */
async function deleteImportItems(id: string): Promise<void> {
  const keys: Record<string, unknown>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const { Items = [], LastEvaluatedKey } = await db.send(
      new QueryCommand({
        TableName: IMPORTS_TABLE,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': importKey(id).PK },
        ProjectionExpression: 'PK, SK',
        ExclusiveStartKey: startKey,
      }),
    );
    keys.push(...Items);
    startKey = LastEvaluatedKey;
  } while (startKey);
  await deleteKeys(IMPORTS_TABLE, keys);
}

/** Borra de LocalStack lo que dejaron los tests, para no ensuciar tu entorno local. */
export async function cleanup(): Promise<void> {
  await Promise.all([
    ...createdImports.flatMap((id) => [
      s3.send(
        new DeleteObjectCommand({ Bucket: BUCKET, Key: `uploads/${id}.csv` }),
      ),
      deleteImportItems(id),
    ]),
    deleteKeys(
      PRODUCTS_TABLE,
      createdSkus.map((sku) => ({ sku })),
    ),
    ...createdWebhooks.map((clientId) => deleteSubscription(clientId)),
    ...createdApiKeyHashes.map((hash) =>
      db.send(
        new DeleteCommand({ TableName: IMPORTS_TABLE, Key: apiKeyKey(hash) }),
      ),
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
 * Espera a que llegue al buzón (team, user o la DLQ de los webhooks) el evento de ese import,
 * lo saca del buzón y lo devuelve. undefined si no llega en unos `seconds` segundos.
 */
export async function takeEvent(
  inbox: 'team' | 'user' | 'webhooks-dlq',
  importId: string,
  seconds = 30,
): Promise<ImportEventMessage | undefined> {
  const QueueName = {
    team: process.env.TEAM_INBOX,
    user: process.env.USER_INBOX,
    'webhooks-dlq': process.env.WEBHOOKS_DLQ,
  }[inbox];
  const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName }));
  // Un plazo de verdad, no un número de consultas: con el buzón lleno de avisos de otras pruebas,
  // cada consulta vuelve al instante y 30 consultas eran bastante menos de 30 segundos.
  const deadline = Date.now() + seconds * 1000;

  while (Date.now() < deadline) {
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

/** Un intento de entrega tal como lo anotó el cliente de prueba en su buzón. */
export type WebhookAttempt = {
  webhookId: string;
  attempt: number;
  event: string;
  timestamp: number;
  signatureValid: boolean;
  signatures: number;
  status: number;
  body: Record<string, unknown> | null;
};

/**
 * Espera a que el cliente de prueba anote `count` intentos de entrega del webhook de ese
 * import, los saca de su buzón y los devuelve en orden de intento. Si no llegan en unos
 * `seconds` segundos, devuelve los que haya.
 */
export async function takeWebhookAttempts(
  importId: string,
  count: number,
  seconds = 45,
): Promise<WebhookAttempt[]> {
  const { QueueUrl } = await sqs.send(
    new GetQueueUrlCommand({ QueueName: process.env.WEBHOOK_CLIENT_INBOX }),
  );
  const attempts: WebhookAttempt[] = [];
  const deadline = Date.now() + seconds * 1000;

  while (attempts.length < count && Date.now() < deadline) {
    const { Messages = [] } = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
        VisibilityTimeout: 2, // lo que no es nuestro reaparece enseguida para otros tests
      }),
    );
    for (const message of Messages) {
      const attempt = JSON.parse(message.Body ?? '{}') as WebhookAttempt;
      if (attempt.body?.importId === importId) {
        attempts.push(attempt);
        await sqs.send(
          new DeleteMessageCommand({
            QueueUrl,
            ReceiptHandle: message.ReceiptHandle,
          }),
        );
      }
    }
  }
  return attempts.sort((a, b) => a.attempt - b.attempt);
}

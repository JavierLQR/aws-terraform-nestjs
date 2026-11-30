// Tests de integración: necesitan LocalStack arriba y "terraform apply" hecho.
// Se corren con: npm run test:int
import { GetObjectCommand } from '@aws-sdk/client-s3';
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
} from '@aws-sdk/client-sqs';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import type { INestApplication } from '@nestjs/common';

import { createApp } from '../src/app';
import { BUCKET, IMPORTS_TABLE, QUEUE_URL, db, s3, sqs } from '../src/aws';

const CSV =
  'sku,nombre,precio\nA-001,Teclado,89.90\nA-002,Mouse,abc\n,Monitor,499\n';

type ImportResponse = { id: string; status: string };

/** Busca en la cola el mensaje de ese import y lo saca, para no dejar restos. */
async function takeMessageFor(importId: string): Promise<boolean> {
  const { Messages = [] } = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: QUEUE_URL,
      MaxNumberOfMessages: 10,
      VisibilityTimeout: 0, // no esconde los mensajes que no son nuestros
    }),
  );

  const message = Messages.find(
    (m) =>
      (JSON.parse(m.Body ?? '{}') as { importId?: string }).importId ===
      importId,
  );
  if (!message) return false;

  await sqs.send(
    new DeleteMessageCommand({
      QueueUrl: QUEUE_URL,
      ReceiptHandle: message.ReceiptHandle,
    }),
  );
  return true;
}

describe('imports (contra LocalStack)', () => {
  let app: INestApplication;
  let url: string;

  beforeAll(async () => {
    app = await createApp();
    await app.listen(0);
    url = await app.getUrl();
  });

  afterAll(async () => {
    await app.close();
  });

  it('POST /imports guarda el archivo, crea el registro y encola el mensaje', async () => {
    const response = await fetch(`${url}/imports`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/csv' },
      body: CSV,
    });
    const body = (await response.json()) as ImportResponse;

    expect(response.status).toBe(202);
    expect(body).toEqual({
      id: expect.any(String) as string,
      status: 'PENDING',
    });

    const file = await s3.send(
      new GetObjectCommand({ Bucket: BUCKET, Key: `uploads/${body.id}.csv` }),
    );
    expect(await file.Body?.transformToString()).toBe(CSV);

    const { Item } = await db.send(
      new GetCommand({ TableName: IMPORTS_TABLE, Key: { id: body.id } }),
    );
    expect(Item).toMatchObject({ id: body.id, status: 'PENDING' });

    expect(await takeMessageFor(body.id)).toBe(true);
  });

  it('GET /imports/:id devuelve el import recién creado', async () => {
    const created = (await (
      await fetch(`${url}/imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/csv' },
        body: CSV,
      })
    ).json()) as ImportResponse;

    const response = await fetch(`${url}/imports/${created.id}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: created.id,
      status: 'PENDING',
    });

    await takeMessageFor(created.id);
  });

  it('GET /imports/:id responde 404 si ese import no existe', async () => {
    const response = await fetch(`${url}/imports/no-existe`);

    expect(response.status).toBe(404);
  });

  it.each([
    [
      'sin Content-Type: text/csv',
      { 'Content-Type': 'application/json' },
      '{}',
    ],
    ['con el cuerpo vacío', { 'Content-Type': 'text/csv' }, '   '],
  ])('POST /imports responde 400 %s', async (_caso, headers, body) => {
    const response = await fetch(`${url}/imports`, {
      method: 'POST',
      headers,
      body,
    });

    expect(response.status).toBe(400);
  });
});

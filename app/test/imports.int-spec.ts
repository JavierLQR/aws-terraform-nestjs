// Tests de integración: necesitan LocalStack arriba y "terraform apply" hecho.
// Se corren con: npm run test:int
import { randomUUID } from 'node:crypto';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { INestApplication } from '@nestjs/common';

import { createApp } from '../src/app';
import { BUCKET, s3 } from '../src/aws';
import {
  cleanup,
  getImport,
  givenIdempotencyKey,
  givenImport,
  givenImportRecord,
  takeEvent,
  trackIdempotencyKey,
  trackImport,
  uniqueSku,
} from './helpers';

type ImportResponse = { id: string; status: string };

/** Espera a que el worker (la Lambda que dispara la cola) termine el import. Se rinde a los 30 s. */
async function waitUntilProcessed(id: string) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const item = await getImport(id);
    if (item?.status === 'DONE' || item?.status === 'FAILED') return item;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return getImport(id);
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
    await cleanup();
  });

  it('POST /imports guarda el archivo, y la Lambda del worker termina el import', async () => {
    const csv = `sku,nombre,precio\n${uniqueSku()},Teclado,89.90\nA-002,Mouse,abc\n`;

    const response = await fetch(`${url}/imports`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/csv' },
      body: csv,
    });
    const body = (await response.json()) as ImportResponse;
    trackImport(body.id);

    // Lo que hace la API, al momento
    expect(response.status).toBe(202);
    expect(body).toEqual({
      id: expect.any(String) as string,
      status: 'PENDING',
    });

    const file = await s3.send(
      new GetObjectCommand({ Bucket: BUCKET, Key: `uploads/${body.id}.csv` }),
    );
    expect(await file.Body?.transformToString()).toBe(csv);

    // Lo que hace el worker cuando la cola se lo entrega, segundos después
    expect(await waitUntilProcessed(body.id)).toMatchObject({
      status: 'DONE',
      imported: 1,
      rejected: 1,
    });

    // Y el worker desplegado avisa al usuario de cómo terminó.
    expect(await takeEvent('user', body.id)).toMatchObject({
      'detail-type': 'ImportCompleted',
      detail: { importId: body.id, total: 2, imported: 1, rejected: 1 },
    });
  });

  it('POST con la misma Idempotency-Key devuelve el mismo import en vez de crear otro', async () => {
    const key = randomUUID();
    trackIdempotencyKey(key);
    const csv = `sku,nombre,precio\n${uniqueSku()},Teclado,10\n`;
    const post = () =>
      fetch(`${url}/imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/csv', 'Idempotency-Key': key },
        body: csv,
      });

    const first = (await (await post()).json()) as ImportResponse;
    trackImport(first.id);
    const retry = await post(); // el cliente reintenta, por ejemplo tras un timeout

    expect(retry.status).toBe(202);
    expect(((await retry.json()) as ImportResponse).id).toBe(first.id);
  });

  it('si el POST anterior murió antes de encolar, el reintento con la misma clave lo encola', async () => {
    // Lo que dejó ese POST: el archivo, el import en PENDING y la clave, pero ningún mensaje.
    const csv = `sku,nombre,precio\n${uniqueSku()},Teclado,10\n`;
    const id = await givenImport(csv);
    const key = await givenIdempotencyKey(id, csv);

    const retry = await fetch(`${url}/imports`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/csv', 'Idempotency-Key': key },
      body: csv,
    });

    expect(await retry.json()).toEqual({ id, status: 'PENDING' });
    expect(await waitUntilProcessed(id)).toMatchObject({ status: 'DONE' });
  });

  it('la misma Idempotency-Key con otro archivo responde 422', async () => {
    const key = randomUUID();
    trackIdempotencyKey(key);
    const post = (body: string) =>
      fetch(`${url}/imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/csv', 'Idempotency-Key': key },
        body,
      });

    const first = (await (
      await post(`sku,nombre,precio\n${uniqueSku()},Teclado,10\n`)
    ).json()) as ImportResponse;
    trackImport(first.id);
    const reused = await post(`sku,nombre,precio\n${uniqueSku()},Mouse,5\n`);

    expect(reused.status).toBe(422);
  });

  it('POST responde 400 si la Idempotency-Key pasa de 255 caracteres', async () => {
    const response = await fetch(`${url}/imports`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/csv',
        'Idempotency-Key': 'x'.repeat(256),
      },
      body: `sku,nombre,precio\n${uniqueSku()},Teclado,10\n`,
    });

    expect(response.status).toBe(400);
  });

  it('GET /imports/:id devuelve el import', async () => {
    const id = await givenImportRecord();

    const response = await fetch(`${url}/imports/${id}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id, status: 'PENDING' });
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

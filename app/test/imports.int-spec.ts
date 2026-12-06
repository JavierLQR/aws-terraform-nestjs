// Tests de integración: necesitan LocalStack arriba y "terraform apply" hecho.
// Se corren con: npm run test:int
import { randomUUID } from 'node:crypto';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import type { INestApplication } from '@nestjs/common';

import { createApp } from '../src/app';
import { BUCKET, IMPORTS_TABLE, db, s3 } from '../src/aws';
import { importItem } from '../src/imports/table';
import {
  cleanup,
  getImport,
  givenImport,
  givenImportRecord,
  givenRejectedRows,
  takeEvent,
  trackIdempotencyKey,
  trackImport,
  uniqueSku,
} from './helpers';

type ImportResponse = { id: string; status: string };
type RejectedPage = {
  items: { line: number; raw: string; reason: string }[];
  nextCursor?: string;
};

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

  it('un import guardado en la tabla llega al worker sin que nadie lo encole', async () => {
    // Como si la API lo hubiera guardado y muerto justo después: nadie tocó la cola.
    const id = await givenImport(
      `sku,nombre,precio\n${uniqueSku()},Teclado,10\n`,
      'PENDING',
    );

    // El stream anotó el INSERT y el relay lo encoló: el worker lo termina.
    expect(await waitUntilProcessed(id)).toMatchObject({
      status: 'DONE',
      imported: 1,
    });
  });

  it('un import que pasa a DONE avisa al usuario aunque el worker no publique nada', async () => {
    // Como si el worker hubiera guardado DONE y muerto justo después: nadie publicó nada.
    const id = await givenImportRecord();
    await db.send(
      new PutCommand({
        TableName: IMPORTS_TABLE,
        Item: importItem(id, {
          status: 'DONE',
          total: 1,
          imported: 1,
          rejected: 0,
        }),
      }),
    );

    // El stream anotó el cambio a DONE y el relay publicó el evento.
    expect(await takeEvent('user', id)).toMatchObject({
      'detail-type': 'ImportCompleted',
      detail: { importId: id, total: 1, imported: 1, rejected: 0 },
    });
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
    expect(await response.json()).toEqual({ id, status: 'PROCESSING' });
  });

  it('GET /imports/:id/rejected devuelve las filas rechazadas, de 2 en 2 con un cursor', async () => {
    const id = await givenImportRecord('DONE');
    await givenRejectedRows(id, [
      { line: 2, raw: 'A-001,,10', reason: 'falta el nombre' },
      { line: 5, raw: 'A-002,Mouse,abc', reason: 'precio inválido' },
      { line: 12, raw: ',Monitor,499', reason: 'falta el sku' },
    ]);

    const first = await fetch(`${url}/imports/${id}/rejected?limit=2`);
    const page1 = (await first.json()) as RejectedPage;

    // En orden de línea: el 12 va después del 5 gracias a los ceros de la SK.
    expect(first.status).toBe(200);
    expect(page1.items.map((row) => row.line)).toEqual([2, 5]);
    expect(page1.nextCursor).toEqual(expect.any(String));

    const second = await fetch(
      `${url}/imports/${id}/rejected?limit=2&cursor=${page1.nextCursor}`,
    );

    // La última página no trae cursor: no queda nada más.
    expect(await second.json()).toEqual({
      items: [{ line: 12, raw: ',Monitor,499', reason: 'falta el sku' }],
    });
  });

  it('GET /imports/:id/rejected responde 404 si ese import no existe', async () => {
    const response = await fetch(`${url}/imports/no-existe/rejected`);

    expect(response.status).toBe(404);
  });

  it.each([
    ['un cursor inventado', 'cursor=basura'],
    ['un limit fuera de rango', 'limit=500'],
  ])('GET /imports/:id/rejected responde 400 con %s', async (_caso, query) => {
    const id = await givenImportRecord('DONE');

    const response = await fetch(`${url}/imports/${id}/rejected?${query}`);

    expect(response.status).toBe(400);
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

  it('responde a la petición previa del navegador (CORS) y deja mandar Idempotency-Key', async () => {
    const response = await fetch(`${url}/imports`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://web.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,idempotency-key',
      },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-headers')).toMatch(
      /idempotency-key/i,
    );
  });

  it('responde 413 con CORS si el CSV pasa de 5 MB, para que el navegador pueda leer el error', async () => {
    const response = await fetch(`${url}/imports`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/csv', Origin: 'http://web.example' },
      body: 'x'.repeat(5 * 1024 * 1024 + 1),
    });

    expect(response.status).toBe(413);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
  });
});

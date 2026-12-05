// Tests de integración: necesitan LocalStack arriba y "terraform apply" hecho.
// Se corren con: npm run test:int
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { INestApplication } from '@nestjs/common';

import { createApp } from '../src/app';
import { BUCKET, s3 } from '../src/aws';
import {
  cleanup,
  getImport,
  givenImportRecord,
  takeEvent,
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

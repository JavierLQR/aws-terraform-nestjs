// Tests de integración: necesitan LocalStack arriba y "terraform apply" hecho.
// Se corren con: npm run test:int
import { randomUUID } from 'node:crypto';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { INestApplication } from '@nestjs/common';

import { createApp } from '../src/app';
import { BUCKET, IMPORTS_TABLE, PRODUCTS_TABLE, db, s3 } from '../src/aws';
import { importItem } from '../src/imports/table';
import {
  cleanup,
  futureDates,
  givenApiClient,
  getImport,
  getRejectedRows,
  givenImport,
  givenImportRecord,
  givenListedImport,
  givenRejectedRows,
  newClientId,
  newImportId,
  takeEvent,
  trackIdempotencyKey,
  waitUntilProcessed,
  trackImport,
  uniqueSku,
} from './helpers';

type ImportResponse = { id: string; status: string };
type ImportsPage = {
  items: { id: string; status: string; createdAt?: string }[];
  nextCursor?: string;
};
type RejectedPage = {
  items: { line: number; raw: string; reason: string }[];
  nextCursor?: string;
};

type Upload = {
  id: string;
  status: string;
  upload: { url: string; fields: Record<string, string>; expiresAt: string };
};

/** Sube un archivo con el permiso, como haría el cliente: los campos primero, el archivo al final. */
function uploadWith(
  upload: Upload['upload'],
  body: string,
  extraFields: Record<string, string> = {},
) {
  const form = new FormData();
  for (const [name, value] of Object.entries({
    ...upload.fields,
    ...extraFields,
  })) {
    form.append(name, value);
  }
  form.append('file', new Blob([body], { type: 'text/csv' }));
  return fetch(upload.url, { method: 'POST', body: form });
}

// La clave de API de un cliente de prueba: la API la pide en cada llamada (x-api-key).
let apiKey = '';

/** fetch como el cliente de esa clave. */
const fetchAs = (key: string, input: string, init: RequestInit = {}) =>
  fetch(input, {
    ...init,
    headers: {
      'x-api-key': key,
      ...(init.headers as Record<string, string>),
    },
  });

/** fetch con la clave del cliente de prueba. Las pruebas de "sin clave" usan fetch a secas. */
const apiFetch = (input: string, init: RequestInit = {}) =>
  fetchAs(apiKey, input, init);

/** Pide la lista hasta que cumple la condición: el índice se pone al día un instante después. */
async function listUntil(
  url: string,
  ready: (page: ImportsPage) => boolean,
  key = apiKey,
): Promise<ImportsPage> {
  let page: ImportsPage = { items: [] };
  for (let attempt = 0; attempt < 20; attempt++) {
    page = (await (await fetchAs(key, url)).json()) as ImportsPage;
    if (ready(page)) return page;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return page;
}

describe('imports (contra LocalStack)', () => {
  let app: INestApplication;
  let url: string;

  beforeAll(async () => {
    app = await createApp();
    await app.listen(0);
    url = await app.getUrl();
    apiKey = await givenApiClient();
  });

  afterAll(async () => {
    try {
      await app.close();
    } finally {
      await cleanup(); // aunque falle el cierre, no deja restos en la tabla
    }
  });

  it('POST /imports guarda el archivo, y la Lambda del worker termina el import', async () => {
    const csv = `sku,nombre,precio\n${uniqueSku()},Teclado,89.90\nA-002,Mouse,abc\n`;

    const response = await apiFetch(`${url}/imports`, {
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
    trackIdempotencyKey(`tests#${key}`); // se guarda con el cliente delante
    const csv = `sku,nombre,precio\n${uniqueSku()},Teclado,10\n`;
    const post = () =>
      apiFetch(`${url}/imports`, {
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

  it('un archivo que llega a uploads/ pone en marcha el import que lo esperaba', async () => {
    const id = await givenImportRecord('AWAITING_UPLOAD');

    // El cliente sube su archivo directo a S3 (aquí, con el SDK): S3 avisa y el import arranca.
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: `uploads/${id}.csv`,
        Body: `sku,nombre,precio\n${uniqueSku()},Teclado,10\n`,
      }),
    );

    expect(await waitUntilProcessed(id)).toMatchObject({
      status: 'DONE',
      imported: 1,
    });
  });

  it('si una sku se repite en el archivo, gana la última fila, como al reimportar', async () => {
    const sku = uniqueSku();
    const id = await givenImport(
      `sku,nombre,precio\n${sku},Primero,10\n${sku},Segundo,20\n`,
      'PENDING',
    );

    expect(await waitUntilProcessed(id)).toMatchObject({
      status: 'DONE',
      imported: 2,
    });
    const { Item } = await db.send(
      new GetCommand({ TableName: PRODUCTS_TABLE, Key: { sku } }),
    );
    expect(Item).toMatchObject({ name: 'Segundo', price: 20 });
  });

  it('un CSV de 5 000 filas termina: el worker guarda los productos por lotes', async () => {
    const rows = Array.from(
      { length: 5000 },
      (_, i) => `${uniqueSku()},Producto ${i},10.50`,
    );
    const id = await givenImport(
      `sku,nombre,precio\n${rows.join('\n')}\n`,
      'PENDING',
    );

    expect(await waitUntilProcessed(id)).toMatchObject({
      status: 'DONE',
      imported: 5000,
    });
  });

  it('POST /imports/uploads crea el import en espera y da un permiso para subir su archivo', async () => {
    const response = await apiFetch(`${url}/imports/uploads`, {
      method: 'POST',
    });
    const body = (await response.json()) as Upload;
    trackImport(body.id);

    expect(response.status).toBe(201);
    expect(body).toEqual({
      id: expect.any(String) as string,
      status: 'AWAITING_UPLOAD',
      upload: {
        url: expect.any(String) as string,
        fields: expect.objectContaining({
          key: `uploads/${body.id}.csv`,
          'Content-Type': 'text/csv',
        }) as Record<string, string>,
        expiresAt: expect.any(String) as string,
      },
    });
    expect(await getImport(body.id)).toMatchObject({
      status: 'AWAITING_UPLOAD',
      clientId: 'tests',
    });

    const uploaded = await uploadWith(
      body.upload,
      `sku,nombre,precio\n${uniqueSku()},Teclado,10\n`,
    );
    expect(uploaded.status).toBe(204);
    expect(await waitUntilProcessed(body.id)).toMatchObject({
      status: 'DONE',
      imported: 1,
    });
  });

  it('el permiso no deja subir un archivo de más de 10 MB', async () => {
    const { id, upload } = (await (
      await apiFetch(`${url}/imports/uploads`, { method: 'POST' })
    ).json()) as Upload;
    trackImport(id);

    const response = await uploadWith(upload, 'a'.repeat(10 * 1024 * 1024 + 1));

    expect(response.status).toBe(400);
    expect(await response.text()).toContain('EntityTooLarge');
    expect(await getImport(id)).toMatchObject({ status: 'AWAITING_UPLOAD' });
  });

  it('el permiso no sirve para otro archivo', async () => {
    const { id, upload } = (await (
      await apiFetch(`${url}/imports/uploads`, { method: 'POST' })
    ).json()) as Upload;
    trackImport(id);

    const response = await uploadWith(upload, 'sku,nombre,precio\n', {
      key: `uploads/otro-${id}.csv`,
    });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });

  it('GET /imports?status=AWAITING_UPLOAD lista los que esperan su archivo', async () => {
    const [createdAt] = futureDates(1);
    const id = await givenListedImport('AWAITING_UPLOAD', createdAt);

    const page = await listUntil(
      `${url}/imports?status=AWAITING_UPLOAD&limit=100`,
      (listed) => (listed.items ?? []).some((item) => item.id === id),
    );

    expect((page.items ?? []).map((item) => item.id)).toContain(id);
  });

  it('un CSV de 5 000 filas rechazadas termina, cuenta todas y guarda las primeras 1 000', async () => {
    const rows = Array.from(
      { length: 5000 },
      (_, i) => `RECH-${i},Producto ${i},abc`,
    );
    const id = await givenImport(
      `sku,nombre,precio\n${rows.join('\n')}\n`,
      'PENDING',
    );

    expect(await waitUntilProcessed(id)).toMatchObject({
      status: 'DONE',
      imported: 0,
      rejected: 5000,
    });
    // Cada fila guardada es un cambio del stream que el relay tiene que leer: con tope, un
    // archivo mal escrito no retrasa los avisos de los demás.
    const stored = await getRejectedRows(id);
    expect(stored).toHaveLength(1000);
    expect(stored[0]).toMatchObject({ line: 2 });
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
    trackIdempotencyKey(`tests#${key}`); // se guarda con el cliente delante
    const post = (body: string) =>
      apiFetch(`${url}/imports`, {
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
    const response = await apiFetch(`${url}/imports`, {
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

    const response = await apiFetch(`${url}/imports/${id}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id,
      status: 'PROCESSING',
      clientId: 'tests',
    });
  });

  it('GET /imports?status=FAILED devuelve los de ese estado, del más nuevo al más viejo, por páginas', async () => {
    const [t1, t2, t3] = futureDates(3);
    const oldest = await givenListedImport('FAILED', t1);
    const middle = await givenListedImport('FAILED', t2);
    const newest = await givenListedImport('FAILED', t3);

    const page1 = await listUntil(
      `${url}/imports?status=FAILED&limit=2`,
      (page) => page.items[0]?.id === newest,
    );
    expect(page1.items.map((item) => item.id)).toEqual([newest, middle]);
    expect(page1.nextCursor).toEqual(expect.any(String));

    const page2 = (await (
      await apiFetch(
        `${url}/imports?status=FAILED&limit=2&cursor=${page1.nextCursor}`,
      )
    ).json()) as ImportsPage;
    expect(page2.items[0].id).toBe(oldest);

    // Ese cursor es de la lista de FAILED: con otro estado no vale.
    const other = await apiFetch(
      `${url}/imports?status=DONE&cursor=${page1.nextCursor}`,
    );
    expect(other.status).toBe(400);
  });

  it('GET /imports sin status devuelve todos los estados, del más nuevo al más viejo', async () => {
    const [t1, t2, t3] = futureDates(3);
    const done = await givenListedImport('DONE', t1);
    const failed = await givenListedImport('FAILED', t2);
    const processing = await givenListedImport('PROCESSING', t3);
    const ours = [processing, failed, done];

    const page = await listUntil(`${url}/imports?limit=100`, (listed) =>
      ours.every((id) => listed.items.some((item) => item.id === id)),
    );
    expect(
      page.items.map((item) => item.id).filter((id) => ours.includes(id)),
    ).toEqual(ours);
  });

  it.each([
    ['un estado que no existe', 'status=RARO'],
    ['un estado en minúsculas', 'status=failed'],
    ['un limit fuera de rango', 'limit=0'],
    ['un cursor inventado', 'cursor=basura'],
  ])('GET /imports responde 400 con %s', async (_caso, query) => {
    const response = await apiFetch(`${url}/imports?${query}`);

    expect(response.status).toBe(400);
  });

  it('GET /imports responde 400 con todos los fallos a la vez, no solo el primero', async () => {
    const response = await apiFetch(`${url}/imports?status=RARO&limit=0`);
    const body = (await response.json()) as { message: unknown };

    expect(response.status).toBe(400);
    expect(body.message).toHaveLength(2);
    expect(body.message).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/status/) as string,
        expect.stringMatching(/limit/) as string,
      ]),
    );
  });

  it('GET /imports/:id/rejected devuelve las filas rechazadas, de 2 en 2 con un cursor', async () => {
    const id = await givenImportRecord('DONE');
    await givenRejectedRows(id, [
      { line: 2, raw: 'A-001,,10', reason: 'falta el nombre' },
      { line: 5, raw: 'A-002,Mouse,abc', reason: 'precio inválido' },
      { line: 12, raw: ',Monitor,499', reason: 'falta el sku' },
    ]);

    const first = await apiFetch(`${url}/imports/${id}/rejected?limit=2`);
    const page1 = (await first.json()) as RejectedPage;

    // En orden de línea: el 12 va después del 5 gracias a los ceros de la SK.
    expect(first.status).toBe(200);
    expect(page1.items.map((row) => row.line)).toEqual([2, 5]);
    expect(page1.nextCursor).toEqual(expect.any(String));

    const second = await apiFetch(
      `${url}/imports/${id}/rejected?limit=2&cursor=${page1.nextCursor}`,
    );

    // La última página no trae cursor: no queda nada más.
    expect(await second.json()).toEqual({
      items: [{ line: 12, raw: ',Monitor,499', reason: 'falta el sku' }],
    });
  });

  it('GET /imports/:id/rejected responde 404 si ese import no existe', async () => {
    const response = await apiFetch(`${url}/imports/no-existe/rejected`);

    expect(response.status).toBe(404);
  });

  it.each([
    ['un cursor inventado', 'cursor=basura'],
    ['un limit fuera de rango', 'limit=500'],
  ])('GET /imports/:id/rejected responde 400 con %s', async (_caso, query) => {
    const id = await givenImportRecord('DONE');

    const response = await apiFetch(`${url}/imports/${id}/rejected?${query}`);

    expect(response.status).toBe(400);
  });

  it('GET /imports/:id responde 404 si ese import no existe', async () => {
    const response = await apiFetch(`${url}/imports/no-existe`);

    expect(response.status).toBe(404);
  });

  it('un import subido sale en la lista de su cliente y no en la de otro', async () => {
    const mine = await givenApiClient(newClientId());
    const other = await givenApiClient(newClientId());
    const response = await fetchAs(mine, `${url}/imports`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/csv' },
      body: `sku,nombre,precio\n${uniqueSku()},Teclado,10\n`,
    });
    const { id } = (await response.json()) as ImportResponse;
    trackImport(id);

    const page = await listUntil(
      `${url}/imports`,
      (listed) => listed.items.length > 0,
      mine,
    );
    expect(page.items.map((item) => item.id)).toEqual([id]);
    // Ya está en el índice (su cliente lo ve): la lista vacía del otro significa algo.
    const others = (await (
      await fetchAs(other, `${url}/imports`)
    ).json()) as ImportsPage;
    expect(others.items).toEqual([]);
  });

  it('GET /imports/:id de otro cliente responde 404, igual que si no existiera', async () => {
    const id = await givenImportRecord('PROCESSING', newImportId(), 'otro');

    const response = await apiFetch(`${url}/imports/${id}`);

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      message: `No existe el import ${id}`,
    });
  });

  it('GET /imports/:id de un import sin dueño responde 404', async () => {
    const id = await givenImportRecord('DONE', newImportId(), null);

    expect((await apiFetch(`${url}/imports/${id}`)).status).toBe(404);
  });

  it('GET /imports/:id/rejected de otro cliente responde 404', async () => {
    const id = await givenImportRecord('DONE', newImportId(), 'otro');
    await givenRejectedRows(id, [
      { line: 2, raw: 'A-001,,10', reason: 'falta el nombre' },
    ]);

    expect((await apiFetch(`${url}/imports/${id}/rejected`)).status).toBe(404);
  });

  it('la misma Idempotency-Key en dos clientes crea dos imports distintos', async () => {
    const otherClient = newClientId();
    const otherKey = await givenApiClient(otherClient);
    const key = randomUUID();
    trackIdempotencyKey(`tests#${key}`);
    trackIdempotencyKey(`${otherClient}#${key}`);
    const post = (as: string) =>
      fetchAs(as, `${url}/imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/csv', 'Idempotency-Key': key },
        body: `sku,nombre,precio\n${uniqueSku()},Teclado,10\n`,
      });

    // Cada uno con su archivo: entre clientes distintos no es "otro archivo con la misma clave".
    const responses = [await post(apiKey), await post(otherKey)];
    const bodies = (await Promise.all(
      responses.map((response) => response.json()),
    )) as ImportResponse[];
    for (const { id } of bodies) if (id) trackImport(id);

    expect(responses.map((response) => response.status)).toEqual([202, 202]);
    expect(bodies[0].id).not.toBe(bodies[1].id);
  });

  it.each([
    [
      'sin Content-Type: text/csv',
      { 'Content-Type': 'application/json' },
      '{}',
    ],
    ['con el cuerpo vacío', { 'Content-Type': 'text/csv' }, '   '],
  ])('POST /imports responde 400 %s', async (_caso, headers, body) => {
    const response = await apiFetch(`${url}/imports`, {
      method: 'POST',
      headers,
      body,
    });

    expect(response.status).toBe(400);
  });

  it('responde a la petición previa del navegador (CORS), sin clave, y deja mandar x-api-key e Idempotency-Key', async () => {
    // El navegador hace esta pregunta sin credenciales: tiene que contestarse sin clave.
    const response = await fetch(`${url}/imports`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://web.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers':
          'content-type,idempotency-key,x-api-key',
      },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-headers')).toMatch(
      /idempotency-key/i,
    );
    expect(response.headers.get('access-control-allow-headers')).toMatch(
      /x-api-key/i,
    );
  });

  it('sin clave de API responde 401', async () => {
    const response = await fetch(`${url}/imports`);

    expect(response.status).toBe(401);
    expect(((await response.json()) as { message: string }).message).toBe(
      'Falta la clave de API (header x-api-key)',
    );
  });

  it('con una clave que no existe responde 401', async () => {
    const response = await fetch(`${url}/imports`, {
      headers: {
        'x-api-key': 'cli_no-existe-00000000000000000000000000000000000',
      },
    });

    expect(response.status).toBe(401);
    expect(((await response.json()) as { message: string }).message).toBe(
      'La clave de API no es válida',
    );
  });

  it('el import guarda el cliente que lo subió', async () => {
    const acmeKey = await givenApiClient('acme');

    const created = (await (
      await fetch(`${url}/imports`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/csv', 'x-api-key': acmeKey },
        body: `sku,nombre,precio\n${uniqueSku()},Teclado,89.90\n`,
      })
    ).json()) as { id: string };
    trackImport(created.id);

    // Lo lee quien lo subió: para cualquier otro cliente ese import no existe.
    const record = (await (
      await fetchAs(acmeKey, `${url}/imports/${created.id}`)
    ).json()) as Record<string, unknown>;
    expect(record).toMatchObject({ id: created.id, clientId: 'acme' });
  });

  it('responde 413 con CORS si el CSV pasa de 5 MB, para que el navegador pueda leer el error', async () => {
    const response = await apiFetch(`${url}/imports`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/csv', Origin: 'http://web.example' },
      body: 'x'.repeat(5 * 1024 * 1024 + 1),
    });

    expect(response.status).toBe(413);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
  });
});

// La misma batería para cada forma de hablar con la tabla de imports: nuestro mini-SDK,
// DynamoDB-Toolbox y ElectroDB. Si todas pasan, se pueden intercambiar sin que la app note la
// diferencia, y los datos que deja una los lee cualquiera (también los de antes de este paso).
import { PutObjectCommand } from '@aws-sdk/client-s3';

import { BUCKET, db, s3 } from '../src/aws';
import {
  type ImportRecord,
  type ImportsStore,
  type Page,
  InvalidCursorError,
  importsStore,
} from '../src/imports/imports.store';
import {
  cleanup,
  futureDates,
  getImport,
  getItem,
  givenListedImport,
  givenRejectedRows,
  newClientId,
  newImportId,
  uniqueSku,
  waitUntilProcessed,
} from './helpers';
import { electroStore } from './stores/electrodb.store';
import { toolboxStore } from './stores/toolbox.store';

const STORES: [string, ImportsStore][] = [
  ['nuestro mini-SDK', importsStore],
  ['DynamoDB-Toolbox', toolboxStore],
  ['ElectroDB', electroStore],
];

/** Pide la lista hasta que cumple la condición: los índices se ponen al día un instante después. */
async function listUntil(
  store: ImportsStore,
  options: Parameters<ImportsStore['list']>[0],
  ready: (page: Page<ImportRecord>) => boolean,
): Promise<Page<ImportRecord>> {
  let page: Page<ImportRecord> = { items: [] };
  for (let attempt = 0; attempt < 20; attempt++) {
    page = await store.list(options);
    if (ready(page)) return page;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return page;
}

const ids = (page: Page<ImportRecord>) => page.items.map((item) => item.id);

const row = (line: number) => ({
  line,
  raw: `fila ${line}`,
  reason: `motivo ${line}`,
});

afterAll(cleanup);

describe.each(STORES)('%s (contra LocalStack)', (_name, store) => {
  it('create guarda un import nuevo con la forma de siempre, y get lo devuelve sin claves internas', async () => {
    const id = newImportId();
    const [createdAt] = futureDates(1);

    expect(
      await store.create({ id, status: 'DONE', createdAt, clientId: 'acme' }),
    ).toEqual({ created: true });

    expect(await store.get(id)).toEqual({
      id,
      status: 'DONE',
      createdAt,
      clientId: 'acme',
    });
    expect(await getImport(id)).toMatchObject({
      PK: `IMPORT#${id}`,
      SK: 'META',
      entity: 'Import',
      id,
      status: 'DONE',
      createdAt,
      clientId: 'acme',
      clientCreatedAt: `acme#${createdAt}`,
    });
  });

  it('create con un id que ya existe no lo pisa y devuelve el estado que tiene', async () => {
    const id = newImportId();
    const [first, second] = futureDates(2);
    await store.create({
      id,
      status: 'DONE',
      createdAt: first,
      clientId: 'acme',
    });

    expect(
      await store.create({
        id,
        status: 'FAILED',
        createdAt: second,
        clientId: 'acme',
      }),
    ).toEqual({ created: false, status: 'DONE' });
    expect(await store.get(id)).toMatchObject({
      status: 'DONE',
      createdAt: first,
    });
  });

  it('get lee un import guardado por otra implementación, y devuelve undefined si no existe', async () => {
    const [createdAt] = futureDates(1);
    const id = await givenListedImport('FAILED', createdAt);

    expect(await store.get(id)).toEqual({
      id,
      status: 'FAILED',
      createdAt,
      clientId: 'tests',
    });
    expect(await store.get(newImportId())).toBeUndefined();
  });

  it('list por estado: del más nuevo al más viejo, por páginas', async () => {
    const [t1, t2, t3] = futureDates(3);
    const [oldest, middle, newest] = [
      newImportId(),
      newImportId(),
      newImportId(),
    ];
    const client = newClientId();
    await store.create({
      id: oldest,
      status: 'FAILED',
      createdAt: t1,
      clientId: client,
    });
    await store.create({
      id: middle,
      status: 'FAILED',
      createdAt: t2,
      clientId: client,
    });
    await store.create({
      id: newest,
      status: 'FAILED',
      createdAt: t3,
      clientId: client,
    });

    const page1 = await listUntil(
      store,
      { clientId: client, status: 'FAILED', limit: 2 },
      (page) => page.items[0]?.id === newest,
    );
    expect(ids(page1)).toEqual([newest, middle]);
    expect(page1.nextCursor).toEqual(expect.any(String));

    const page2 = await store.list({
      clientId: client,
      status: 'FAILED',
      limit: 2,
      cursor: page1.nextCursor,
    });
    expect(ids(page2)).toEqual([oldest]);
  });

  it('list sin estado devuelve todos los estados, del más nuevo al más viejo', async () => {
    const [t1, t2, t3] = futureDates(3);
    const [done, failed, processing] = [
      newImportId(),
      newImportId(),
      newImportId(),
    ];
    const client = newClientId();
    await store.create({
      id: done,
      status: 'DONE',
      createdAt: t1,
      clientId: client,
    });
    await store.create({
      id: failed,
      status: 'FAILED',
      createdAt: t2,
      clientId: client,
    });
    await store.create({
      id: processing,
      status: 'PROCESSING',
      createdAt: t3,
      clientId: client,
    });

    const page = await listUntil(
      store,
      { clientId: client, limit: 100 },
      (p) => p.items.length === 3,
    );

    expect(ids(page)).toEqual([processing, failed, done]);
  });

  it('list rechaza un cursor de otra lista', async () => {
    const [t1, t2] = futureDates(2);
    const newest = newImportId();
    const client = newClientId();
    await store.create({
      id: newImportId(),
      status: 'FAILED',
      createdAt: t1,
      clientId: client,
    });
    await store.create({
      id: newest,
      status: 'FAILED',
      createdAt: t2,
      clientId: client,
    });
    const page = await listUntil(
      store,
      { clientId: client, status: 'FAILED', limit: 1 },
      (p) => p.items[0]?.id === newest,
    );

    await expect(
      store.list({
        clientId: client,
        status: 'DONE',
        limit: 1,
        cursor: page.nextCursor,
      }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(
      store.list({ clientId: client, limit: 1, cursor: 'basura' }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it('list solo trae los imports de ese cliente, aunque otro empiece por el mismo nombre', async () => {
    const client = newClientId();
    const neighbour = `${client}-sur`;
    const [t1, t2] = futureDates(2);
    const [mine, theirs] = [newImportId(), newImportId()];
    await store.create({
      id: mine,
      status: 'FAILED',
      createdAt: t1,
      clientId: client,
    });
    await store.create({
      id: theirs,
      status: 'FAILED',
      createdAt: t2,
      clientId: neighbour,
    });
    // Primero se espera a que el del vecino esté en el índice: así su ausencia significa algo.
    await listUntil(store, { clientId: neighbour, limit: 10 }, (p) =>
      ids(p).includes(theirs),
    );

    expect(
      ids(await store.list({ clientId: client, status: 'FAILED', limit: 10 })),
    ).toEqual([mine]);
    expect(ids(await store.list({ clientId: client, limit: 10 }))).toEqual([
      mine,
    ]);
  });

  it('list rechaza un cursor de la lista de otro cliente', async () => {
    const [mine, other] = [newClientId(), newClientId()];
    const [t1, t2, t3, t4] = futureDates(4);
    const newest = newImportId();
    await store.create({
      id: newImportId(),
      status: 'FAILED',
      createdAt: t1,
      clientId: mine,
    });
    await store.create({
      id: newest,
      status: 'FAILED',
      createdAt: t2,
      clientId: mine,
    });
    await store.create({
      id: newImportId(),
      status: 'FAILED',
      createdAt: t3,
      clientId: other,
    });
    await store.create({
      id: newImportId(),
      status: 'FAILED',
      createdAt: t4,
      clientId: other,
    });
    const page = await listUntil(
      store,
      { clientId: mine, status: 'FAILED', limit: 1 },
      (p) => p.items[0]?.id === newest,
    );

    // El cursor apunta dentro de la lista de mine: con otro cliente no vale.
    await expect(
      store.list({
        clientId: other,
        status: 'FAILED',
        limit: 1,
        cursor: page.nextCursor,
      }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it('claim deja el import en PROCESSING; con el import terminado devuelve false; sin import, lanza error', async () => {
    const id = newImportId();
    const [createdAt] = futureDates(1);
    await store.create({
      id,
      status: 'PROCESSING',
      createdAt,
      clientId: 'acme',
    });

    expect(await store.claim(id)).toBe(true);
    expect(await store.get(id)).toMatchObject({ status: 'PROCESSING' });

    await store.update(id, { status: 'DONE' });
    expect(await store.claim(id)).toBe(false);

    const missing = newImportId();
    await expect(store.claim(missing)).rejects.toThrow();
    expect(await getImport(missing)).toBeUndefined();
  });

  it('markUploaded pasa a PENDING solo un import que espera su archivo', async () => {
    const [waiting, done] = [newImportId(), newImportId()];
    const [t1, t2] = futureDates(2);
    await store.create({
      id: waiting,
      status: 'AWAITING_UPLOAD',
      createdAt: t1,
      clientId: 'acme',
    });
    await store.create({
      id: done,
      status: 'DONE',
      createdAt: t2,
      clientId: 'acme',
    });

    expect(await store.markUploaded(waiting)).toBe(true);
    // Su archivo, justo después: así el worker desplegado, que lo toma un instante más tarde,
    // lo termina en vez de reintentarlo hasta la DLQ. Subirlo antes no vale: el aviso de S3
    // lo pondría en marcha primero y markUploaded devolvería false.
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: `uploads/${waiting}.csv`,
        Body: `sku,nombre,precio\n${uniqueSku()},Teclado,10\n`,
      }),
    );
    // Ya en PENDING, el sistema desplegado lo procesa como cualquier otro, y termina.
    expect(await waitUntilProcessed(waiting)).toMatchObject({ status: 'DONE' });
    // S3 puede repetir el aviso, y la segunda vez ya no espera nada.
    expect(await store.markUploaded(waiting)).toBe(false);
    expect(await store.markUploaded(done)).toBe(false);
    expect(await store.get(done)).toMatchObject({ status: 'DONE' });

    const missing = newImportId();
    expect(await store.markUploaded(missing)).toBe(false);
    expect(await getImport(missing)).toBeUndefined();
  });

  it('ante un conflicto basta una petición: lo que había llega en la misma respuesta', async () => {
    const id = newImportId();
    const [createdAt] = futureDates(1);
    await store.create({ id, status: 'DONE', createdAt, clientId: 'acme' });
    const sends = jest.spyOn(db, 'send');
    try {
      expect(
        await store.create({
          id,
          status: 'FAILED',
          createdAt,
          clientId: 'acme',
        }),
      ).toEqual({
        created: false,
        status: 'DONE',
      });
      expect(await store.claim(id)).toBe(false);
      await expect(store.claim(newImportId())).rejects.toThrow();

      // Una petición por operación: sin una lectura extra para saber qué había.
      expect(sends).toHaveBeenCalledTimes(3);
    } finally {
      sends.mockRestore();
    }
  });

  it('update cambia los campos; con un import que no existe lanza error y no crea nada', async () => {
    const id = newImportId();
    const [createdAt] = futureDates(1);
    await store.create({
      id,
      status: 'PROCESSING',
      createdAt,
      clientId: 'acme',
    });

    await store.update(id, {
      status: 'DONE',
      total: 3,
      imported: 2,
      rejected: 1,
    });

    expect(await store.get(id)).toEqual({
      id,
      status: 'DONE',
      createdAt,
      clientId: 'acme',
      total: 3,
      imported: 2,
      rejected: 1,
    });
    const missing = newImportId();
    await expect(
      store.update(missing, { status: 'FAILED', error: 'no existe' }),
    ).rejects.toThrow();
    expect(await getImport(missing)).toBeUndefined();
  });

  it('addRejectedRows guarda cada fila con la forma de siempre, y listRejected las da en orden de línea, por páginas', async () => {
    const id = newImportId();
    const [createdAt] = futureDates(1);
    await store.create({ id, status: 'DONE', createdAt, clientId: 'acme' });

    await store.addRejectedRows(id, [row(12), row(3), row(7)]);

    expect(
      await getItem({ PK: `IMPORT#${id}`, SK: 'REJECTED#000003' }),
    ).toMatchObject({ entity: 'RejectedRow', ...row(3) });
    const page1 = await store.listRejected(id, { limit: 2 });
    expect(page1.items).toEqual([row(3), row(7)]);
    expect(page1.nextCursor).toEqual(expect.any(String));
    const page2 = await store.listRejected(id, {
      limit: 2,
      cursor: page1.nextCursor,
    });
    expect(page2.items).toEqual([row(12)]);
    expect(page2.nextCursor).toBeUndefined();
  });

  it('listRejected lee filas guardadas por otra implementación, y rechaza un cursor de otro import', async () => {
    const [first, second] = [newImportId(), newImportId()];
    const rows = [row(1), row(2), row(3)];
    await givenRejectedRows(first, rows);

    expect((await store.listRejected(first, { limit: 10 })).items).toEqual(
      rows,
    );

    const page = await store.listRejected(first, { limit: 1 });
    await expect(
      store.listRejected(second, { limit: 1, cursor: page.nextCursor }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });
});

// Lo que escribe cada una lo lee cualquiera, exactamente igual: ni un campo de más (como las
// marcas que deja una librería) ni uno de menos.
describe.each(STORES)('lo que escribe %s', (_writer, writer) => {
  it.each(STORES)('lo lee %s exactamente igual', async (_reader, reader) => {
    const id = newImportId();
    const [createdAt] = futureDates(1);
    await writer.create({ id, status: 'DONE', createdAt, clientId: 'acme' });
    await writer.update(id, { total: 2, imported: 1, rejected: 1 });
    await writer.addRejectedRows(id, [row(4)]);

    // Todas escriben la misma etiqueta de orden: comparten los índices de las listas.
    expect(await getImport(id)).toMatchObject({
      clientCreatedAt: `acme#${createdAt}`,
    });
    expect(await reader.get(id)).toEqual({
      id,
      status: 'DONE',
      createdAt,
      clientId: 'acme',
      total: 2,
      imported: 1,
      rejected: 1,
    });
    expect((await reader.listRejected(id, { limit: 10 })).items).toEqual([
      row(4),
    ]);
  });
});

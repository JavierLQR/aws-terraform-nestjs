// Tests de integración: necesitan LocalStack arriba y "terraform apply" hecho.
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { GetCommand } from '@aws-sdk/lib-dynamodb';

import { BUCKET, PRODUCTS_TABLE, db, s3 } from '../src/aws';
import { processImport } from '../src/imports/import.processor';
import {
  cleanup,
  getImport,
  givenImport,
  givenImportRecord,
  newImportId,
  takeEvent,
  uniqueSku,
} from './helpers';

describe('processImport (contra LocalStack)', () => {
  // processImport escribe sus logs; aquí se silencian para no ensuciar la salida.
  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await cleanup();
  });

  it('guarda los productos válidos, escribe el reporte de rechazados y marca el import como DONE', async () => {
    const sku = uniqueSku();
    const id = await givenImport(
      `sku,nombre,precio\n${sku},Teclado,89.90\nA-002,Mouse,abc\n,Monitor,499\n`,
    );

    await processImport(id);

    expect(await getImport(id)).toMatchObject({
      status: 'DONE',
      total: 3,
      imported: 1,
      rejected: 2,
      reportKey: `reports/${id}.json`,
    });

    const product = await db.send(
      new GetCommand({ TableName: PRODUCTS_TABLE, Key: { sku } }),
    );
    expect(product.Item).toEqual({ sku, name: 'Teclado', price: 89.9 });

    const report = await s3.send(
      new GetObjectCommand({ Bucket: BUCKET, Key: `reports/${id}.json` }),
    );
    expect(JSON.parse((await report.Body?.transformToString()) ?? '')).toEqual([
      {
        line: 3,
        raw: 'A-002,Mouse,abc',
        reason: expect.stringMatching(/precio/i) as string,
      },
      {
        line: 4,
        raw: ',Monitor,499',
        reason: expect.stringMatching(/sku/i) as string,
      },
    ]);

    // Y avisa al usuario de cómo terminó su import.
    expect(await takeEvent('user', id)).toMatchObject({
      'detail-type': 'ImportCompleted',
      detail: { importId: id, total: 3, imported: 1, rejected: 2 },
    });
  });

  it('marca el import como FAILED, sin lanzar error, si el archivo no es un CSV de productos', async () => {
    const id = await givenImport('esto no es un csv de productos\n');

    await processImport(id);

    expect(await getImport(id)).toMatchObject({
      status: 'FAILED',
      error: expect.stringMatching(/sku,nombre,precio/) as string,
    });

    // Avisa al equipo y al usuario de que falló, y por qué.
    const failed = {
      'detail-type': 'ImportFailed',
      detail: {
        importId: id,
        reason: expect.stringMatching(/sku,nombre,precio/) as string,
      },
    };
    expect(await takeEvent('team', id)).toMatchObject(failed);
    expect(await takeEvent('user', id)).toMatchObject(failed);
  });

  it('un mensaje repetido de un import ya terminado no lo reprocesa ni vuelve a avisar', async () => {
    const id = await givenImport(
      `sku,nombre,precio\n${uniqueSku()},Teclado,10\n`,
    );
    await processImport(id);
    expect(await takeEvent('user', id)).toMatchObject({
      'detail-type': 'ImportCompleted',
    });

    await processImport(id); // el mismo mensaje, entregado otra vez

    expect(await getImport(id)).toMatchObject({ status: 'DONE' });
    expect(await takeEvent('user', id, 5)).toBeUndefined(); // ningún aviso nuevo
  });

  it('un mensaje repetido de un import que ya falló no lo toca ni vuelve a avisar', async () => {
    const id = await givenImport('esto no es un csv de productos\n');
    await processImport(id);
    expect(await takeEvent('team', id)).toMatchObject({
      'detail-type': 'ImportFailed',
    });
    await takeEvent('user', id);

    await processImport(id);

    expect(await getImport(id)).toMatchObject({ status: 'FAILED' });
    expect(await takeEvent('team', id, 5)).toBeUndefined();
  });

  it('lanza error si el import no existe, y no crea un registro fantasma', async () => {
    const id = newImportId();

    await expect(processImport(id)).rejects.toThrow();

    expect(await getImport(id)).toBeUndefined();
  });

  it('si falla a mitad (falta el archivo), lanza error y el import queda en PROCESSING', async () => {
    const id = await givenImportRecord();

    await expect(processImport(id)).rejects.toThrow();

    expect(await getImport(id)).toMatchObject({ status: 'PROCESSING' });
  });
});

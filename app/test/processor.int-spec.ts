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
  uniqueSku,
} from './helpers';

describe('processImport (contra LocalStack)', () => {
  afterAll(cleanup);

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
  });

  it('marca el import como FAILED, sin lanzar error, si el archivo no es un CSV de productos', async () => {
    const id = await givenImport('esto no es un csv de productos\n');

    await processImport(id);

    expect(await getImport(id)).toMatchObject({
      status: 'FAILED',
      error: expect.stringMatching(/sku,nombre,precio/) as string,
    });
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

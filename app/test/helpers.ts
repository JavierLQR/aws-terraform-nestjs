// Utilidades para los tests de integración (los que hablan con LocalStack).
import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';

import { BUCKET, IMPORTS_TABLE, PRODUCTS_TABLE, db, s3 } from '../src/aws';

const createdImports: string[] = [];
const createdSkus: string[] = [];

/** Anota un import para borrarlo al final: archivo, reporte y registro. */
export function trackImport(id: string): void {
  createdImports.push(id);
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
  ]);
}

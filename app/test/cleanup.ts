import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { DeleteCommand } from '@aws-sdk/lib-dynamodb';

import { BUCKET, IMPORTS_TABLE, PRODUCTS_TABLE, db, s3 } from '../src/aws';

/** Borra de LocalStack lo que dejó un test, para no ensuciar tu entorno local. */
export async function removeImport(id: string): Promise<void> {
  await Promise.all([
    s3.send(
      new DeleteObjectCommand({ Bucket: BUCKET, Key: `uploads/${id}.csv` }),
    ),
    s3.send(
      new DeleteObjectCommand({ Bucket: BUCKET, Key: `reports/${id}.json` }),
    ),
    db.send(new DeleteCommand({ TableName: IMPORTS_TABLE, Key: { id } })),
  ]);
}

export async function removeProduct(sku: string): Promise<void> {
  await db.send(new DeleteCommand({ TableName: PRODUCTS_TABLE, Key: { sku } }));
}

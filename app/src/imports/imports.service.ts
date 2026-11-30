import { randomUUID } from 'node:crypto';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { Injectable, NotFoundException } from '@nestjs/common';

import { BUCKET, IMPORTS_TABLE, QUEUE_URL, db, s3, sqs } from '../aws';

@Injectable()
export class ImportsService {
  async create(csv: string) {
    const id = randomUUID();

    // 1. El archivo tal cual, a S3
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: `uploads/${id}.csv`,
        Body: csv,
      }),
    );

    // 2. El registro del import, a DynamoDB
    await db.send(
      new PutCommand({
        TableName: IMPORTS_TABLE,
        Item: { id, status: 'PENDING', createdAt: new Date().toISOString() },
      }),
    );

    // 3. El aviso para el worker, a SQS
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: QUEUE_URL,
        MessageBody: JSON.stringify({ importId: id }),
      }),
    );

    return { id, status: 'PENDING' };
  }

  async get(id: string) {
    const { Item } = await db.send(
      new GetCommand({ TableName: IMPORTS_TABLE, Key: { id } }),
    );
    if (!Item) throw new NotFoundException(`No existe el import ${id}`);
    return Item;
  }
}

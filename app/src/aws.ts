import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { S3Client } from '@aws-sdk/client-s3';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

// En local AWS_ENDPOINT_URL apunta a LocalStack; en AWS real no se define.
const config = { endpoint: process.env.AWS_ENDPOINT_URL };

// forcePathStyle: LocalStack en localhost necesita la URL como host/bucket/archivo.
export const s3 = new S3Client({ ...config, forcePathStyle: true });
// Para firmar las subidas directas: la dirección de S3 que ve quien sube. En LocalStack es la de
// tu máquina (desde la Lambda se ve otra); en AWS real no se define y vale la de siempre.
export const uploadsS3 = new S3Client({
  ...config,
  ...(process.env.UPLOADS_ENDPOINT && {
    endpoint: process.env.UPLOADS_ENDPOINT,
  }),
  forcePathStyle: true,
});
export const db = DynamoDBDocumentClient.from(new DynamoDBClient(config));
export const sqs = new SQSClient(config);
export const events = new EventBridgeClient(config);
export const ssm = new SSMClient(config);

// Mejor fallar al arrancar con un mensaje claro que en la primera petición con uno raro.
export const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Falta la variable de entorno ${name}`);
  return value;
};

export const BUCKET = required('BUCKET');
export const QUEUE_URL = required('QUEUE_URL');
export const IMPORTS_TABLE = required('IMPORTS_TABLE');
export const PRODUCTS_TABLE = required('PRODUCTS_TABLE');
export const EVENT_BUS = required('EVENT_BUS');
export const IDEMPOTENCY_TABLE = required('IDEMPOTENCY_TABLE');
// Intentos de un mensaje antes de ir a la DLQ: el maxReceiveCount de la cola.
export const MAX_RECEIVE_COUNT = Number(required('MAX_RECEIVE_COUNT'));

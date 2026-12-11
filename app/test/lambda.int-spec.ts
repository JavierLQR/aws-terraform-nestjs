// Tests de integración: necesitan LocalStack arriba y "terraform apply" hecho.
// Llaman a las funciones de Lambda directamente, pasándoles el mismo evento que les daría AWS.
import type {
  APIGatewayProxyEvent,
  Context,
  SQSEvent,
  SQSRecord,
} from 'aws-lambda';

import { api, worker } from '../src/lambda';
import {
  cleanup,
  getImport,
  givenImport,
  givenApiClient,
  givenImportRecord,
  newImportId,
  takeEvent,
  uniqueSku,
} from './helpers';

/** Un mensaje de SQS tal como lo entrega AWS a una Lambda, en su intento número `attempt`. */
function sqsRecord(messageId: string, body: string, attempt = 1): SQSRecord {
  return {
    messageId,
    receiptHandle: `handle-${messageId}`,
    body,
    attributes: {
      ApproximateReceiveCount: String(attempt),
      SentTimestamp: '1700000000000',
      SenderId: '000000000000',
      ApproximateFirstReceiveTimestamp: '1700000000001',
    },
    messageAttributes: {},
    md5OfBody: 'd41d8cd98f00b204e9800998ecf8427e',
    eventSource: 'aws:sqs',
    eventSourceARN: 'arn:aws:sqs:us-east-1:000000000000:imports',
    awsRegion: 'us-east-1',
  };
}

const sqsEvent = (...records: SQSRecord[]): SQSEvent => ({ Records: records });

/** Una petición HTTP tal como la entrega API Gateway (REST, integración proxy) a una Lambda. */
function apiGatewayEvent(
  method: string,
  path: string,
  headers: Record<string, string> = {},
): APIGatewayProxyEvent {
  return {
    resource: '/{proxy+}',
    path,
    httpMethod: method,
    headers: { Host: 'localhost', Accept: '*/*', ...headers },
    multiValueHeaders: {
      Host: ['localhost'],
      Accept: ['*/*'],
      ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]])),
    },
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    pathParameters: { proxy: path.slice(1) },
    stageVariables: null,
    body: null,
    isBase64Encoded: false,
    requestContext: {
      accountId: '000000000000',
      apiId: 'abc123',
      authorizer: null,
      protocol: 'HTTP/1.1',
      httpMethod: method,
      path: `/dev${path}`,
      stage: 'dev',
      requestId: 'test-request',
      requestTimeEpoch: 1700000000000,
      resourceId: 'res123',
      resourcePath: '/{proxy+}',
      identity: {
        accessKey: null,
        accountId: null,
        apiKey: null,
        apiKeyId: null,
        caller: null,
        clientCert: null,
        cognitoAuthenticationProvider: null,
        cognitoAuthenticationType: null,
        cognitoIdentityId: null,
        cognitoIdentityPoolId: null,
        principalOrgId: null,
        sourceIp: '127.0.0.1',
        user: null,
        userAgent: 'jest',
        userArn: null,
      },
    },
  };
}

/** El segundo argumento que AWS pasa a toda Lambda. */
const lambdaContext: Context = {
  callbackWaitsForEmptyEventLoop: false,
  functionName: 'imports-api',
  functionVersion: '$LATEST',
  invokedFunctionArn:
    'arn:aws:lambda:us-east-1:000000000000:function:imports-api',
  memoryLimitInMB: '512',
  awsRequestId: 'test-request',
  logGroupName: '/aws/lambda/imports-api',
  logStreamName: 'test',
  getRemainingTimeInMillis: () => 30000,
  done: () => undefined,
  fail: () => undefined,
  succeed: () => undefined,
};

describe('lambda api (contra LocalStack)', () => {
  afterAll(cleanup);

  it('atiende una petición de API Gateway con la app Nest y devuelve el import', async () => {
    const id = await givenImportRecord();
    const key = await givenApiClient();

    const response = await api(
      apiGatewayEvent('GET', `/imports/${id}`, { 'x-api-key': key }),
      lambdaContext,
    );

    expect(response.statusCode).toBe(200);
    // El import es del cliente tests, el mismo de la clave: por eso lo ve.
    expect(JSON.parse(response.body)).toEqual({
      id,
      status: 'PROCESSING',
      clientId: 'tests',
    });
  });
});

describe('lambda worker (contra LocalStack)', () => {
  // El worker escribe cada fallo en el log; aquí se silencia para no ensuciar la salida.
  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await cleanup();
  });

  it('procesa el import del mensaje y no reporta ningún fallo', async () => {
    const id = await givenImport(
      `sku,nombre,precio\n${uniqueSku()},Teclado,10\n`,
    );

    const result = await worker(
      sqsEvent(sqsRecord('msg-1', JSON.stringify({ importId: id }))),
    );

    expect(result).toEqual({ batchItemFailures: [] });
    expect(await getImport(id)).toMatchObject({ status: 'DONE', imported: 1 });
  });

  it('si un mensaje del lote falla, reporta solo ese y sigue con los demás', async () => {
    const good = await givenImport(
      `sku,nombre,precio\n${uniqueSku()},Mouse,5\n`,
    );

    const result = await worker(
      sqsEvent(
        sqsRecord('msg-malo', JSON.stringify({ importId: newImportId() })),
        sqsRecord('msg-bueno', JSON.stringify({ importId: good })),
      ),
    );

    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: 'msg-malo' }],
    });
    expect(await getImport(good)).toMatchObject({ status: 'DONE' });
  });

  it('en un intento que no es el último, solo reporta el fallo: el import sigue en PROCESSING', async () => {
    const id = await givenImportRecord(); // sin archivo en S3: el procesado falla

    const result = await worker(
      sqsEvent(sqsRecord('msg-1', JSON.stringify({ importId: id }), 1)),
    );

    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: 'msg-1' }],
    });
    expect(await getImport(id)).toMatchObject({ status: 'PROCESSING' });
  });

  it('en el último intento da el import por perdido: lo marca FAILED y avisa al equipo', async () => {
    const id = await givenImportRecord();

    const result = await worker(
      sqsEvent(sqsRecord('msg-3', JSON.stringify({ importId: id }), 3)),
    );

    // El mensaje sigue fallando, así que SQS lo manda a la DLQ para poder revisarlo.
    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: 'msg-3' }],
    });
    expect(await getImport(id)).toMatchObject({
      status: 'FAILED',
      error: expect.stringMatching(/3 intentos/) as string,
    });
    expect(await takeEvent('team', id)).toMatchObject({
      'detail-type': 'ImportFailed',
      detail: {
        importId: id,
        reason: expect.stringMatching(/3 intentos/) as string,
      },
    });
  });

  it('reporta como fallido un mensaje cuyo cuerpo no es JSON, en vez de romperse', async () => {
    const result = await worker(
      sqsEvent(sqsRecord('msg-roto', 'esto no es json')),
    );

    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: 'msg-roto' }],
    });
  });
});

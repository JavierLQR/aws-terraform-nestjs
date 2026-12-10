import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SQSRecord } from 'aws-lambda';

// El mensajero habla con AWS: SSM para los secretos y SQS para retrasar el reintento. Aquí se
// sustituyen por dobles; el POST sí es real, contra un servidor HTTP local.
jest.mock('../aws', () => ({
  required: (name: string) => {
    const value = process.env[name];
    if (!value) throw new Error(`Falta la variable de entorno ${name}`);
    return value;
  },
  ssm: {
    send: jest.fn().mockResolvedValue({
      Parameter: { Value: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw' },
    }),
  },
  sqs: { send: jest.fn().mockResolvedValue({}) },
}));

import { webhookSender } from './sender';

/** Un aviso tal como lo entrega la cola, en su primer intento. */
const message = {
  messageId: 'm1',
  receiptHandle: 'r1',
  body: JSON.stringify({
    id: 'evento-1',
    'detail-type': 'ImportCompleted',
    detail: { importId: 'abc' },
  }),
  attributes: { ApproximateReceiveCount: '1' },
} as unknown as SQSRecord;

describe('mensajero', () => {
  let server: Server;
  let base: string;

  // "/movido" redirige con un 302 a "/nuevo", que responde 200 (como una URL que cambió).
  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/movido') {
        response.writeHead(302, { location: '/nuevo' }).end();
      } else {
        response.writeHead(200).end();
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.WEBHOOK_SECRETS_PARAMETER = '/webhook/signing-secrets';
    process.env.WEBHOOKS_QUEUE_URL = 'http://cola-de-webhooks';
    process.env.WEBHOOK_RETRY_BASE_SECONDS = '1';
    process.env.WEBHOOK_MAX_ATTEMPTS = '4';
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it('un 200 del cliente cuenta como entregado', async () => {
    process.env.WEBHOOK_URL = `${base}/nuevo`;

    const result = await webhookSender({ Records: [message] });

    expect(result.batchItemFailures).toEqual([]);
  });

  it('una redirección (3xx) no cuenta como entregado: el aviso se reintenta', async () => {
    process.env.WEBHOOK_URL = `${base}/movido`;

    const result = await webhookSender({ Records: [message] });

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'm1' }]);
  });
});

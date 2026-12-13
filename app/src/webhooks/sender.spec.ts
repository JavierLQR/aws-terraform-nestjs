import { type IncomingHttpHeaders, type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SQSRecord } from 'aws-lambda';

import { isValidSignature } from './signature';
import type { Subscription } from './subscriptions';

// El mensajero habla con AWS: SSM para la suscripción de cada empresa y SQS para retrasar el
// reintento. Aquí se sustituyen por dobles; el POST sí es real, contra un servidor HTTP local.
jest.mock('../aws', () => ({
  required: (name: string) => {
    const value = process.env[name];
    if (!value) throw new Error(`Falta la variable de entorno ${name}`);
    return value;
  },
  sqs: { send: jest.fn().mockResolvedValue({}) },
}));
const mockGetSubscription = jest.fn<
  Promise<Subscription | undefined>,
  [string]
>();
jest.mock('./subscriptions', () => ({
  ...jest.requireActual<typeof import('./subscriptions')>('./subscriptions'),
  getSubscription: (clientId: string) => mockGetSubscription(clientId),
}));
jest.mock('../log', () => ({
  log: () => undefined,
  logError: () => undefined,
}));

import { webhookSender } from './sender';

const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const OLD_SECRET = 'whsec_dGVzdC1zZWNyZXQtdmllam8tMTIzNDU2Nzg5MA==';

/** Un aviso tal como lo entrega la cola, en su primer intento. */
const message = (detail: Record<string, unknown>) =>
  ({
    messageId: 'm1',
    receiptHandle: 'r1',
    body: JSON.stringify({
      id: 'evento-1',
      'detail-type': 'ImportCompleted',
      detail,
    }),
    attributes: { ApproximateReceiveCount: '1' },
  }) as unknown as SQSRecord;

describe('mensajero', () => {
  let server: Server;
  let base: string;
  const received: {
    url?: string;
    headers: IncomingHttpHeaders;
    body: string;
  }[] = [];

  // "/movido" redirige con un 302 a "/nuevo", que responde 200 (como una URL que cambió).
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString()));
      request.on('end', () => {
        received.push({ url: request.url, headers: request.headers, body });
        if (request.url === '/movido') {
          response.writeHead(302, { location: '/nuevo' }).end();
        } else {
          response.writeHead(200).end();
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.WEBHOOKS_QUEUE_URL = 'http://cola-de-webhooks';
    process.env.WEBHOOK_RETRY_BASE_SECONDS = '1';
    process.env.WEBHOOK_MAX_ATTEMPTS = '4';
  });

  afterEach(() => {
    received.length = 0;
    mockGetSubscription.mockReset();
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it('envía el aviso a la URL de la empresa dueña del import, y un 200 cuenta como entregado', async () => {
    mockGetSubscription.mockResolvedValue({
      url: `${base}/nuevo`,
      secrets: [{ value: SECRET }],
    });

    const result = await webhookSender({
      Records: [message({ importId: 'abc', clientId: 'acme' })],
    });

    expect(result.batchItemFailures).toEqual([]);
    expect(mockGetSubscription).toHaveBeenCalledWith('acme');
    expect(received.map((r) => r.url)).toEqual(['/nuevo']);
  });

  it('firma con cada secreto vigente de la empresa: dos mientras rota, el caducado no', async () => {
    const future = new Date(Date.now() + 3600 * 1000).toISOString();
    const past = new Date(Date.now() - 3600 * 1000).toISOString();
    for (const expiresAt of [future, past]) {
      mockGetSubscription.mockResolvedValue({
        url: `${base}/nuevo`,
        secrets: [{ value: SECRET }, { value: OLD_SECRET, expiresAt }],
      });
      await webhookSender({
        Records: [message({ importId: 'abc', clientId: 'acme' })],
      });
    }

    const [rotating, rotated] = received;
    const valid = (r: (typeof received)[number], secret: string) =>
      isValidSignature(
        String(r.headers['webhook-signature']),
        secret,
        String(r.headers['webhook-id']),
        Number(r.headers['webhook-timestamp']),
        r.body,
        Math.floor(Date.now() / 1000),
      );
    expect(
      String(rotating.headers['webhook-signature']).split(' '),
    ).toHaveLength(2);
    expect(valid(rotating, OLD_SECRET)).toBe(true);
    expect(
      String(rotated.headers['webhook-signature']).split(' '),
    ).toHaveLength(1);
    expect(valid(rotated, OLD_SECRET)).toBe(false);
    expect(valid(rotated, SECRET)).toBe(true);
  });

  it('una redirección (3xx) no cuenta como entregado: el aviso se reintenta', async () => {
    mockGetSubscription.mockResolvedValue({
      url: `${base}/movido`,
      secrets: [{ value: SECRET }],
    });

    const result = await webhookSender({
      Records: [message({ importId: 'abc', clientId: 'acme' })],
    });

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'm1' }]);
  });

  it('si la empresa no tiene webhook, no envía nada y da el aviso por atendido', async () => {
    mockGetSubscription.mockResolvedValue(undefined);

    const result = await webhookSender({
      Records: [message({ importId: 'abc', clientId: 'sin-webhook' })],
    });

    expect(result.batchItemFailures).toEqual([]);
    expect(received).toEqual([]);
  });

  it('un import sin dueño (de antes del paso 13) no se envía a nadie', async () => {
    const result = await webhookSender({
      Records: [message({ importId: 'abc' })],
    });

    expect(result.batchItemFailures).toEqual([]);
    expect(mockGetSubscription).not.toHaveBeenCalled();
    expect(received).toEqual([]);
  });
});

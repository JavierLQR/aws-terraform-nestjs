// La gestión del webhook de cada empresa (PUT, GET y DELETE /webhook, y POST /webhook/secret)
// contra LocalStack: la app Nest en local y la suscripción en SSM.
import type { INestApplication } from '@nestjs/common';

import { createApp } from '../src/app';
import {
  deleteSubscription,
  getSubscription,
} from '../src/webhooks/subscriptions';
import { cleanup, givenApiClient, newClientId } from './helpers';

const clients: string[] = [];

/** Un cliente nuevo con su clave. Su suscripción, si la crea, se borra al final. */
async function givenClient() {
  const clientId = newClientId();
  clients.push(clientId);
  return { clientId, key: await givenApiClient(clientId) };
}

describe('el webhook de cada empresa (contra LocalStack)', () => {
  let app: INestApplication;
  let url: string;

  beforeAll(async () => {
    app = await createApp();
    await app.listen(0);
    url = await app.getUrl();
  });

  afterAll(async () => {
    try {
      await app.close();
    } finally {
      await Promise.all(
        clients.map((clientId) => deleteSubscription(clientId)),
      );
      await cleanup();
    }
  });

  /** Una llamada como la empresa de esa clave, con el cuerpo en JSON si lo hay. */
  const call = (
    key: string,
    method: string,
    path = '/webhook',
    body?: unknown,
  ) =>
    fetch(`${url}${path}`, {
      method,
      headers: {
        'x-api-key': key,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it('PUT /webhook la primera vez crea la suscripción y da el secreto una sola vez', async () => {
    const { key } = await givenClient();

    const created = await call(key, 'PUT', '/webhook', {
      url: 'https://acme.example/hooks',
    });

    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({
      url: 'https://acme.example/hooks',
      secret: expect.stringMatching(/^whsec_/) as string,
    });
    const read = await call(key, 'GET');
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ url: 'https://acme.example/hooks' });
  });

  it('PUT /webhook otra vez cambia la URL y conserva el secreto', async () => {
    const { clientId, key } = await givenClient();
    const { secret } = (await (
      await call(key, 'PUT', '/webhook', { url: 'https://a.example/1' })
    ).json()) as { secret: string };

    const again = await call(key, 'PUT', '/webhook', {
      url: 'https://a.example/2',
    });

    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ url: 'https://a.example/2' });
    expect(await getSubscription(clientId)).toEqual({
      url: 'https://a.example/2',
      secrets: [{ value: secret }],
    });
  });

  it('POST /webhook/secret rota: el nuevo primero y el anterior caduca en 24 horas', async () => {
    const { clientId, key } = await givenClient();
    const { secret: old } = (await (
      await call(key, 'PUT', '/webhook', { url: 'https://a.example/h' })
    ).json()) as { secret: string };
    const before = Date.now();

    const rotated = await call(key, 'POST', '/webhook/secret');

    expect(rotated.status).toBe(201);
    const { secret } = (await rotated.json()) as { secret: string };
    const { secrets } = (await getSubscription(clientId)) ?? { secrets: [] };
    expect(secrets.map((s) => s.value)).toEqual([secret, old]);
    const lifetime = Date.parse(secrets[1].expiresAt ?? '') - before;
    expect(lifetime).toBeGreaterThan(24 * 3600 * 1000 - 60_000);
    expect(lifetime).toBeLessThan(24 * 3600 * 1000 + 60_000);
  });

  it('DELETE /webhook la borra, y repetirlo no falla', async () => {
    const { key } = await givenClient();
    await call(key, 'PUT', '/webhook', { url: 'https://a.example/h' });

    expect((await call(key, 'DELETE')).status).toBe(204);
    expect((await call(key, 'DELETE')).status).toBe(204);
    expect((await call(key, 'GET')).status).toBe(404);
    expect((await call(key, 'POST', '/webhook/secret')).status).toBe(404);
  });

  it('cada empresa ve solo su webhook', async () => {
    const a = await givenClient();
    const b = await givenClient();
    await call(a.key, 'PUT', '/webhook', { url: 'https://a.example/h' });
    await call(b.key, 'PUT', '/webhook', { url: 'https://b.example/h' });

    expect(await (await call(a.key, 'GET')).json()).toEqual({
      url: 'https://a.example/h',
    });
    expect(await (await call(b.key, 'GET')).json()).toEqual({
      url: 'https://b.example/h',
    });
  });

  it.each([
    ['ftp', 'ftp://x.example/h'],
    ['javascript', 'javascript:alert(1)'],
    ['de texto suelto', 'no-es-url'],
    ['de más de 2048 caracteres', `https://a.example/${'x'.repeat(2049)}`],
  ])('PUT /webhook responde 400 con una URL %s', async (_caso, bad) => {
    const { key } = await givenClient();

    expect((await call(key, 'PUT', '/webhook', { url: bad })).status).toBe(400);
  });
});

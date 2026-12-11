import { activeSecrets, newWebhookSecret, rotate } from './subscriptions';

jest.mock('../aws', () => ({}));

const now = new Date('2026-12-10T12:00:00.000Z');
const inHours = (hours: number) =>
  new Date(now.getTime() + hours * 3600 * 1000).toISOString();

describe('suscripciones de webhook', () => {
  it('un secreto nuevo tiene la forma de Standard Webhooks: whsec_ y 32 bytes en base64', () => {
    expect(newWebhookSecret()).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(newWebhookSecret()).not.toBe(newWebhookSecret());
  });

  it('rotar pone el nuevo primero y deja el anterior firmando 24 horas', () => {
    const { subscription, secret } = rotate(
      { url: 'https://a.example', secrets: [{ value: 'viejo' }] },
      now,
    );

    expect(subscription).toEqual({
      url: 'https://a.example',
      secrets: [{ value: secret }, { value: 'viejo', expiresAt: inHours(24) }],
    });
  });

  it('rotar guarda como mucho dos: el que ya estaba de salida se va', () => {
    const { subscription, secret } = rotate(
      {
        url: 'https://a.example',
        secrets: [
          { value: 'actual' },
          { value: 'saliente', expiresAt: inHours(10) },
        ],
      },
      now,
    );

    expect(subscription.secrets).toEqual([
      { value: secret },
      { value: 'actual', expiresAt: inHours(24) },
    ]);
  });

  it('un secreto caducado deja de firmar', () => {
    const secrets = (expiresAt: string) => ({
      url: 'https://a.example',
      secrets: [{ value: 'nuevo' }, { value: 'viejo', expiresAt }],
    });

    expect(activeSecrets(secrets(inHours(-1)), now)).toEqual(['nuevo']);
    expect(activeSecrets(secrets(inHours(1)), now)).toEqual(['nuevo', 'viejo']);
  });
});

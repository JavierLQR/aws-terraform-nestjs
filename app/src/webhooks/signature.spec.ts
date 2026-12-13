import type { EventBridgeEvent } from 'aws-lambda';

import {
  isValidSignature,
  retryDelaySeconds,
  signatureHeader,
  webhookFor,
} from './signature';

// El vector de prueba oficial de Standard Webhooks: si firmamos igual, cualquier librería del
// estándar puede verificar nuestros avisos.
const OFFICIAL = {
  secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
  id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
  timestamp: 1614265330,
  body: '{"test": 2432232314}',
  signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
};

const OLD_SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const NEW_SECRET = 'whsec_bmV1ZXZvLXNlY3JldG8tcGFyYS1sYS1yb3RhY2lvbg==';
const OTHER_SECRET = 'whsec_b3Ryby1zZWNyZXRvLXF1ZS1uYWRpZS1jb25vY2U=';

describe('firma de los webhooks', () => {
  it('firma igual que el vector oficial de Standard Webhooks', () => {
    expect(
      signatureHeader(
        [OFFICIAL.secret],
        OFFICIAL.id,
        OFFICIAL.timestamp,
        OFFICIAL.body,
      ),
    ).toBe(OFFICIAL.signature);
  });

  it('con dos secretos manda dos firmas, y vale cualquiera de los dos', () => {
    const { id, timestamp, body } = OFFICIAL;
    const header = signatureHeader(
      [NEW_SECRET, OLD_SECRET],
      id,
      timestamp,
      body,
    );

    expect(header.split(' ')).toHaveLength(2);
    expect(header.split(' ').every((part) => part.startsWith('v1,'))).toBe(
      true,
    );
    for (const secret of [NEW_SECRET, OLD_SECRET]) {
      expect(
        isValidSignature(header, secret, id, timestamp, body, timestamp),
      ).toBe(true);
    }
    expect(
      isValidSignature(header, OTHER_SECRET, id, timestamp, body, timestamp),
    ).toBe(false);
  });

  it('rechaza una hora de hace más de 5 minutos', () => {
    const { secret, id, timestamp, body, signature } = OFFICIAL;

    expect(
      isValidSignature(signature, secret, id, timestamp, body, timestamp + 301),
    ).toBe(false);
    expect(
      isValidSignature(signature, secret, id, timestamp, body, timestamp + 300),
    ).toBe(true);
  });

  it('rechaza un cuerpo cambiado y un header sin firmas v1', () => {
    const { secret, id, timestamp, body, signature } = OFFICIAL;

    expect(
      isValidSignature(
        signature,
        secret,
        id,
        timestamp,
        '{"test": 1}',
        timestamp,
      ),
    ).toBe(false);
    expect(
      isValidSignature(
        signature.replace('v1,', 'v2,'),
        secret,
        id,
        timestamp,
        body,
        timestamp,
      ),
    ).toBe(false);
    expect(isValidSignature('', secret, id, timestamp, body, timestamp)).toBe(
      false,
    );
  });

  it('la espera se dobla en cada intento, sin pasar de 12 horas', () => {
    expect(retryDelaySeconds(1, 30)).toBe(30);
    expect(retryDelaySeconds(2, 30)).toBe(60);
    expect(retryDelaySeconds(5, 30)).toBe(480);
    expect(retryDelaySeconds(40, 30)).toBe(43200);
  });

  it('el aviso lleva el id del evento, y su cuerpo el tipo con los datos', () => {
    const detail = { importId: 'abc', total: 3, imported: 2, rejected: 1 };
    const event = {
      id: 'evento-1',
      'detail-type': 'ImportCompleted',
      detail,
    } as EventBridgeEvent<string, object>;

    const webhook = webhookFor(event);

    expect(webhook.id).toBe('evento-1');
    expect(webhook.type).toBe('ImportCompleted');
    expect(JSON.parse(webhook.body)).toEqual({
      type: 'ImportCompleted',
      ...detail,
    });
  });
});

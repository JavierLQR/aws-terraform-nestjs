// El webhook de salida, de punta a punta contra lo desplegado en LocalStack: un import que
// termina → cartero → EventBridge → cola webhooks → mensajero → POST al cliente de prueba,
// que comprueba la firma y anota cada intento en su buzón.
import { randomUUID } from 'node:crypto';

import { importsStore } from '../src/imports/imports.store';
import {
  getSubscription,
  rotate,
  saveSubscription,
} from '../src/webhooks/subscriptions';
import {
  cleanup,
  givenImportRecord,
  givenWebhook,
  newClientId,
  newImportId,
  takeEvent,
  takeWebhookAttempts,
  trackImport,
} from './helpers';

afterAll(cleanup);

describe('webhook de salida (contra LocalStack)', () => {
  // Los imports de prueba son del cliente "tests": su webhook es el cliente de prueba.
  beforeAll(() => givenWebhook('tests'));

  it('un import que pasa a DONE le llega al cliente firmado, con el id del evento y sus datos', async () => {
    const id = await givenImportRecord('PROCESSING');

    await importsStore.update(id, {
      status: 'DONE',
      total: 3,
      imported: 2,
      rejected: 1,
    });

    const [attempt] = await takeWebhookAttempts(id, 1);
    expect(attempt).toMatchObject({
      status: 200,
      signatureValid: true,
      attempt: 1,
      event: 'ImportCompleted',
    });
    expect(attempt.body).toEqual({
      type: 'ImportCompleted',
      importId: id,
      clientId: 'tests',
      total: 3,
      imported: 2,
      rejected: 1,
    });
    expect(attempt.webhookId).toEqual(expect.any(String));
  });

  it('un import que pasa a FAILED también avisa, con el motivo', async () => {
    const id = await givenImportRecord('PROCESSING');

    await importsStore.update(id, {
      status: 'FAILED',
      error: 'el archivo no es un CSV',
    });

    const [attempt] = await takeWebhookAttempts(id, 1);
    expect(attempt).toMatchObject({
      status: 200,
      signatureValid: true,
      event: 'ImportFailed',
    });
    expect(attempt.body).toEqual({
      type: 'ImportFailed',
      importId: id,
      clientId: 'tests',
      reason: 'el archivo no es un CSV',
    });
  });

  it('si el cliente falla, se reintenta con el mismo webhook-id y esperas que crecen, hasta que lo acepta', async () => {
    // El cliente de prueba falla los dos primeros intentos de los ids "flaky-…".
    const id = `flaky-${randomUUID()}`;
    trackImport(id);
    await givenImportRecord('PROCESSING', id);

    await importsStore.update(id, {
      status: 'DONE',
      total: 1,
      imported: 1,
      rejected: 0,
    });

    const attempts = await takeWebhookAttempts(id, 3, 60);
    expect(attempts.map((a) => a.status)).toEqual([500, 500, 200]);
    expect(attempts.map((a) => a.attempt)).toEqual([1, 2, 3]);
    expect(new Set(attempts.map((a) => a.webhookId)).size).toBe(1);
    // En dev la espera es de 1 s y luego de 2 s: cada reintento llega más tarde.
    const [first, second, third] = attempts.map((a) => a.timestamp);
    expect(second - first).toBeGreaterThanOrEqual(1);
    expect(third - second).toBeGreaterThanOrEqual(2);
  }, 120_000); // varios intentos con espera: más que el límite normal de una prueba

  it('si el cliente nunca acepta, tras el último intento el aviso acaba en la DLQ', async () => {
    // El cliente de prueba falla siempre con los ids "down-…".
    const id = `down-${randomUUID()}`;
    trackImport(id);
    await givenImportRecord('PROCESSING', id);

    await importsStore.update(id, {
      status: 'DONE',
      total: 1,
      imported: 1,
      rejected: 0,
    });

    // En dev son 4 intentos.
    const attempts = await takeWebhookAttempts(id, 4, 60);
    expect(attempts.map((a) => a.status)).toEqual([500, 500, 500, 500]);
    const parked = await takeEvent('webhooks-dlq', id);
    expect(parked?.['detail-type']).toBe('ImportCompleted');
  }, 120_000);

  it('el aviso de una empresa sin webhook no se envía ni acaba en la DLQ', async () => {
    const id = await givenImportRecord(
      'PROCESSING',
      newImportId(),
      newClientId(),
    );

    await importsStore.update(id, {
      status: 'DONE',
      total: 0,
      imported: 0,
      rejected: 0,
    });

    // El evento sale (lo recibe el buzón del usuario)...
    expect(await takeEvent('user', id)).toMatchObject({
      'detail-type': 'ImportCompleted',
    });
    // ...pero no hay a quién mandar el webhook: ni intentos, ni reintentos hasta la DLQ (en dev,
    // los 4 intentos la alcanzarían en unos 10 s).
    const [attempts, parked] = await Promise.all([
      takeWebhookAttempts(id, 1, 20),
      takeEvent('webhooks-dlq', id, 20),
    ]);
    expect(attempts).toEqual([]);
    expect(parked).toBeUndefined();
  });

  it('tras rotar, el aviso lleva dos firmas y el cliente lo acepta', async () => {
    const subscription = await getSubscription('tests');
    if (!subscription) throw new Error('falta el webhook de tests');
    await saveSubscription(
      'tests',
      rotate(subscription, new Date()).subscription,
    );
    const id = await givenImportRecord('PROCESSING');

    await importsStore.update(id, {
      status: 'DONE',
      total: 0,
      imported: 0,
      rejected: 0,
    });

    const [attempt] = await takeWebhookAttempts(id, 1);
    expect(attempt).toMatchObject({
      status: 200,
      signatureValid: true,
      signatures: 2,
    });
  });
});

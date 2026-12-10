// El webhook de salida, de punta a punta contra lo desplegado en LocalStack: un import que
// termina → cartero → EventBridge → cola webhooks → mensajero → POST al cliente de prueba,
// que comprueba la firma y anota cada intento en su buzón.
import { randomUUID } from 'node:crypto';

import { importsStore } from '../src/imports/imports.store';
import {
  cleanup,
  givenImportRecord,
  takeEvent,
  takeWebhookAttempts,
  trackImport,
} from './helpers';

afterAll(cleanup);

describe('webhook de salida (contra LocalStack)', () => {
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
});

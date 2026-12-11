// El mensajero: lee los avisos de la cola webhooks (la regla import-finished deja ahí cada
// import que termina), los firma y se los entrega con un POST a la empresa dueña del import,
// en la URL de su webhook y con sus secretos. Si el cliente no lo
// acepta, el aviso vuelve a la cola y se reintenta más tarde, cada vez esperando el doble;
// tras el último intento, SQS lo pasa a la DLQ.
import { ChangeMessageVisibilityCommand } from '@aws-sdk/client-sqs';
import type {
  EventBridgeEvent,
  SQSBatchResponse,
  SQSEvent,
  SQSRecord,
} from 'aws-lambda';

import { required, sqs } from '../aws';
import { log, logError } from '../log';
import { retryDelaySeconds, signatureHeader, webhookFor } from './signature';
import { activeSecrets, getSubscription } from './subscriptions';

/** Un cliente que no contesta en este tiempo cuenta como fallo. */
const TIMEOUT_MS = 5000;

/**
 * Entrega un aviso a la empresa dueña del import, firmado con sus secretos vigentes. true si lo
 * aceptó (respondió 2xx), o si no hay a quién mandarlo: sin dueño o sin webhook.
 */
async function deliver(record: SQSRecord): Promise<boolean> {
  const event = JSON.parse(record.body) as EventBridgeEvent<
    string,
    { clientId?: unknown }
  >;
  const { id, type, body } = webhookFor(event);
  const { clientId } = event.detail;
  // ponytail: la suscripción se lee en cada aviso, sin caché, así un cambio vale al instante.
  // Cachear unos segundos si el volumen crece: SSM limita las lecturas por segundo
  const subscription =
    typeof clientId === 'string' ? await getSubscription(clientId) : undefined;
  if (!subscription) {
    log('Sin webhook: aviso atendido sin enviar', {
      webhookId: id,
      type,
      clientId,
    });
    return true;
  }
  const attempt = Number(record.attributes.ApproximateReceiveCount);
  // La hora de ESTE intento: un reintento lleva hora y firma nuevas, pero el mismo id.
  const timestamp = Math.floor(Date.now() / 1000);

  const response = await fetch(subscription.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': signatureHeader(
        activeSecrets(subscription, new Date()),
        id,
        timestamp,
        body,
      ),
      'webhook-event': type,
      'webhook-attempt': String(attempt),
    },
    body, // el mismo texto que se firmó
    // Una redirección no es una entrega: si se siguiera, el POST se volvería un GET sin
    // cuerpo a otra URL, y un 200 de esa URL daría el aviso por entregado sin que llegara.
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  // Nunca se registran los secretos ni la firma: solo qué aviso, de quién, qué intento y qué
  // respondió.
  log('Webhook enviado', {
    webhookId: id,
    type,
    clientId,
    attempt,
    status: response.status,
  });
  return response.ok;
}

/**
 * Deja el aviso escondido en la cola el tiempo de espera que toca: así el siguiente intento
 * llega más tarde. En el último intento no espera: SQS lo pasa a la DLQ en cuanto vuelve.
 */
async function retryLater(record: SQSRecord): Promise<void> {
  const attempt = Number(record.attributes.ApproximateReceiveCount);
  const last = attempt >= Number(required('WEBHOOK_MAX_ATTEMPTS'));
  const delay = last
    ? 0
    : retryDelaySeconds(
        attempt,
        Number(required('WEBHOOK_RETRY_BASE_SECONDS')),
      );
  await sqs.send(
    new ChangeMessageVisibilityCommand({
      QueueUrl: required('WEBHOOKS_QUEUE_URL'),
      ReceiptHandle: record.receiptHandle,
      VisibilityTimeout: delay,
    }),
  );
  log(
    last ? 'Webhook agotó sus intentos: va a la DLQ' : 'Webhook se reintentará',
    {
      messageId: record.messageId,
      attempt,
      inSeconds: delay,
    },
  );
}

/** AWS entrega un lote de la cola; se devuelven los que el cliente no aceptó. */
export const webhookSender = async (
  event: SQSEvent,
): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];

  for (const record of event.Records) {
    // Cualquier fallo (el cliente, la red, SSM) deja el aviso en la cola: no se pierde.
    const delivered = await deliver(record).catch((error: unknown) => {
      logError('No se pudo entregar el webhook', {
        messageId: record.messageId,
        error: String(error),
      });
      return false;
    });
    if (delivered) continue;

    // Si no se pudo retrasar, se reintenta igual (con la espera normal de la cola): lo que
    // importa es devolverlo como fallido, para que no se pierda.
    await retryLater(record).catch((error: unknown) =>
      logError('No se pudo retrasar el reintento del webhook', {
        messageId: record.messageId,
        error: String(error),
      }),
    );
    batchItemFailures.push({ itemIdentifier: record.messageId });
  }

  return { batchItemFailures };
};

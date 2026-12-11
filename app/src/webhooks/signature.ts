// La firma de los webhooks, según el estándar Standard Webhooks (standardwebhooks.com).
// Es como el sello de una carta: el emisor y el cliente comparten un secreto, y con él se
// calcula una huella del mensaje. El cliente la recalcula: si coincide, el aviso es nuestro y
// nadie lo cambió por el camino. El secreto nunca viaja; solo la huella.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { EventBridgeEvent } from 'aws-lambda';

/** Cuánto puede tener de viejo un aviso: más, y podría ser uno reenviado por un tercero. */
const TOLERANCE_SECONDS = 5 * 60;

/** SQS no deja retrasar un mensaje más de 12 horas. */
const MAX_DELAY_SECONDS = 12 * 60 * 60;

/** Una firma: HMAC-SHA256 de "id.timestamp.cuerpo" con el secreto, en base64. */
function sign(secret: string, id: string, timestamp: number, body: string) {
  // El secreto es "whsec_" + base64: la clave son esos bytes.
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return createHmac('sha256', key)
    .update(`${id}.${timestamp}.${body}`)
    .digest('base64');
}

/**
 * El header webhook-signature: una firma "v1,<base64>" por cada secreto activo, separadas por
 * un espacio. Normalmente hay uno; mientras se rota el secreto, dos (el nuevo y el viejo).
 */
export function signatureHeader(
  secrets: readonly string[],
  id: string,
  timestamp: number,
  body: string,
): string {
  return secrets
    .map((secret) => `v1,${sign(secret, id, timestamp, body)}`)
    .join(' ');
}

/**
 * Lo que hace el cliente al recibir un aviso: recalcula la firma con su secreto y la busca en
 * el header. Compara en tiempo constante (para no dar pistas por lo que tarda) y rechaza los
 * avisos de hace más de 5 minutos.
 */
export function isValidSignature(
  header: string,
  secret: string,
  id: string,
  timestamp: number,
  body: string,
  now: number,
): boolean {
  if (Math.abs(now - timestamp) > TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(sign(secret, id, timestamp, body));
  return header
    .split(' ')
    .filter((part) => part.startsWith('v1,'))
    .map((part) => Buffer.from(part.slice('v1,'.length)))
    .some(
      (received) =>
        received.length === expected.length &&
        timingSafeEqual(received, expected),
    );
}

/** Cuánto esperar antes del siguiente intento: base, el doble, el doble... hasta 12 horas. */
export function retryDelaySeconds(
  attempt: number,
  baseSeconds: number,
): number {
  return Math.min(baseSeconds * 2 ** (attempt - 1), MAX_DELAY_SECONDS);
}

/**
 * El aviso que sale de un evento de EventBridge. El id es el del evento: el mismo en cada
 * reintento, así el cliente reconoce los repetidos. El cuerpo es el texto exacto que se firma
 * y se envía.
 */
export function webhookFor(event: EventBridgeEvent<string, object>) {
  const type = event['detail-type'];
  return {
    id: event.id,
    type,
    body: JSON.stringify({ type, ...event.detail }),
  };
}

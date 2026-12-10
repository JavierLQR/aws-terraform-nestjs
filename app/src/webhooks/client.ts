// El cliente de prueba: hace de "sistema del cliente" dentro de LocalStack, que no tiene a nadie
// fuera a quien avisar. Comprueba cada aviso como lo haría un cliente de verdad (la firma y la
// hora) y anota cada intento en su buzón, para que las pruebas vean qué llegó y cuándo.
// En la vida real este código lo escribe el cliente, en su sistema; y además ignoraría los
// avisos repetidos por su webhook-id.
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import type {
  LambdaFunctionURLEvent,
  LambdaFunctionURLResult,
} from 'aws-lambda';

import { required, sqs, ssm } from '../aws';
import { isValidSignature } from './signature';

/** La copia del secreto que tiene el cliente (se la dimos al configurar el webhook). */
async function clientSecret(): Promise<string> {
  const { Parameter } = await ssm.send(
    new GetParameterCommand({
      Name: required('WEBHOOK_CLIENT_SECRET_PARAMETER'),
      WithDecryption: true,
    }),
  );
  return Parameter?.Value ?? '';
}

/**
 * Para ver los reintentos en las pruebas, el cliente falla a propósito con algunos ids: los
 * "flaky-…" en los dos primeros intentos y los "down-…" siempre. Los imports reales tienen
 * UUIDs, así que nunca entran aquí.
 */
function simulatedFailure(importId: unknown, attempt: number): boolean {
  if (typeof importId !== 'string') return false;
  if (importId.startsWith('down-')) return true;
  return importId.startsWith('flaky-') && attempt <= 2;
}

/** El cuerpo del aviso como objeto, o null si no es JSON. */
function parseBody(text: string): Record<string, unknown> | null {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export const webhookClient = async (
  event: LambdaFunctionURLEvent,
): Promise<LambdaFunctionURLResult> => {
  // Las URLs de Lambda entregan los headers en minúsculas.
  const { headers } = event;
  const text = event.isBase64Encoded
    ? Buffer.from(event.body ?? '', 'base64').toString()
    : (event.body ?? '');
  const webhookId = headers['webhook-id'] ?? '';
  const timestamp = Number(headers['webhook-timestamp']);
  const attempt = Number(headers['webhook-attempt']);

  const signature = headers['webhook-signature'] ?? '';
  const signatureValid = isValidSignature(
    signature,
    await clientSecret(),
    webhookId,
    timestamp,
    text,
    Math.floor(Date.now() / 1000),
  );
  const body = parseBody(text);
  // 401 si la firma o la hora no valen; 500 si toca fallar a propósito; si no, 200.
  const status = !signatureValid
    ? 401
    : simulatedFailure(body?.importId, attempt)
      ? 500
      : 200;

  await sqs.send(
    new SendMessageCommand({
      QueueUrl: required('WEBHOOK_CLIENT_INBOX_URL'),
      MessageBody: JSON.stringify({
        webhookId,
        attempt,
        event: headers['webhook-event'],
        timestamp,
        signatureValid,
        // Cuántas firmas trajo: dos mientras se rota el secreto, una el resto del tiempo.
        signatures: signature.split(' ').filter(Boolean).length,
        status,
        body,
      }),
    }),
  );

  return { statusCode: status };
};

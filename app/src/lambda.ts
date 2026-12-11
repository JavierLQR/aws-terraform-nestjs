// Las entradas para AWS Lambda. Lambda no levanta un servidor: llama a una de estas funciones
// por cada petición (api), por cada lote de mensajes de la cola (worker), por cada lote de
// cambios de la tabla imports (relay), por cada aviso para el cliente (webhookSender, y
// webhookClient, el cliente de prueba) o para decidir si una petición pasa (apiKeyAuthorizer).
import type { RequestListener } from 'node:http';
import serverlessExpress from '@codegenie/serverless-express';
import type {
  APIGatewayProxyEvent,
  APIGatewayProxyResult,
  Context,
  Handler,
  SQSBatchResponse,
  SQSEvent,
} from 'aws-lambda';

import { createApp } from './app';
import { MAX_RECEIVE_COUNT } from './aws';
import { markImportFailed, processImport } from './imports/import.processor';
import { logError } from './log';

// ── Lambda de la API ───────────────────────────────────────────
type ApiHandler = Handler<APIGatewayProxyEvent, APIGatewayProxyResult>;

// Nest arranca una sola vez y se reutiliza mientras el contenedor de la Lambda siga vivo.
let server: ApiHandler | undefined;

export const api = async (
  event: APIGatewayProxyEvent,
  context: Context,
): Promise<APIGatewayProxyResult> => {
  if (!server) {
    const app = await createApp();
    await app.init();
    // El adaptador traduce el evento de API Gateway a una petición HTTP normal para Nest.
    server = serverlessExpress<APIGatewayProxyEvent, APIGatewayProxyResult>({
      app: app.getHttpAdapter().getInstance() as RequestListener,
    });
  }
  return server(
    event,
    context,
    () => undefined,
  ) as Promise<APIGatewayProxyResult>;
};

// ── Lambda del worker ──────────────────────────────────────────
// AWS ya hizo el receive y entrega el lote. Aquí solo se dice qué mensajes fallaron:
// esos vuelven a la cola para reintentarse y el resto los borra AWS.
export const worker = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];

  for (const record of event.Records) {
    let importId: string | undefined;
    try {
      ({ importId } = JSON.parse(record.body) as { importId: string });
      await processImport(importId);
    } catch (error) {
      const attempt = Number(record.attributes.ApproximateReceiveCount);
      logError('Falló el mensaje', {
        messageId: record.messageId,
        importId,
        attempt,
        error: String(error),
      });

      // En el último intento, el import se da por perdido: se marca FAILED y se avisa.
      if (importId && attempt >= MAX_RECEIVE_COUNT) {
        await markImportFailed(
          importId,
          `Agotó los ${MAX_RECEIVE_COUNT} intentos: ${String(error)}`,
        ).catch((markError: unknown) =>
          logError('No se pudo marcar el import como fallido', {
            importId,
            error: String(markError),
          }),
        );
      }

      // Se reporta igualmente: el mensaje sigue su camino a la DLQ, para poder revisarlo.
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
};

// ── Lambda del cartero (relay) ─────────────────────────────────
// AWS lee el stream de la tabla imports y le pasa cada lote de cambios.
export { relay } from './imports/relay';

// ── Lambdas del webhook de salida ──────────────────────────────
// El mensajero entrega cada aviso al cliente; el cliente de prueba hace de cliente en LocalStack.
export { webhookSender } from './webhooks/sender';
export { webhookClient } from './webhooks/client';

// ── Lambda del autorizador ─────────────────────────────────────
// API Gateway la llama antes que a la API, con la clave del cliente (x-api-key).
export { apiKeyAuthorizer } from './auth/authorizer';

// ── Lambda de llegadas: S3 avisa de cada archivo subido directo ──
export { fileArrived as arrivals } from './imports/arrivals';

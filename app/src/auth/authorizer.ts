// El vigilante de la puerta: un autorizador Lambda. API Gateway lo llama ANTES de despertar a la
// API, con la clave que trae la petición (x-api-key), y él responde con una política: Allow
// (pasa) o Deny (API Gateway responde 403 sin llegar a la API). Usa la misma libreta que el
// Guard de Nest (api-keys.ts).
// Ojo: el LocalStack de este proyecto no lo ejecuta en la puerta. Se prueba invocándolo
// directamente (test/authorizer.int-spec.ts y scripts/try-authorizer.sh); en AWS real corta aquí.
import type {
  APIGatewayAuthorizerResult,
  APIGatewayTokenAuthorizerEvent,
} from 'aws-lambda';

import { findClient } from './api-keys';

/**
 * La respuesta para API Gateway. La política cubre TODA la API del stage (…/<api>/<stage>/*),
 * no solo la ruta pedida: API Gateway guarda la respuesta unos segundos por clave, y con una
 * política solo para POST /imports, el siguiente GET /imports/abc del mismo cliente se
 * rechazaría mientras dure esa caché.
 */
export function authorizerPolicy(
  client: { clientId: string } | undefined,
  methodArn: string,
): APIGatewayAuthorizerResult {
  // arn:aws:execute-api:<región>:<cuenta>:<api>/<stage>/<método>/<ruta> → …:<api>/<stage>/*
  const [api, stage] = methodArn.split('/');
  return {
    principalId: client?.clientId ?? 'desconocido',
    policyDocument: {
      Version: '2012-10-17',
      Statement: [
        {
          Action: 'execute-api:Invoke',
          Effect: client ? 'Allow' : 'Deny',
          Resource: `${api}/${stage}/*`,
        },
      ],
    },
    // Lo que API Gateway le pasa a la API: de qué cliente es la petición.
    ...(client && { context: { clientId: client.clientId } }),
  };
}

/** La Lambda: busca la clave en la libreta y responde la política. */
export const apiKeyAuthorizer = async (
  event: APIGatewayTokenAuthorizerEvent,
): Promise<APIGatewayAuthorizerResult> =>
  authorizerPolicy(await findClient(event.authorizationToken), event.methodArn);

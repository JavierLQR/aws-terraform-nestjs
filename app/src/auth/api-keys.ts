// La libreta de claves de API. Cada empresa cliente tiene su clave y la manda en cada petición
// (x-api-key). Aquí se guarda solo su huella (SHA-256), como se hace con las contraseñas: quien
// lea la tabla no puede usar las claves. La usan el Guard de Nest (api-key.guard.ts) y el
// autorizador Lambda (authorizer.ts): la lógica de reconocer una clave se escribe una vez.
import { createHash, randomBytes } from 'node:crypto';

import { IMPORTS_TABLE } from '../aws';
import { dynamoTable } from '../dynamo';
import { apiKeyKey } from '../imports/table';

/** Una clave nueva: "cli_" y 32 bytes al azar. Se le enseña al cliente una sola vez. */
export const newApiKey = (): string =>
  `cli_${randomBytes(32).toString('base64url')}`;

/**
 * La huella de una clave. Con SHA-256 basta, sin uno lento como bcrypt: las claves son 32 bytes
 * al azar, imposibles de adivinar probando, a diferencia de una contraseña que elige una persona.
 */
export const hashApiKey = (key: string): string =>
  createHash('sha256').update(key).digest('hex');

const table = dynamoTable(IMPORTS_TABLE, ['PK', 'SK']);

/** El cliente dueño de esa clave, o undefined si no llegó clave o no está en la libreta. */
export async function findClient(
  key: string | undefined,
): Promise<{ clientId: string } | undefined> {
  if (!key) return undefined;
  const item = await table.get(apiKeyKey(hashApiKey(key)));
  return typeof item?.clientId === 'string'
    ? { clientId: item.clientId }
    : undefined;
}

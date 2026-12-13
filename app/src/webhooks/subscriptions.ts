// Las suscripciones de webhook de cada empresa: su URL y sus secretos, en un parámetro
// SecureString de SSM por empresa (<prefijo><clientId>, por ejemplo /csv-imports/dev/webhooks/acme).
// SSM los guarda cifrados con KMS, y un permiso de IAM por ruta limita quién los lee.
// ponytail: leer, cambiar y guardar no es atómico: dos cambios a la vez de la misma empresa
// (por ejemplo, rotar y cambiar la URL) se pisan y gana el último
import { randomBytes } from 'node:crypto';
import {
  DeleteParameterCommand,
  GetParameterCommand,
  ParameterNotFound,
  PutParameterCommand,
} from '@aws-sdk/client-ssm';

import { required, ssm } from '../aws';

export type Subscription = {
  url: string;
  /** El más nuevo primero. El anterior, tras rotar, lleva expiresAt: ahí deja de firmar. */
  secrets: { value: string; expiresAt?: string }[];
};

/** Cuánto sigue firmando el secreto anterior tras rotar: el tiempo de la empresa para cambiar el suyo. */
const PREVIOUS_SECRET_HOURS = 24;

const parameterName = (clientId: string) =>
  `${required('WEBHOOKS_PARAMETER_PREFIX')}${clientId}`;

/** Un secreto nuevo: whsec_ y 32 bytes al azar en base64, el formato de Standard Webhooks. */
export const newWebhookSecret = (): string =>
  `whsec_${randomBytes(32).toString('base64')}`;

/** Los secretos que aún firman, el más nuevo primero. */
export function activeSecrets(subscription: Subscription, now: Date): string[] {
  return subscription.secrets
    .filter(({ expiresAt }) => !expiresAt || new Date(expiresAt) > now)
    .map(({ value }) => value);
}

/** Rota el secreto: uno nuevo primero, y el que firmaba hasta ahora sigue 24 horas más. */
export function rotate(
  subscription: Subscription,
  now: Date,
): { subscription: Subscription; secret: string } {
  const secret = newWebhookSecret();
  const [current] = activeSecrets(subscription, now);
  const expiresAt = new Date(
    now.getTime() + PREVIOUS_SECRET_HOURS * 3600 * 1000,
  ).toISOString();
  return {
    secret,
    subscription: {
      ...subscription,
      secrets: [
        { value: secret },
        ...(current ? [{ value: current, expiresAt }] : []),
      ],
    },
  };
}

/** La suscripción de esa empresa, o undefined si no tiene. */
export async function getSubscription(
  clientId: string,
): Promise<Subscription | undefined> {
  try {
    const { Parameter } = await ssm.send(
      new GetParameterCommand({
        Name: parameterName(clientId),
        WithDecryption: true,
      }),
    );
    return JSON.parse(Parameter?.Value ?? '') as Subscription;
  } catch (error) {
    if (error instanceof ParameterNotFound) return undefined;
    throw error;
  }
}

export async function saveSubscription(
  clientId: string,
  subscription: Subscription,
): Promise<void> {
  await ssm.send(
    new PutParameterCommand({
      Name: parameterName(clientId),
      Value: JSON.stringify(subscription),
      Type: 'SecureString',
      Overwrite: true,
    }),
  );
}

/** La borra. Si no existía, no pasa nada: borrar dos veces da lo mismo. */
export async function deleteSubscription(clientId: string): Promise<void> {
  try {
    await ssm.send(
      new DeleteParameterCommand({ Name: parameterName(clientId) }),
    );
  } catch (error) {
    if (!(error instanceof ParameterNotFound)) throw error;
  }
}

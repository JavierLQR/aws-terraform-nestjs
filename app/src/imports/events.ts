import { PutEventsCommand } from '@aws-sdk/client-eventbridge';

import { EVENT_BUS, events } from '../aws';

export type ImportEvent =
  | {
      type: 'ImportCompleted';
      importId: string;
      total: number;
      imported: number;
      rejected: number;
    }
  | { type: 'ImportFailed'; importId: string; reason: string };

/** Publica en EventBridge qué pasó con un import. Lanza un error si no se pudo publicar. */
export async function publishImportEvent({
  type,
  ...detail
}: ImportEvent): Promise<void> {
  const result = await events.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: EVENT_BUS,
          Source: 'csv-imports',
          DetailType: type,
          Detail: JSON.stringify(detail),
        },
      ],
    }),
  );

  // PutEvents responde bien aunque rechace una entrada: hay que comprobarlo aquí.
  if (result.FailedEntryCount) {
    const reason = result.Entries?.[0]?.ErrorMessage ?? 'motivo desconocido';
    throw new Error(`No se pudo publicar ${type}: ${reason}`);
  }
}

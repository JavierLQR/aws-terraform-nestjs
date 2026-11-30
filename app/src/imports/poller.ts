import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
} from '@aws-sdk/client-sqs';
import { Logger } from '@nestjs/common';

import { QUEUE_URL, sqs } from '../aws';
import { processImport } from './import.processor';

const logger = new Logger('Poller');

/**
 * SOLO FASE 2. Es el bucle que en la fase 3 hace AWS por nosotros,
 * así que se borra al pasar el worker a Lambda. Por eso no lleva tests.
 */
export async function startPolling(): Promise<never> {
  logger.log('Esperando mensajes en la cola...');

  for (;;) {
    try {
      // 1. RECEIVE: pide mensajes. Si la cola está vacía espera hasta 20 s (long polling).
      const { Messages = [] } = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: QUEUE_URL,
          MaxNumberOfMessages: 5,
          WaitTimeSeconds: 20,
          // Para aprender: un mensaje que falla reaparece a los 15 s
          // en vez de a los 180 s que tiene configurados la cola.
          VisibilityTimeout: 15,
        }),
      );

      for (const message of Messages) {
        try {
          const { importId } = JSON.parse(message.Body ?? '') as {
            importId: string;
          };
          logger.log(`Recibido el import ${importId}`);

          // 2. PROCESAR
          await processImport(importId);

          // 3. DELETE: solo si salió bien. Es decirle a SQS "hecho, no lo repitas".
          await sqs.send(
            new DeleteMessageCommand({
              QueueUrl: QUEUE_URL,
              ReceiptHandle: message.ReceiptHandle,
            }),
          );
          logger.log(`Import ${importId} procesado, mensaje borrado`);
        } catch (error) {
          // Sin delete: el mensaje reaparece al pasar el visibility timeout.
          // Al tercer fallo, SQS lo manda a la DLQ.
          logger.error(
            `Falló el mensaje ${message.MessageId}, NO se borra: ${String(error)}`,
          );
        }
      }
    } catch (error) {
      logger.error(
        `No se pudo leer la cola, reintento en 5 s: ${String(error)}`,
      );
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

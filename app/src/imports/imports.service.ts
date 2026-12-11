import { createHash, randomUUID } from 'node:crypto';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import { BUCKET, IDEMPOTENCY_TABLE, s3 } from '../aws';
import { dynamoTable } from '../dynamo';
import { InvalidCursorError, importsStore } from './imports.store';

// Durante cuánto tiempo una Idempotency-Key sirve para reintentar la misma petición.
const KEY_TTL_SECONDS = 24 * 60 * 60;

const idempotencyKeys = dynamoTable(IDEMPOTENCY_TABLE, ['idempotencyKey']);

@Injectable()
export class ImportsService {
  /**
   * Crea un import. Con Idempotency-Key, un reintento devuelve el mismo import en vez de
   * crear otro: repite estos mismos pasos, y todos se pueden repetir sin hacer daño. Cada
   * cliente tiene sus propias claves: se guardan con el cliente delante.
   */
  async create(csv: string, clientId: string, idempotencyKey?: string) {
    const id = idempotencyKey
      ? await this.reserveKey(`${clientId}#${idempotencyKey}`, csv)
      : randomUUID();

    // 1. El archivo tal cual, a S3. Un reintento lo sobrescribe con el mismo contenido.
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: `uploads/${id}.csv`,
        Body: csv,
      }),
    );

    // 2. El registro del import, a DynamoDB, si no existe ya. Al guardarlo, el stream de la
    //    tabla lo anota y el relay avisa al worker: la API no habla con la cola, así que no
    //    hay doble escritura. Si ya existía, es un reintento y se responde con su estado.
    const result = await importsStore.create({
      id,
      status: 'PENDING',
      createdAt: new Date().toISOString(),
      clientId,
    });
    return { id, status: result.created ? 'PENDING' : result.status };
  }

  /**
   * El import, si es de ese cliente. El de otro cliente (o uno sin dueño, de antes del paso
   * 13) responde igual que uno que no existe: así no se confirma que ese id existe.
   */
  async get(id: string, clientId: string) {
    const item = await importsStore.get(id);
    if (!item || item.clientId !== clientId) {
      throw new NotFoundException(`No existe el import ${id}`);
    }
    return item;
  }

  /** Los imports de ese cliente, del más nuevo al más viejo, todos o los de un estado, por páginas. */
  listImports(
    clientId: string,
    status: string | undefined,
    limit: number,
    cursor?: string,
  ) {
    return badCursorAs400(
      importsStore.list({ clientId, status, limit, cursor }),
      'cursor inválido para esta lista',
    );
  }

  /** Las filas rechazadas de un import, en orden de línea y por páginas. */
  async listRejected(
    id: string,
    clientId: string,
    limit: number,
    cursor?: string,
  ) {
    await this.get(id, clientId); // 404 si no existe o es de otro cliente
    return badCursorAs400(
      importsStore.listRejected(id, { limit, cursor }),
      'cursor inválido',
    );
  }

  /**
   * Devuelve el id de import de esa clave, y reserva uno nuevo si es la primera vez.
   * Guarda también la huella del archivo: reusar la clave con otro archivo es un error.
   */
  private async reserveKey(
    idempotencyKey: string,
    csv: string,
  ): Promise<string> {
    const bodyHash = createHash('sha256').update(csv).digest('hex');
    const importId = randomUUID();

    // Solo la primera petición con esta clave consigue guardarla.
    const existing = await idempotencyKeys.putNew({
      idempotencyKey,
      importId,
      bodyHash,
      expiresAt: Math.floor(Date.now() / 1000) + KEY_TTL_SECONDS,
    });
    if (!existing) return importId;

    // La clave ya estaba: es un reintento, y existing es la fila que guardó el primero.
    if (existing.bodyHash !== bodyHash) {
      throw new UnprocessableEntityException(
        'Esa Idempotency-Key ya se usó con otro archivo',
      );
    }
    return existing.importId as string;
  }
}

/** Un cursor que no es de esa lista es un error de quien llama: 400 con ese mensaje. */
async function badCursorAs400<T>(read: Promise<T>, message: string) {
  try {
    return await read;
  } catch (error) {
    if (error instanceof InvalidCursorError) {
      throw new BadRequestException(message);
    }
    throw error;
  }
}

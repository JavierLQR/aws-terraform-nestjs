import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';

import { findClient } from './api-keys';

/** La petición después del Guard: ya sabe de qué cliente es. */
export type ClientRequest = Request & { clientId: string };

/**
 * El recepcionista: cada petición trae la clave del cliente en x-api-key. Sin clave, o con una
 * que no está en la libreta, responde 401; si la conoce, apunta en la petición de qué cliente
 * es. La petición previa del navegador (OPTIONS) no llega aquí: la contesta antes el CORS.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ClientRequest>();
    const key = request.header('x-api-key');
    if (!key) {
      throw new UnauthorizedException(
        'Falta la clave de API (header x-api-key)',
      );
    }
    const client = await findClient(key);
    if (!client)
      throw new UnauthorizedException('La clave de API no es válida');
    request.clientId = client.clientId;
    return true;
  }
}

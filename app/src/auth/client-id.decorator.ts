import { type ExecutionContext, createParamDecorator } from '@nestjs/common';

import type { ClientRequest } from './api-key.guard';

/** El cliente de la petición, el que apuntó el Guard: `@ClientId() clientId: string`. */
export const ClientId = createParamDecorator(
  (_: unknown, context: ExecutionContext) =>
    context.switchToHttp().getRequest<ClientRequest>().clientId,
);

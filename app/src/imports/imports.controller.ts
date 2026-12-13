import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
} from '@nestjs/common';

import { ClientId } from '../auth/client-id.decorator';
import { ImportsService } from './imports.service';
import { ListImportsQuery, PageQuery } from './imports.query';

@Controller('imports')
export class ImportsController {
  constructor(private readonly imports: ImportsService) {}

  @Post()
  @HttpCode(202) // aceptado: se procesa en segundo plano
  create(
    @Body() csv: unknown,
    @ClientId() clientId: string, // quién lo sube: lo apuntó el Guard
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    // Si no llega como text/csv, Nest no lo entrega como texto.
    if (typeof csv !== 'string' || !csv.trim()) {
      throw new BadRequestException(
        'Envía el CSV en el cuerpo con Content-Type: text/csv',
      );
    }
    // Opcional: identifica la petición, y sus reintentos devuelven el mismo import.
    if (
      idempotencyKey !== undefined &&
      (!idempotencyKey.trim() || idempotencyKey.length > 255)
    ) {
      throw new BadRequestException(
        'La Idempotency-Key debe tener entre 1 y 255 caracteres',
      );
    }
    return this.imports.create(csv, clientId, idempotencyKey);
  }

  // La subida directa: el CSV va de quien sube a S3, sin pasar por aquí. 201: se creó el import.
  @Post('uploads')
  startUpload(@ClientId() clientId: string) {
    return this.imports.startUpload(clientId);
  }

  @Get(':id')
  get(@Param('id') id: string, @ClientId() clientId: string) {
    return this.imports.get(id, clientId);
  }

  // Los parámetros los valida el DTO (imports.query.ts), con el ValidationPipe de createApp.
  @Get()
  list(
    @Query() { status, limit = 20, cursor }: ListImportsQuery,
    @ClientId() clientId: string, // solo los suyos
  ) {
    return this.imports.listImports(clientId, status, limit, cursor);
  }

  @Get(':id/rejected')
  rejected(
    @Param('id') id: string,
    @Query() { limit = 50, cursor }: PageQuery,
    @ClientId() clientId: string,
  ) {
    return this.imports.listRejected(id, clientId, limit, cursor);
  }
}

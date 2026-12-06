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

import { ImportsService } from './imports.service';

@Controller('imports')
export class ImportsController {
  constructor(private readonly imports: ImportsService) {}

  @Post()
  @HttpCode(202) // aceptado: se procesa en segundo plano
  create(
    @Body() csv: unknown,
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
    return this.imports.create(csv, idempotencyKey);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.imports.get(id);
  }

  @Get(':id/rejected')
  rejected(
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    // De 50 en 50 si no se pide otra cosa, y nunca más de 100 por página.
    const pageSize = limit === undefined ? 50 : Number(limit);
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new BadRequestException('limit debe ser un entero entre 1 y 100');
    }
    return this.imports.listRejected(id, pageSize, cursor);
  }
}

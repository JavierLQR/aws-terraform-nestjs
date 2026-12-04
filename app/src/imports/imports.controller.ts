import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
} from '@nestjs/common';

import { ImportsService } from './imports.service';

@Controller('imports')
export class ImportsController {
  constructor(private readonly imports: ImportsService) {}

  @Post()
  @HttpCode(202) // aceptado: se procesa en segundo plano
  create(@Body() csv: unknown) {
    // Si no llega como text/csv, Nest no lo entrega como texto.
    if (typeof csv !== 'string' || !csv.trim()) {
      throw new BadRequestException(
        'v2: envía el CSV en el cuerpo con Content-Type: text/csv',
      );
    }
    return this.imports.create(csv);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.imports.get(id);
  }
}

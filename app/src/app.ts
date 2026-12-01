import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { AppModule } from './app.module';

/** Crea la app Nest. Lo usan el arranque local, la Lambda de la API y los tests. */
export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // El CSV llega como texto en el cuerpo de la petición.
  app.useBodyParser('text', { type: 'text/csv', limit: '5mb' });

  return app;
}

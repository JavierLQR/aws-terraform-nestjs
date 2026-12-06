import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { AppModule } from './app.module';

/** Crea la app Nest. Lo usan el arranque local, la Lambda de la API y los tests. */
export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // La web vive en otra dirección que la API, y sin esto el navegador bloquea sus llamadas.
  // Responde a la petición previa (OPTIONS) y deja mandar cabeceras como Idempotency-Key.
  // Va antes que el parser del CSV: Nest las ejecuta en este orden, y si el archivo pasa del
  // límite, el 413 tiene que salir ya con CORS para que el navegador pueda leerlo.
  // ponytail: cualquier origen, porque la API no tiene autenticación; con CloudFront se
  // limitará a su dominio
  app.enableCors();

  // El CSV llega como texto en el cuerpo de la petición.
  app.useBodyParser('text', { type: 'text/csv', limit: '5mb' });

  return app;
}

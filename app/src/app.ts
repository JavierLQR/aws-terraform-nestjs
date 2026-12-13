import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';

import { AppModule } from './app.module';
import { ApiKeyGuard } from './auth/api-key.guard';

/** Crea la app Nest. Lo usan el arranque local, la Lambda de la API y los tests. */
export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // La web vive en otra dirección que la API, y sin esto el navegador bloquea sus llamadas.
  // Responde a la petición previa (OPTIONS) y deja mandar cabeceras como Idempotency-Key.
  // Va antes que el parser del CSV: Nest las ejecuta en este orden, y si el archivo pasa del
  // límite, el 413 tiene que salir ya con CORS para que el navegador pueda leerlo.
  // ponytail: cualquier origen: la protección va por la clave de API, no por el origen. Con
  // CloudFront se limitará a su dominio.
  app.enableCors();

  // El CSV llega como texto en el cuerpo de la petición.
  app.useBodyParser('text', { type: 'text/csv', limit: '5mb' });

  // Valida los parámetros con sus DTO (imports.query.ts): convierte los tipos (limit llega
  // como texto), descarta lo que el DTO no declara y, por campo, se queda con el primer fallo.
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      stopAtFirstError: true,
    }),
  );

  // Cada petición tiene que traer la clave de un cliente (x-api-key): sin ella, 401. Corre
  // después del CORS y del parser del CSV.
  app.useGlobalGuards(new ApiKeyGuard());

  return app;
}

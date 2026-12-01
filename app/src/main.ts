import { createApp } from './app';

// Arranque local: servidor HTTP en el puerto 3000.
// El worker ya no corre aquí: es la Lambda imports-worker, que dispara la cola.
async function bootstrap() {
  const app = await createApp();
  await app.listen(process.env.PORT ?? 3000);
}
void bootstrap();

import { createApp } from './app';
import { startPolling } from './imports/poller';

// Arranque local: servidor HTTP en el puerto 3000 y, al lado, el worker leyendo la cola.
async function bootstrap() {
  const app = await createApp();
  await app.listen(process.env.PORT ?? 3000);

  void startPolling();
}
void bootstrap();

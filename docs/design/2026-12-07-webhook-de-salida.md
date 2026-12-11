# Paso 12: webhook de salida

Fecha: 2026-12-07 · Estado: aprobado ("hazlo, el diseño e impleméntalo todo")

## Para qué

Avisar al sistema del cliente cuando un import termina (DONE o FAILED), en vez de que tenga que
preguntar. Se aprende a hacer una entrega fiable a un tercero:
- reintentos con espera creciente, DLQ y alarma;
- la firma HMAC del estándar Standard Webhooks;
- un secreto en SSM que nunca pasa por el state de Terraform;
- cambiar el secreto sin cortar los avisos.

## Objetivos

- Cada `ImportCompleted` o `ImportFailed` produce un POST firmado a la URL del cliente de ese
  entorno.
- **Headers** (Standard Webhooks):
  - `webhook-id`: el id del evento de EventBridge, el mismo en cada reintento.
  - `webhook-timestamp`: segundos, la hora de este intento.
  - `webhook-signature`: `v1,<base64>`, una por cada secreto activo.
  - Informativos: `webhook-event` (el tipo) y `webhook-attempt` (el número de intento).
- **Cuerpo**: el tipo y los datos del evento, en JSON, por ejemplo
  `{ "type": "ImportCompleted", "importId": "…", "total": 10, "imported": 7, "rejected": 3 }`.
- **Firma**: HMAC-SHA256 de `id.timestamp.cuerpo`, en base64. La clave son los bytes del
  secreto `whsec_<base64>`. Reproduce el vector de prueba oficial del estándar, así que
  cualquier librería de Standard Webhooks puede verificar nuestros avisos.
- **Reintentos**:
  - Si el cliente no responde 2xx en 5 s, el aviso vuelve a la cola con una espera de
    base × 2^(intento − 1). Tras el último intento, va a la DLQ y salta una alarma.
  - En prod: base 30 s y 6 intentos (esperas de 30 s, 1, 2, 4 y 8 min).
  - En dev: base 1 s y 4 intentos, para que las pruebas no esperen minutos.
- **Secretos en SSM** (SecureString), creados por Terraform con un valor efímero en un atributo
  de solo escritura: nunca quedan en el state.
  - El emisor guarda uno o dos secretos (dos solo mientras se rota).
  - El cliente de prueba guarda su copia.
  - Un script hace la rotación en dos pasos.
- **Cliente de prueba en LocalStack**: una Lambda con su propia URL.
  - Comprueba la firma y que la hora no tenga más de 5 min, y deja cada intento en su buzón
    (una cola SQS) para que las pruebas lo vean.
  - Para ver los fallos: los imports cuyo id empieza por `flaky-` fallan los dos primeros
    intentos; los que empiezan por `down-` fallan siempre.

## Fuera de alcance

- Suscripciones por API (varios clientes con su URL y su secreto).
- Firma asimétrica (Ed25519), mTLS y listas de IPs.
- Reenviar a mano lo que acabe en la DLQ, y un panel de entregas.

## Anti-objetivos

- Tocar el worker o el cartero: el webhook cuelga de la regla `import-finished` que ya existe.
- Que un cliente lento o caído retrase los imports o los demás avisos.
- Que el secreto aparezca en el state, en los logs o en el código.

## Restricciones

- LocalStack Hobby:
  - SSM está disponible; las URLs de Lambda se comprueban en el ensayo.
  - No aplica IAM: los permisos se revisan a mano.
- Las Lambdas comparten el zip y las variables de `app_env`.
- **Pruebas**: nunca crean imports en PENDING. El aviso sale al pasar un import a DONE o FAILED.
- **Trabajo**: ensayo en el LocalStack del 4567 y sin commits hasta que el usuario lo pida.

## Enfoques considerados

| Enfoque | Qué es | Por qué sí o no |
|---|---|---|
| **A. Cola + Lambda propia (elegido)** | La regla deja el aviso en una cola; una Lambda lo firma y hace el POST | Controlamos la firma, la espera y la DLQ; es el patrón del worker, que ya se conoce |
| B. EventBridge API Destinations | La regla llama directo a la URL y AWS reintenta | No firma con HMAC: solo pone claves fijas en headers |

## Diseño

- **`infra/webhooks.tf`**:
  - La cola `webhooks` y su DLQ.
  - Un destino más en la regla `import-finished`, con la política `aws:SourceArn`.
  - Los dos parámetros SSM.
  - Las Lambdas "mensajero" y "cliente de prueba" (este con su URL).
  - El trigger con `ReportBatchItemFailures`, la alarma de la DLQ y los permisos.
  - `provider.tf` gana el endpoint de SSM y el provider `random`.
- **`app/src/webhooks/`**:
  - `signature.ts`: firmar, verificar y calcular la espera, como funciones puras.
  - `sender.ts`: el mensajero.
  - `client.ts`: el cliente de prueba.
  - `lambda.ts` exporta los dos handlers nuevos.
- **`scripts/rotate-webhook-secret.sh <entorno> start|finish`**:
  - `start`: el emisor firma con el nuevo y el viejo, y el cliente pasa al nuevo.
  - `finish`: el emisor deja solo el nuevo.
- **Pruebas**:
  - Unitarias: la firma (con el vector oficial), la verificación (dos firmas, hora vieja,
    firma mala) y la espera.
  - Integración, contra lo desplegado:
    - un DONE llega firmado;
    - un FAILED llega;
    - `flaky-` llega al tercer intento, con el mismo `webhook-id`;
    - `down-` acaba en la DLQ.

## A criterio de quien lo construya

Los nombres, los timeouts concretos, cuánto tiempo guarda el mensajero los secretos en memoria
y cómo leen las pruebas el buzón del cliente.

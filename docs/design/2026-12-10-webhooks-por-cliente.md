# Paso 16: webhooks por cliente

Fecha: 2026-12-10 · Estado: pedido sin más preguntas ("aplica ya el plan en ese orden"); las
decisiones de diseño son mías.

## Para qué

Desde el paso 12, cada import que termina sale como webhook firmado hacia una sola URL por
entorno, con un secreto común. Ahora que cada import tiene dueño (pasos 13 y 14), cada empresa
registra su propia URL y recibe solo los avisos de sus imports, firmados con su propio secreto.
Se aprende cómo se gestiona una suscripción por cliente y dónde se guardan sus secretos.

## Objetivos

- **La empresa gestiona su webhook con su clave de API:**
  - `PUT /webhook` con `{ "url": "..." }`. La primera vez crea la suscripción con un secreto
    nuevo (`whsec_…`) y responde 201 `{ url, secret }`: el secreto se ve **solo esa vez**. Las
    siguientes cambian la URL y responden 200 `{ url }`.
  - `GET /webhook` → `{ url }`, o 404 si no tiene.
  - `DELETE /webhook` → 204 (repetirlo no falla).
  - `POST /webhook/secret` → rota el secreto: responde 201 `{ secret }`. El anterior sigue firmando
    24 horas más, así la empresa cambia el suyo sin perder avisos (dos firmas en la cabecera).
- **Cada aviso va a la URL de la empresa dueña del import**, firmado con sus secretos vigentes. Si
  esa empresa no tiene webhook, no se envía nada. El cuerpo lleva también el `clientId`.
- **Reintentos, DLQ y alarma:** como en el paso 12.

## Fuera de alcance

- Gestionar el webhook desde la web.
- Protección contra SSRF (que alguien registre una dirección interna): en AWS real haría falta
  exigir https y bloquear direcciones privadas. Aquí se valida solo el formato (http o https).
- Avisos de un import sin dueño (anteriores al paso 13): no se envían.

## Enfoques

Dónde guardar la suscripción (URL y secretos):
1. **Elegido: un parámetro SecureString de SSM por empresa**
   (`/csv-imports/<env>/webhooks/<clientId>`, con `{ url, secrets }` en JSON). Los secretos
   quedan cifrados con KMS, como en el paso 12, y un permiso de IAM por ruta limita quién los
   lee. Una sola lectura por aviso.
2. **Un item en la tabla con el secreto dentro:** más simple, pero el secreto quedaría en claro
   para cualquiera que lea la tabla.
3. **La URL en la tabla y el secreto en SSM:** dos lecturas por aviso para lo mismo.

## Diseño

- **Relay:** los eventos `ImportCompleted` e `ImportFailed` llevan el `clientId` del import.
- **Suscripciones** (`app/src/webhooks/subscriptions.ts`): leer, guardar y borrar el parámetro de
  una empresa, y crear secretos. Cada secreto puede llevar `expiresAt`; el que caduca deja de
  firmar.
- **API:** un controlador `/webhook` (con la clave, como todo), con un DTO para la URL.
- **El mensajero:** lee el `clientId` del evento y la suscripción de esa empresa; sin suscripción,
  da el aviso por atendido y lo anota en el log.
- **El cliente de prueba** (la Lambda con URL del paso 12) sigue comprobando la firma, ahora con
  el secreto de la suscripción de la empresa del aviso: es nuestro doble de pruebas, no un
  cliente real.
- **Infra:** desaparecen el secreto común (los dos parámetros que escribía Terraform) y
  `WEBHOOK_URL`; la API, el mensajero y el cliente de prueba reciben el prefijo de los
  parámetros y permisos de IAM solo sobre esa ruta.
- **Scripts:** `rotate-webhook-secret.sh` desaparece (la rotación es `POST /webhook/secret`), y
  `scripts/webhook-client.sh <env> <clave>` registra el cliente de prueba como webhook de esa
  empresa, para probarlo a mano.

## Decisiones mías

- La rotación deja el secreto anterior 24 horas y guarda como mucho esos dos.
- La URL debe ser http o https y tener como mucho 2048 caracteres.
- Lo que se borra del paso 12 (el secreto que generaba Terraform con `ephemeral` y `value_wo`)
  queda en el historial de git como ejemplo de esa técnica.
- Con ese secreto se va también el proveedor `random` de Terraform: solo servía para él.
- Las pruebas registran el cliente de prueba como webhook de la empresa `tests` (piden su URL a
  Lambda), y el cliente de prueba comprueba la firma con el secreto de la suscripción.
- El cliente de prueba (con URL pública) existe también en prod, y ahora su rol puede leer los
  secretos de todas las empresas para comprobar firmas. Es un doble de pruebas sobre LocalStack;
  en AWS real lo correcto sería crearlo solo en dev.

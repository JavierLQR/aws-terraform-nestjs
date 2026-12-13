# Paso 12: webhook de salida — plan de construcción

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cada import que termina avisa al cliente con un POST firmado (Standard Webhooks), con reintentos de espera creciente, DLQ, alarma y un secreto en SSM que se puede rotar.

**Architecture:** La regla `import-finished` gana un destino: la cola `webhooks`. Desde ahí:
- La Lambda "mensajero" (`app/src/webhooks/sender.ts`) firma el aviso con los secretos de SSM y hace el POST.
- Si el cliente falla, retrasa el mensaje con `ChangeMessageVisibility` y lo devuelve a la cola. Tras el último intento va a la DLQ.
- Un "cliente de prueba" (`app/src/webhooks/client.ts`, una Lambda con URL propia) verifica los avisos y deja cada intento en su buzón para las pruebas.

**Tech Stack:** Terraform 1.14 (AWS provider 6.74 + random, con ephemeral y atributos de solo escritura), LocalStack 2026.11.1, NestJS/Node 24 (`fetch`, `node:crypto`), AWS SDK v3 (SSM y SQS), Jest.

**Spec:** `docs/design/2026-12-07-webhook-de-salida.md`

## Global Constraints

- **Headers:**
  - `webhook-id`: el `id` del evento de EventBridge.
  - `webhook-timestamp`: segundos.
  - `webhook-signature`: `v1,<firma>`, una por secreto, separadas por un espacio.
  - Informativos: `webhook-event` y `webhook-attempt`.
  - `content-type: application/json`.
- **Firma y cuerpo:**
  - Firma: base64 de HMAC-SHA256 con clave = base64 decodificado del secreto sin el prefijo `whsec_`, sobre el texto `${id}.${timestamp}.${cuerpo}`.
  - Cuerpo: `JSON.stringify({ type: <detail-type>, ...detail })`, y el texto firmado es exactamente el texto enviado.
- **Verificación:** se acepta si alguna firma `v1` coincide (en tiempo constante) y si la hora está a 300 s o menos de la actual.
- **Espera y reintentos:**
  - Espera: `base × 2^(intento − 1)` s, como mucho 43200 (el máximo de SQS).
  - dev: base 1 y 4 intentos. prod: base 30 y 6 intentos.
  - POST con un tope de 5 s; éxito = 2xx.
- **SSM:**
  - `/csv-imports/<entorno>/webhook/signing-secrets`: uno o dos secretos, el nuevo primero.
  - `/csv-imports/<entorno>/webhook/client-secret`.
  - Los dos son SecureString con el valor puesto por `value_wo` desde `ephemeral "random_password"` (`value_wo_version = 1`). Después solo los cambia el script de rotación.
  - El mensajero y el cliente los leen en cada invocación. `ponytail:` sin caché; cachear si el volumen crece.
- **Nombres:**
  - Colas: `webhooks-<entorno>`, `webhooks-dlq-<entorno>` y `webhook-client-inbox-<entorno>`.
  - Lambdas: `imports-webhook-sender-<entorno>` e `imports-webhook-client-<entorno>`.
  - Alarma: `webhooks-dlq-not-empty-<entorno>`.
- **Cliente de prueba:**
  - Ids con prefijo `flaky-`: 500 en los intentos 1 y 2. Con prefijo `down-`: 500 siempre. Firma u hora inválidas: 401.
  - Cada intento va a su buzón como `{ webhookId, attempt, event, timestamp, signatureValid, status, body }`.
- **Seguridad y trabajo:**
  - El secreto nunca se registra en logs.
  - Sin commits. Ensayo en el 4567 con las guardas. Comentarios en español.

## Review Focus

1. **Un fallo al retrasar el mensaje no lo pierde:** si `ChangeMessageVisibility` falla, el mensaje igual se reporta como fallido.
2. **La firma cubre exactamente los bytes enviados:** el mismo texto del cuerpo para firmar y para el POST.
3. **Reintentos:** el `webhook-id` es el mismo en todos; la hora y la firma son nuevas en cada uno.
4. **Si SSM falla** (o el parámetro no existe), el aviso se reintenta, no se pierde, y el secreto nunca sale en los logs.
5. **Un cliente lento** (5 s sin responder) cuenta como fallo y no bloquea la Lambda.

---

### Task 1: La firma y la espera (funciones puras)

**Files:**
- Create: `app/src/webhooks/signature.ts`, `app/src/webhooks/signature.spec.ts`

**Interfaces:**
- Produces:
  - `signatureHeader(secrets: readonly string[], id: string, timestamp: number, body: string): string`
  - `isValidSignature(header: string, secret: string, id: string, timestamp: number, body: string, now: number): boolean`
  - `retryDelaySeconds(attempt: number, baseSeconds: number): number`
  - `webhookFor(event: EventBridgeEvent<string, object>): { id: string; type: string; body: string }`

- [ ] **Step 1: Escribir las pruebas que fallan** (`signature.spec.ts`):
  1. `firma igual que el vector oficial de Standard Webhooks`: `signatureHeader(['whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'], 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}')` devuelve `'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='`.
  2. `con dos secretos manda dos firmas, y vale cualquiera de los dos`:
     - el header tiene 2 partes `v1,`;
     - `isValidSignature` es true con el nuevo y con el viejo, y false con un tercero.
  3. `rechaza una hora de hace más de 5 minutos`: `now = ts + 301` da false; `ts + 300` da true.
  4. `rechaza un cuerpo cambiado y un header sin firmas v1`: false.
  5. `la espera se dobla en cada intento, sin pasar de 12 horas`:
     - `(1, 30) → 30`, `(2, 30) → 60` y `(5, 30) → 480`;
     - `(40, 30) → 43200`.
  6. `el aviso lleva el id del evento, y su cuerpo el tipo con los datos`: para un evento `ImportCompleted`, `webhookFor` devuelve `id = event.id`, `type = 'ImportCompleted'` y un `body` que, parseado, es `{ type, importId, total, imported, rejected }`.
- [ ] **Step 2: Ver que fallan.** Run: `cd app && npx jest webhooks`. Expected: FAIL (no existe `signature`).
- [ ] **Step 3: Implementar** con `createHmac` y `timingSafeEqual` de `node:crypto`.
- [ ] **Step 4: Ver que pasan.** Run: `npx jest`, `npm run lint:check` y `npx tsc --noEmit -p tsconfig.json`. Expected: PASS.

### Task 2: La infraestructura, el mensajero y el cliente de prueba (el camino feliz)

**Files:**
- Create: `infra/webhooks.tf`, `app/src/webhooks/sender.ts`, `app/src/webhooks/client.ts`, `app/test/webhooks.int-spec.ts`
- Modify: `infra/provider.tf` (endpoint `ssm` y provider `random`), `infra/.terraform.lock.hcl`, `infra/iam.tf` (dos roles), `app/src/lambda.ts`, `app/package.json` (`@aws-sdk/client-ssm`), `app/.env.development` (`WEBHOOK_CLIENT_INBOX`, `WEBHOOKS_DLQ`), `app/test/helpers.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:
  - `webhookSender(event: SQSEvent): Promise<SQSBatchResponse>`
  - `webhookClient(event: LambdaFunctionURLEvent): Promise<LambdaFunctionURLResult>`
  - Las dos se exportan desde `lambda.ts`.
  - En los helpers: `takeWebhookAttempts(importId: string, count: number, seconds?: number)`, que devuelve los intentos registrados de ese import, en orden.

- [ ] **Step 1: Escribir las pruebas que fallan** (`webhooks.int-spec.ts`, contra lo desplegado):
  1. `un import que pasa a DONE le llega al cliente firmado, con el id del evento y sus datos`:
     - Preparación: `givenImportRecord('PROCESSING')` y `importsStore.update(id, { status: 'DONE', total: 3, imported: 2, rejected: 1 })`.
     - Llega 1 intento con `status 200`, `signatureValid true`, `attempt 1` y `event 'ImportCompleted'`.
     - El `body` es `{ type: 'ImportCompleted', importId: id, total: 3, imported: 2, rejected: 1 }`.
     - El `webhookId` es un texto no vacío.
  2. `un import que pasa a FAILED también avisa, con el motivo`: `event 'ImportFailed'` y `body.reason`.
- [ ] **Step 2: Ver que fallan.** En el ensayo, después de `dev.sh`: `npm run test:int -- webhooks`. Expected: FAIL (no llega nada en 30 s).
- [ ] **Step 3: Implementar.**
  - **Terraform:**
    - La cola, la DLQ y el destino en `import-finished` con su política `aws:SourceArn`.
    - Los parámetros SSM y las dos Lambdas (con `merge(local.app_env, …)`).
    - `aws_lambda_function_url` para el cliente (sin autenticación).
    - El trigger del mensajero con `ReportBatchItemFailures` y los roles.
  - **El mensajero:** por cada mensaje, `webhookFor`, la lectura de los secretos de SSM, `signatureHeader` y un POST con un tope de 5 s.
  - **El cliente:** verifica, contesta 200 o 401 y deja el intento en su buzón.
- [ ] **Step 4: Ver que pasan.** Commit en el ensayo, `dev.sh`, `npm run test:int`, `npx jest`, lint y tsc. Expected: todo PASS; `dev.sh` con su prueba de humo OK.

### Task 3: Reintentos, DLQ y alarma

**Files:**
- Modify: `app/src/webhooks/sender.ts`, `app/src/webhooks/client.ts`, `infra/webhooks.tf`, `infra/iam.tf`, `app/test/webhooks.int-spec.ts`

**Interfaces:**
- Consumes: `retryDelaySeconds` (Task 1), y el handler y el cliente de la Task 2.

- [ ] **Step 1: Escribir las pruebas que fallan:**
  1. `si el cliente falla, se reintenta con el mismo webhook-id y esperas que crecen, hasta que lo acepta`:
     - Con un id `flaky-<uuid>`, llegan 3 intentos con status `[500, 500, 200]`, intentos `[1, 2, 3]` y el mismo `webhookId`.
     - Entre el 1 y el 2 pasa al menos 1 s; entre el 2 y el 3, al menos 2 s.
  2. `si el cliente nunca acepta, tras el último intento el aviso acaba en la DLQ`:
     - Con un id `down-<uuid>`, hay 4 intentos con 500.
     - La DLQ recibe el evento de ese import, y la prueba lo saca de la DLQ.
- [ ] **Step 2: Ver que fallan.** Expected: FAIL (sin `flaky-`/`down-` en el cliente; sin reintentos con espera).
- [ ] **Step 3: Implementar.**
  - **El mensajero**, si el POST falla:
    1. `ChangeMessageVisibility` con `retryDelaySeconds(ApproximateReceiveCount, base)`.
    2. Reportar el mensaje como fallido. Si el paso 1 falla, se reporta igual.
  - **El cliente:** las reglas de `flaky-` y `down-`.
  - **Terraform:** `maxReceiveCount` por entorno, la alarma `webhooks-dlq-not-empty` y el permiso `sqs:ChangeMessageVisibility`.
- [ ] **Step 4: Ver que pasan.** Igual que la Task 2.

### Task 4: Rotar el secreto

**Files:**
- Create: `scripts/rotate-webhook-secret.sh`

- [ ] **Step 1: El script.** `bash scripts/rotate-webhook-secret.sh <entorno> start|finish`, comentado y con `set -euo pipefail`:
  - `start`: genera un secreto `whsec_<base64 de 32 bytes>`; el emisor queda con `"nuevo viejo"` y el cliente con `"nuevo"`.
  - `finish`: el emisor deja solo el primero.
- [ ] **Step 2: Verificar en el ensayo:**
  - Tras `start`, un import que termina llega con dos firmas y `signatureValid true`.
  - Tras `finish`, llega con una firma y `signatureValid true`.
  - Después, `npm run test:int -- webhooks` pasa.

### Task 5: Revisión final

- [ ] Un revisor aparte (el modelo más capaz) revisa todo con el diseño, este plan y el Review Focus.
- [ ] Se arregla lo crítico y lo importante con TDD.
- [ ] Verificación: `dev.sh` y el pipeline con act en el ensayo.
- [ ] Se lleva al proyecto sin commit y se le presenta al usuario.

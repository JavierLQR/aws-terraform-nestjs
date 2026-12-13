# Paso 16: webhooks por cliente — plan de construcción

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** cada empresa registra su URL de webhook y recibe solo los avisos de sus imports,
firmados con su propio secreto.

**Architecture:** la suscripción de cada empresa (URL y secretos) vive en un parámetro
SecureString de SSM. La API la gestiona en `/webhook`; el relay pone el `clientId` en los eventos
de fin, y el mensajero busca la suscripción de esa empresa para entregar y firmar.

**Tech Stack:** NestJS 11 con class-validator, `@aws-sdk/client-ssm` (ya instalado), Terraform con
el proveedor AWS 6.74 sobre LocalStack.

**Spec:** `docs/design/2026-12-10-webhooks-por-cliente.md`

## Global Constraints

- Comentarios y mensajes en español; nombres de código en inglés. Sin librerías nuevas.
- Todo se ensaya en el LocalStack de ensayo (puerto 4567) con las guardas de puerto; nunca 4566.
- Commits del proyecto solo cuando el usuario lo pida: inglés, sin co-autor, cuerpo ≤ 100.
- Parámetro por empresa: `/csv-imports/<env>/webhooks/<clientId>`, SecureString, con JSON
  `{ "url": string, "secrets": [{ "value": "whsec_…", "expiresAt"?: ISO }] }`.
- Secreto: `whsec_` y 32 bytes al azar en base64 (el formato del paso 12). Rotar deja el anterior
  24 horas y guarda como mucho dos.
- URL: http o https, como mucho 2048 caracteres.
- El secreto solo sale en la respuesta que lo crea (201); nunca en `GET /webhook` ni en los logs.

## Review Focus

1. Un import de una empresa sin webhook: el mensajero no envía nada y no reintenta (no acaba en la
   DLQ). Prueba en la Tarea 2.
2. Un secreto anterior ya caducado: deja de firmar. Prueba unitaria en la Tarea 1.
3. `PUT /webhook` repetido: no cambia el secreto (la empresa no pierde su copia). Prueba en la
   Tarea 1.
4. Una URL que no es http(s) (`ftp://…`, `javascript:…`, texto suelto): 400. Prueba en la Tarea 1.
5. Una empresa no puede ver ni tocar el webhook de otra: todo sale del `clientId` del Guard, nunca
   de la petición. Prueba en la Tarea 1 (dos clientes, cada uno ve solo el suyo).

---

### Task 1: cada empresa gestiona su webhook

**Files:**
- Create: `app/src/webhooks/subscriptions.ts`, `app/src/webhooks/subscriptions.spec.ts`,
  `app/src/webhooks/webhook.controller.ts`, `app/test/webhook-api.int-spec.ts`
- Modify: `app/src/app.module.ts`, `infra/lambda.tf`, `infra/iam.tf`, `app/.env.development`

**Interfaces:**
- Produces (en `subscriptions.ts`):
  - `type Subscription = { url: string; secrets: { value: string; expiresAt?: string }[] }`
  - `getSubscription(clientId): Promise<Subscription | undefined>`,
    `saveSubscription(clientId, subscription): Promise<void>`,
    `deleteSubscription(clientId): Promise<void>` (sin error si no existía)
  - `newWebhookSecret(): string`, `activeSecrets(subscription, now: Date): string[]` (el más
    nuevo primero) y `rotate(subscription, now: Date): { subscription; secret }`
  - Variable de entorno `WEBHOOKS_PARAMETER_PREFIX` (`/csv-imports/<env>/webhooks/`).

- [ ] **Step 1: las pruebas**
  - `subscriptions.spec.ts`: `newWebhookSecret` tiene la forma `^whsec_[A-Za-z0-9+/]{43}=$`;
    `rotate` pone el nuevo primero y al anterior `expiresAt` = ahora + 24 h, y descarta los
    caducados; `activeSecrets` ignora el caducado.
  - `webhook-api.int-spec.ts` (app Nest local, como `imports.int-spec.ts`):
    - 'PUT /webhook la primera vez crea la suscripción y da el secreto una sola vez' (201
      `{ url, secret }`; `GET` → `{ url }` sin secreto).
    - 'PUT /webhook otra vez cambia la URL y conserva el secreto' (200 `{ url }`; el parámetro
      guarda el mismo secreto).
    - 'POST /webhook/secret rota: el nuevo primero y el anterior caduca en 24 horas'.
    - 'DELETE /webhook la borra, y repetirlo no falla' (204, 204, y `GET` → 404).
    - 'cada empresa ve solo su webhook' (dos clientes con URLs distintas).
    - 'PUT /webhook responde 400 con una URL que no es http(s)' (`it.each` con `ftp://x`,
      `javascript:alert(1)`, `no-es-url` y una de 2049 caracteres).
- [ ] **Step 2: ver que fallan** — `npx jest src/webhooks` y `npm run test:int --
  test/webhook-api.int-spec.ts`. Expected: FAIL (no existen el módulo ni la ruta).
- [ ] **Step 3: implementarlo** — parámetros con `PutParameter` (`Type: SecureString`,
  `Overwrite: true`), `GetParameter` (`WithDecryption`, `ParameterNotFound` → undefined) y
  `DeleteParameter` (`ParameterNotFound` → nada). Un DTO con `@IsUrl({ protocols: ['http',
  'https'], require_protocol: true, require_tld: false })` y `@MaxLength(2048)`. En Terraform, el
  prefijo en el entorno de la API y `ssm:GetParameter`, `ssm:PutParameter` y
  `ssm:DeleteParameter` solo sobre `parameter/csv-imports/<env>/webhooks/*`.
- [ ] **Step 4: desplegar y ver que pasa** — commit, `bash scripts/dev.sh`, y las mismas pruebas.

### Task 2: cada aviso va a la empresa dueña del import

**Files:**
- Modify: `app/src/imports/events.ts`, `app/src/imports/relay.ts`, `app/src/webhooks/sender.ts`,
  `app/src/webhooks/client.ts`
- Modify: `infra/webhooks.tf`, `infra/iam.tf`
- Create: `scripts/webhook-client.sh`; Delete: `scripts/rotate-webhook-secret.sh`
- Test: `app/src/imports/relay.spec.ts`, `app/src/webhooks/sender.spec.ts`,
  `app/test/webhooks.int-spec.ts`, `app/test/helpers.ts`

**Interfaces:**
- Consumes: `getSubscription` y `activeSecrets` de la Tarea 1.
- Produces: `ImportEvent` con `clientId?: string`; helper de pruebas
  `givenWebhook(clientId: string): Promise<string>` que registra el cliente de prueba como
  webhook de esa empresa y devuelve su secreto.

- [ ] **Step 1: las pruebas**
  - `relay.spec.ts`: los eventos de fin llevan el `clientId` del import.
  - `sender.spec.ts`: sin suscripción no llama a `fetch` y da el aviso por atendido; con
    suscripción, envía a su URL con una firma por secreto vigente.
  - `webhooks.int-spec.ts`: las cuatro pruebas del paso 12 registran el cliente de prueba para
    `tests` en `beforeAll` y siguen pasando; nueva: 'el aviso de una empresa sin webhook no se
    envía ni acaba en la DLQ'; nueva: 'tras rotar, el aviso lleva dos firmas y el cliente acepta'.
- [ ] **Step 2: ver que fallan** — `npx jest src` y `npm run test:int --
  test/webhooks.int-spec.ts`. Expected: FAIL.
- [ ] **Step 3: implementarlo** — el relay añade `clientId` a los dos eventos; el mensajero lee
  `detail.clientId` y la suscripción (sin ella, log 'Sin webhook' y entregado); el cliente de
  prueba comprueba la firma con el secreto más nuevo de la suscripción del `clientId` del cuerpo.
  En Terraform se borran `ephemeral "random_password"`, los dos parámetros del secreto común y
  `WEBHOOK_URL`; el mensajero y el cliente de prueba reciben el prefijo y `ssm:GetParameter` sobre
  esa ruta. `scripts/webhook-client.sh <env> <clave>` hace `PUT /webhook` con la URL del cliente
  de prueba (salida de Terraform) e imprime el secreto.
- [ ] **Step 4: todo en verde** — commit, `bash scripts/dev.sh`, `npm run test:int`, `npx jest`,
  `npx tsc --noEmit`, `npm run lint:check`, y a mano `scripts/webhook-client.sh` con una clave
  de prueba.

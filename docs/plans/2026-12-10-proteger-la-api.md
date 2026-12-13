# Paso 13: proteger la API — plan de construcción

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cada cliente llama a la API con su clave (`x-api-key`). API Gateway exige la clave y aplica un plan de uso; un autorizador Lambda decide en la puerta; un Guard de Nest comprueba la clave y marca cada import con su cliente.

**Architecture:**
- La lógica de "reconocer una clave" vive en `app/src/auth/api-keys.ts`: huella SHA-256 y búsqueda en la tabla única. La usan el Guard (`api-key.guard.ts`) y el autorizador (`authorizer.ts`).
- API Gateway exige la clave en `ANY /{proxy+}` y deja `OPTIONS` libre.
- Los clientes se crean con `scripts/api-client.sh`.

**Tech Stack:** NestJS (Guards, decoradores propios), API Gateway REST (API keys, usage plans, authorizer TOKEN), Terraform 1.14 + AWS provider 6.74, LocalStack 2026.11.1, Next.js 16.5.

**Spec:** `docs/design/2026-12-10-proteger-la-api.md`

## Global Constraints

- **La clave y su huella:**
  - Formato: `cli_` + base64url de 32 bytes al azar (47 caracteres). Header: `x-api-key`.
  - Huella: SHA-256 en hex.
  - Item: `PK = APIKEY#<huella>`, `SK = META`, `entity = ApiKey`, más `clientId`, `apiGatewayKeyId` y `createdAt`.
  - La clave entera no se guarda nunca, ni en la tabla ni en logs.
- **Respuestas:**
  - Guard: 401 con `Falta la clave de API (header x-api-key)` o con `La clave de API no es válida`.
  - API Gateway: 403 sin clave o con una desconocida, y 429 por encima del plan.
- **Plan de uso por entorno** (`imports-standard-<entorno>`): dev 5 peticiones/s, ráfaga 10, 10 000/día; prod 50/s, ráfaga 100, 100 000/día.
- **Autorizador:**
  - Tipo TOKEN, fuente `method.request.header.x-api-key`, caché de 60 s. Nombre: `imports-authorizer-<entorno>`.
  - Su política cubre toda la API (`…/<api>/<stage>/*`), porque la respuesta se guarda en caché.
  - Contexto: `clientId`.
- **API Gateway:** `ANY /{proxy+}` lleva `authorization = CUSTOM` y `api_key_required = true`. `OPTIONS /{proxy+}` lleva `NONE`, con integración a la Lambda de la API (Nest responde el CORS).
- **El import** guarda `clientId`. El contrato `ImportsStore` lo acepta como campo opcional en las tres implementaciones.
- **Trabajo:** sin commits; ensayo en el 4567 con las guardas; comentarios en español.

## Review Focus

1. **CORS:** la petición previa del navegador no puede necesitar clave, y `x-api-key` tiene que estar permitida.
2. **Caché del autorizador:** una política solo para el `methodArn` de la primera ruta bloquearía las demás mientras dure la caché.
3. **La clave no sale nunca:** ni la clave ni la huella deben aparecer en logs ni en respuestas, y la clave tampoco en el state.
4. **El orden en Nest:** el Guard corre después del parser. Un CSV sin clave da 401, y uno de más de 5 MB sigue dando 413 con CORS.
5. **Los scripts de clientes:** si `create` falla a medias, no deben quedar una clave en API Gateway sin su huella, ni al revés.

---

### Task 1: La libreta de claves, el Guard y el cliente de cada import

**Files:**
- Create: `app/src/auth/api-keys.ts`, `app/src/auth/api-keys.spec.ts`, `app/src/auth/api-key.guard.ts`, `app/src/auth/client-id.decorator.ts`
- Modify: `app/src/app.ts` (Guard global), `app/src/imports/table.ts` (`ENTITY.apiKey`, `apiKeyKey`), `app/src/imports/imports.controller.ts`, `app/src/imports/imports.service.ts`, `app/src/imports/imports.store.ts`, `app/test/stores/toolbox.store.ts`, `app/test/stores/electrodb.store.ts`, `app/test/helpers.ts` (`givenApiClient`), `app/test/imports.int-spec.ts`, `app/test/lambda.int-spec.ts`, `app/test/stores.int-spec.ts`

**Interfaces:**
- Produces:
  - `newApiKey(): string`
  - `hashApiKey(key: string): string`
  - `findClient(key: string | undefined): Promise<{ clientId: string } | undefined>`
  - `ApiKeyGuard`
  - `@ClientId()`
  - `givenApiClient(clientId?: string): Promise<string>`: crea la huella en la tabla y devuelve la clave.

- [ ] **Step 1: Escribir las pruebas que fallan:**
  - Unitarias:
    - `newApiKey da claves cli_ de 47 caracteres, distintas cada vez`.
    - `hashApiKey da la huella SHA-256 en hex, no la clave`, con un valor conocido.
  - Integración (imports):
    - `sin clave de API responde 401`.
    - `con una clave que no existe responde 401`.
    - `el import guarda el cliente que lo subió`: POST con la clave de `givenApiClient('acme')` y un GET que trae `clientId: 'acme'`.
  - Las pruebas de siempre mandan la clave, a través de un `apiFetch` que la añade.
  - Contrato: la prueba 1 crea con `clientId` y `get` lo devuelve, en las tres implementaciones.
- [ ] **Step 2: Ver que fallan.** Expected: FAIL (no existe `auth/api-keys`).
- [ ] **Step 3: Implementar.**
- [ ] **Step 4: Ver que pasan.** Run: `npm run test:int`, `npx jest`, lint y tsc. Expected: PASS.

### Task 2: La puerta y el vigilante (API Gateway, plan de uso y autorizador)

**Files:**
- Create: `app/src/auth/authorizer.ts`, `app/src/auth/authorizer.spec.ts`, `app/test/authorizer.int-spec.ts`, `infra/auth.tf`, `scripts/api-client.sh`, `scripts/try-authorizer.sh`
- Modify: `infra/api.tf`, `infra/iam.tf`, `app/src/lambda.ts`, `scripts/smoke.sh`, `app/.env.development` (`AUTHORIZER_FUNCTION`)

**Interfaces:**
- Consumes: `findClient` (Task 1).
- Produces:
  - `authorizerPolicy(client: { clientId: string } | undefined, methodArn: string): APIGatewayAuthorizerResult`
  - `apiKeyAuthorizer(event: APIGatewayTokenAuthorizerEvent): Promise<APIGatewayAuthorizerResult>`

- [ ] **Step 1: Escribir las pruebas que fallan:**
  - Unitarias:
    - `con un cliente conocido: Allow para toda la API y el cliente en el contexto`. El recurso es `arn:…:<api>/<stage>/*`.
    - `sin cliente: Deny`.
  - Integración (`authorizer.int-spec.ts`, contra el autorizador desplegado):
    - `una clave conocida pasa, con su cliente`.
    - `una clave desconocida no pasa`.
- [ ] **Step 2: Ver que fallan.**
- [ ] **Step 3: Implementar:**
  - Terraform: el autorizador y su rol, el permiso para API Gateway, el plan de uso, `ANY` con CUSTOM y clave, y `OPTIONS` libre.
  - Los dos scripts.
  - La prueba de humo con un cliente temporal y la comprobación del 403 sin clave.
- [ ] **Step 4: Ver que pasan y verificar a mano.**
  - `dev.sh`, con su prueba de humo, OK.
  - `npm run test:int` completo.
  - Una ráfaga con una clave da 429.
  - `try-authorizer.sh` enseña Allow y Deny.

### Task 3: La web pide y manda la clave

**Files:**
- Modify: `web/lib/api.ts`, `web/lib/api.test.ts`, `web/app/page.tsx`, `web/app/imports-list.tsx`

- [ ] **Step 1: Escribir las pruebas que fallan** (`api.test.ts`):
  - `cada llamada a la API manda la clave en x-api-key`.
  - Las de siempre, con la nueva forma de pasar la clave.
- [ ] **Step 2: Ver que fallan.**
- [ ] **Step 3: Implementar:**
  - Las funciones reciben `{ url, key }`.
  - La página pide la clave si no hay ninguna guardada en la pestaña, y deja cambiarla.
  - Un 401 o 403 se muestra como mensaje.
- [ ] **Step 4: Verificar.** Run: `npm test`, `npm run lint` y `npm run build`. Expected: PASS, más una comprobación en el navegador contra el ensayo.

### Task 4: Revisión final

- [ ] Un revisor aparte (el modelo más capaz).
- [ ] Arreglos con TDD.
- [ ] `dev.sh` y act en el ensayo, con prod desde cero.
- [ ] Se lleva al proyecto sin commit y se le explica al usuario.

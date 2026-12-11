# Paso 15: subir CSV grandes directo a S3 — plan de construcción

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** el cliente sube el CSV directo a S3 con un permiso firmado y temporal, y el import arranca
cuando S3 avisa de que llegó.

**Architecture:** `POST /imports/uploads` crea el import en `AWAITING_UPLOAD` y firma un POST de S3
con política. S3 avisa a la Lambda `arrivals`, que lo pasa a `PENDING`; el relay lo ve en el
stream y lo encola, y el worker sigue como siempre.

**Tech Stack:** NestJS 11, `@aws-sdk/s3-presigned-post` (nuevo, del SDK de AWS), Terraform con el
proveedor AWS 6.74 sobre LocalStack, Next.js en `web/`.

**Spec:** `docs/design/2026-12-10-subida-directa-s3.md`

## Global Constraints

- Comentarios y mensajes en español; nombres de código en inglés. La única dependencia nueva es
  `@aws-sdk/s3-presigned-post`, con la misma versión base que `@aws-sdk/client-s3`.
- Todo se ensaya en el LocalStack de ensayo (puerto 4567) con las guardas de puerto; nunca 4566.
- Commits del proyecto solo cuando el usuario lo pida: inglés, sin co-autor, cuerpo ≤ 100.
- Valores fijos: estado `AWAITING_UPLOAD`; archivo `uploads/<id>.csv`; `Content-Type: text/csv`;
  de 1 byte a 10 MB (`MAX_UPLOAD_BYTES = 10 * 1024 * 1024`); 15 minutos de validez; 201.
- El aislamiento del paso 14 se mantiene: el import en espera lleva su `clientId` y su
  `clientCreatedAt`.

## Review Focus

1. Un archivo que llega para un import que no espera nada (el de un `POST /imports` de siempre, o
   uno ya terminado): no lo toca ni lo procesa dos veces. Prueba en la Tarea 1.
2. Un archivo de más de 10 MB con el permiso: S3 responde 400 `EntityTooLarge` y el import sigue
   en espera. Prueba en la Tarea 2.
3. El permiso usado para otro nombre de archivo: S3 lo rechaza. Prueba en la Tarea 2.
4. La misma subida avisada dos veces (S3 puede repetir avisos): el import se procesa una vez.
   Prueba en la Tarea 1 (`markUploaded` la segunda vez devuelve false).
5. El navegador sube a otro origen (el bucket): sin CORS en el bucket fallaría solo en el
   navegador. Comprobación con navegador real en la Tarea 3.

---

### Task 1: el archivo que llega pone en marcha su import

**Files:**
- Create: `app/src/imports/arrivals.ts`, `app/src/imports/arrivals.spec.ts`
- Modify: `app/src/imports/imports.store.ts`, `app/test/stores/toolbox.store.ts`,
  `app/test/stores/electrodb.store.ts`, `app/src/imports/relay.ts`, `app/src/lambda.ts`
- Modify: `infra/lambda.tf`, `infra/iam.tf`, `infra/storage.tf`
- Test: `app/test/stores.int-spec.ts`, `app/src/imports/relay.spec.ts`, `app/test/imports.int-spec.ts`

**Interfaces:**
- Produces:
  - `ImportsStore.markUploaded(id: string): Promise<boolean>`: `AWAITING_UPLOAD` → `PENDING`;
    false si el import no estaba esperando o no existe (sin crearlo).
  - `importIdFromKey(key: string): string | undefined` y `fileArrived(event: S3Event):
    Promise<void>` en `arrivals.ts`; `lambda.ts` exporta `arrivals`.
  - Lambda `imports-arrivals-<env>`, handler `dist/lambda.arrivals`.

- [ ] **Step 1: las pruebas**
  - Batería: 'markUploaded pasa a PENDING solo un import que espera su archivo': true la primera
    vez y el estado queda `PENDING`; false la segunda; false con uno en `DONE` (sigue `DONE`);
    false con un id que no existe, y no lo crea.
  - `relay.spec.ts`: 'encola el import que pasa de AWAITING_UPLOAD a PENDING' (mismo mensaje
    `{ importId }`) y 'no encola un import que nace esperando su archivo'.
  - `arrivals.spec.ts`: `importIdFromKey('uploads/abc.csv')` → `'abc'`; `'reports/abc.json'` y
    `'uploads/abc.txt'` → `undefined`; la clave llega codificada como URL
    (`'uploads/a%2Bb.csv'` → `'a+b'`).
  - `imports.int-spec.ts`: 'un archivo que llega a uploads/ pone en marcha el import que lo
    esperaba': registro en `AWAITING_UPLOAD` del cliente `tests`, el archivo puesto en S3 con el
    SDK (como lo haría el cliente) → termina en `DONE` con sus conteos.
- [ ] **Step 2: ver que fallan** — `npx jest` y `npm run test:int -- test/stores.int-spec.ts
  test/imports.int-spec.ts`. Expected: FAIL (no existe `markUploaded`, el relay no encola, nadie
  escucha a S3).
- [ ] **Step 3: implementarlo**
  - Las tres implementaciones de `markUploaded`: una actualización condicional en una petición.
  - Relay: encola el import que *queda* en `PENDING`: recién creado así, o que venía de
    `AWAITING_UPLOAD`.
  - `fileArrived`: por cada registro, `importIdFromKey`; si da id, `markUploaded`, y anota en el
    log si lo puso en marcha o lo ignoró. Si DynamoDB falla, lanza: S3 reintenta.
  - Infra: la Lambda (mismo zip, 30 s, 256 MB), su rol (logs y `dynamodb:UpdateItem` en la
    tabla), `aws_lambda_permission` para `s3.amazonaws.com` con `source_arn` del bucket, y
    `aws_s3_bucket_notification` con `s3:ObjectCreated:*`, prefijo `uploads/` y sufijo `.csv`.
- [ ] **Step 4: desplegar y ver que pasa** — commit en el ensayo, `bash scripts/dev.sh`, y las
  mismas pruebas. Expected: todo pasa y la prueba de humo sigue verde.

### Task 2: la API entrega el permiso de subida

**Files:**
- Modify: `app/package.json`, `app/src/aws.ts`, `app/src/imports/imports.service.ts`,
  `app/src/imports/imports.controller.ts`, `app/src/imports/table.ts` (`IMPORT_STATUSES`)
- Modify: `infra/lambda.tf` (`UPLOADS_ENDPOINT` para la API), `infra/storage.tf` (CORS del bucket)
- Test: `app/test/imports.int-spec.ts`

**Interfaces:**
- Consumes: `markUploaded` y la Lambda `arrivals` de la Tarea 1.
- Produces: `POST /imports/uploads` → 201 `{ id, status: 'AWAITING_UPLOAD', upload: { url:
  string, fields: Record<string, string>, expiresAt: string } }`. `IMPORT_STATUSES` incluye
  `AWAITING_UPLOAD`.

- [ ] **Step 1: las pruebas** (con un helper que sube con el permiso: `FormData` con cada campo de
  `fields`, después `file`)
  - 'POST /imports/uploads crea el import en espera y da un permiso para subir su archivo': 201,
    la forma de arriba, el registro con `clientId: 'tests'`; subir con el permiso → 204; el
    import termina en `DONE`.
  - 'el permiso no deja subir un archivo de más de 10 MB': 10 MB + 1 byte → 400 con
    `EntityTooLarge`, y el import sigue en `AWAITING_UPLOAD`.
  - 'el permiso no sirve para otro archivo': el mismo permiso con otro `key` → S3 lo rechaza
    (4xx).
  - 'GET /imports?status=AWAITING_UPLOAD lista los que esperan su archivo'.
- [ ] **Step 2: ver que fallan** — `npm run test:int -- test/imports.int-spec.ts`. Expected: FAIL
  (404 en `POST /imports/uploads`, 400 por el estado).
- [ ] **Step 3: implementarlo** — `createPresignedPost` con `Conditions: [['content-length-range',
  1, MAX_UPLOAD_BYTES], ['eq', '$Content-Type', 'text/csv']]`, `Fields: { 'Content-Type':
  'text/csv' }` y `Expires: 900`, con un `S3Client` aparte que apunta a `UPLOADS_ENDPOINT` si
  está definido (en `aws.ts`). En Terraform, `UPLOADS_ENDPOINT = local.localstack` solo en la
  Lambda de la API, y `aws_s3_bucket_cors_configuration` con POST desde `*`.
- [ ] **Step 4: medir el máximo** — en el ensayo, subir por este camino un CSV de unos 9,5 MB y
  cronometrar hasta `DONE`. Expected: termina dentro de los 30 s del worker; si no, se baja
  `MAX_UPLOAD_BYTES` (Ruling en el ledger).
- [ ] **Step 5: todo en verde** — commit, `bash scripts/dev.sh`, `npm run test:int`, `npx jest`,
  `npx tsc --noEmit`, `npm run lint:check`.

### Task 3: la web sube directo y la prueba de humo lo comprueba

**Files:**
- Modify: `web/lib/api.ts`, `web/lib/api.test.ts`, `web/app/page.tsx`, `web/app/imports-list.tsx`
- Modify: `scripts/smoke.sh`

**Interfaces:**
- Consumes: la respuesta de `POST /imports/uploads` de la Tarea 2.
- Produces: `startUpload(api: Api): Promise<Upload>` y `uploadFile(upload: Upload["upload"], file:
  Blob): Promise<void>` en `web/lib/api.ts`. Se borran `createImport` y `newIdempotencyKey`, que
  la web deja de usar.

- [ ] **Step 1: las pruebas** (en `api.test.ts`, con el `fetch` simulado como las demás)
  - 'startUpload pide el permiso con la clave'.
  - 'uploadFile manda los campos y después el archivo, sin la clave de API'.
  - 'uploadFile rechaza un archivo de más de 10 MB sin subir nada'.
  - 'uploadFile explica un rechazo de S3' (400 con `EntityTooLarge` en el XML).
- [ ] **Step 2: ver que fallan** — `npm test` en `web/`. Expected: FAIL.
- [ ] **Step 3: implementarlo** — la página usa `startUpload`, `uploadFile` y `waitUntilFinished`.
  `AWAITING_UPLOAD` entra en `ImportStatus` y en los filtros. La prueba de humo sube también por
  el camino directo (los campos con `--form-string`) y espera `DONE`.
- [ ] **Step 4: todo en verde** — `npm test`, `npm run lint` y `npm run build` en `web/`; commit y
  `bash scripts/dev.sh` (la prueba de humo nueva pasa); y en un navegador real (playwright-core
  con Chromium) la web sube un CSV y llega a `DONE`.

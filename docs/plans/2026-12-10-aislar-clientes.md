# Paso 14: que cada cliente vea solo lo suyo — plan de construcción

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** cada cliente lista, lee y reintenta solo sus propios imports.

**Architecture:** los índices de lista siguen partidos por estado y por tipo, pero ordenan por
`clientCreatedAt = "<clientId>#<createdAt>"`, y la lista pide "empieza por `<clientId>#`". El
servicio compara el dueño en el detalle y en las filas rechazadas, y la Idempotency-Key se guarda
con el cliente delante.

**Tech Stack:** NestJS 11, nuestro mini-SDK (`app/src/dynamo.ts`), DynamoDB-Toolbox y ElectroDB
(solo en pruebas), Terraform con el proveedor AWS 6.74 sobre LocalStack.

**Spec:** `docs/design/2026-12-10-aislar-clientes.md`

## Global Constraints

- Comentarios y mensajes en español; nombres de código en inglés. Sin librerías nuevas.
- Todo se ensaya en el LocalStack de ensayo (puerto 4567) con las guardas de puerto; nunca 4566.
- Commits del proyecto solo cuando el usuario lo pida: inglés, sin co-autor, cuerpo ≤ 100.
- Un `clientId` cumple `^[a-z0-9-]{1,40}$` (lo valida `scripts/api-client.sh`): nunca lleva `#`.
- Índices: `by-client-status` (HASH `status`, RANGE `clientCreatedAt`) y `by-client-date` (HASH
  `entity`, RANGE `clientCreatedAt`), proyección ALL. Se borran `by-status` y `by-date`.
- Lo ajeno responde 404 con el mismo mensaje que lo que no existe: `No existe el import <id>`.

## Review Focus

1. Un cliente cuyo nombre empieza como el de otro (`acme` y `acme-sur`): la lista de `acme` no
   trae los de `acme-sur`. Prueba en la Tarea 1.
2. Un cursor de la lista de otro cliente, con el mismo estado: 400, nunca la página del otro.
   Prueba en la Tarea 1.
3. Un import sin dueño (anterior al paso 13) pedido por id: 404 para todos. Prueba en la Tarea 2.
4. Las filas rechazadas de un import ajeno: 404 aunque el import tenga filas. Prueba en la Tarea 2.
5. La misma Idempotency-Key en dos clientes con archivos distintos: dos imports, sin 422. Prueba
   en la Tarea 2.

---

### Task 1: la tabla y el contrato separan por cliente

**Files:**
- Modify: `infra/storage.tf` (atributo y los dos índices)
- Modify: `app/src/imports/table.ts` (`INDEX`, `importItem`, `importsQuery`, `decodeImportsCursor`)
- Modify: `app/src/imports/imports.store.ts` (contrato e implementación con el mini-SDK)
- Modify: `app/test/stores/toolbox.store.ts`, `app/test/stores/electrodb.store.ts`
- Modify: `app/test/helpers.ts`
- Test: `app/test/stores.int-spec.ts`

**Interfaces:**
- Produces:
  - `INDEX = { byClientStatus: 'by-client-status', byClientDate: 'by-client-date' }`
  - `importItem(id, fields)` añade `clientCreatedAt: "<clientId>#<createdAt>"` cuando `fields`
    trae los dos como texto; si falta alguno, no lo añade (el import no sale en las listas).
  - `importsQuery(clientId: string, status?: string)` → `{ index, partition, sortBeginsWith:
    ['clientCreatedAt', '<clientId>#'] }`
  - `decodeImportsCursor(cursor: string, clientId: string, status?: string)` → la clave de
    inicio, o `undefined` si el cursor no es de esa lista o su `clientCreatedAt` no empieza por
    `<clientId>#`.
  - `ImportsStore.create(item: { id; status; createdAt; clientId: string })` (ahora obligatorio)
    y `ImportsStore.list(options: { clientId: string; status?; limit; cursor? })`.
  - En `helpers.ts`: `newClientId(): string` (`c-` y 8 caracteres hex),
    `givenImportRecord(status = 'PROCESSING', id = newImportId(), clientId: string | null =
    'tests')` (con `null`, sin dueño) y `givenListedImport(status, createdAt, clientId = 'tests')`.

- [ ] **Step 1: la batería, con un cliente propio por prueba**

En `stores.int-spec.ts`, cada prueba crea `const client = newClientId()`, todo `create` lleva
`clientId` y todo `list` lleva `clientId: client`. Con un cliente propio, las listas son exactas:
'list sin estado' pasa a `expect(ids(page)).toEqual([processing, failed, done])`.
'create guarda un import nuevo…' añade a lo que espera de `getImport(id)`
`clientCreatedAt: \`acme#${createdAt}\``, y `store.get(id)` sigue sin ese campo. Dos pruebas nuevas:

```ts
it('list solo trae los imports de ese cliente, aunque otro empiece por el mismo nombre', async () => {
  const client = newClientId();
  const neighbour = `${client}-sur`;
  const [t1, t2] = futureDates(2);
  const [mine, theirs] = [newImportId(), newImportId()];
  await store.create({ id: mine, status: 'FAILED', createdAt: t1, clientId: client });
  await store.create({ id: theirs, status: 'FAILED', createdAt: t2, clientId: neighbour });
  // Primero se espera a que el del vecino esté en el índice: así su ausencia significa algo.
  await listUntil(store, { clientId: neighbour, limit: 10 }, (p) => ids(p).includes(theirs));

  expect(ids(await store.list({ clientId: client, status: 'FAILED', limit: 10 }))).toEqual([mine]);
  expect(ids(await store.list({ clientId: client, limit: 10 }))).toEqual([mine]);
});

it('list rechaza un cursor de la lista de otro cliente', async () => {
  // Dos FAILED de un cliente; su cursor de la primera página no vale para otro cliente.
  // expect(store.list({ clientId: other, status: 'FAILED', limit: 1, cursor }))
  //   .rejects.toBeInstanceOf(InvalidCursorError)
});
```

- [ ] **Step 2: ver que falla**

Run (en el ensayo): `npm run test:int -- test/stores.int-spec.ts`
Expected: FAIL, porque `list` aún no conoce `clientId` (error de tipos o listas mezcladas).

- [ ] **Step 3: implementarlo**

- `table.ts` según Interfaces. `importsQuery` reutiliza `sortBeginsWith`, que `queryPage` ya
  entiende.
- `imports.store.ts`: `list` pasa `clientId` a `importsQuery` y a `decodeImportsCursor`. `create`
  ya usa `importItem`, así que `clientCreatedAt` sale solo.
- Toolbox: `clientCreatedAt` oculto y enlazado (`link`) a `clientId` y `createdAt`; los dos
  índices con esa RANGE; la consulta con `range: { beginsWith: '<clientId>#' }`.
- ElectroDB: `clientCreatedAt` como atributo oculto calculado (`watch` sobre `clientId` y
  `createdAt`) y los índices con `sk: { field: 'clientCreatedAt', composite: ['clientCreatedAt'] }`,
  como hoy con `createdAt`, para que cambiar el estado no le pida más atributos. La consulta usa
  `.begins({ clientCreatedAt: '<clientId>#' })`.
- `storage.tf`: el atributo `clientCreatedAt` sustituye a `createdAt` en las definiciones (solo se
  declaran las claves de algún índice) y los dos índices nuevos sustituyen a los viejos. El
  comentario explica por qué llevan otro nombre.
- `helpers.ts` según Interfaces.

- [ ] **Step 4: desplegar y ver que pasa**

Run: commit en el ensayo, `bash scripts/dev.sh`, y `npm run test:int -- test/stores.int-spec.ts`
Expected: el apply cambia la tabla sin reemplazarla, la prueba de humo pasa, y la batería pasa con
las tres implementaciones.

- [ ] **Step 5: el resto en verde**

Run: `npx jest && npx tsc --noEmit && npm run lint:check`
Expected: todo pasa (37 pruebas unitarias).

### Task 2: la API solo da lo del cliente que pregunta

**Files:**
- Modify: `app/src/imports/imports.service.ts`, `app/src/imports/imports.controller.ts`
- Test: `app/test/imports.int-spec.ts`

**Interfaces:**
- Consumes: `ImportsStore.list({ clientId, … })` y los helpers de la Tarea 1.
- Produces: `ImportsService.get(id, clientId)`, `listImports(clientId, status, limit, cursor?)`,
  `listRejected(id, clientId, limit, cursor?)`. La Idempotency-Key se guarda como
  `<clientId>#<clave>`.

- [ ] **Step 1: las pruebas**

En `imports.int-spec.ts`, una función `fetchAs(key, url, init?)` para llamar como otro cliente
(`apiFetch` pasa a usarla con `apiKey`). Las Idempotency-Key se anotan para limpiar tal como se
guardan: `trackIdempotencyKey(\`tests#${key}\`)`. Pruebas nuevas:

- 'un import subido sale en la lista de su cliente y no en la de otro': POST como `tests`;
  `listUntil` hasta que sale en la lista de `tests`; la de otro cliente
  (`givenApiClient(newClientId())`) no lo trae.
- 'GET /imports/:id de otro cliente responde 404, igual que si no existiera': import de
  `otro-cliente` → 404 con `message: \`No existe el import ${id}\``.
- 'GET /imports/:id de un import sin dueño responde 404': `givenImportRecord('DONE',
  newImportId(), null)` → 404.
- 'GET /imports/:id/rejected de otro cliente responde 404': import ajeno con filas → 404.
- 'la misma Idempotency-Key en dos clientes crea dos imports distintos': la misma clave y
  archivos distintos → los dos 202, ids distintos.

- [ ] **Step 2: ver que fallan**

Run: `npm run test:int -- test/imports.int-spec.ts`
Expected: FAIL (el otro cliente ve el import, 200 en vez de 404, el mismo id o 422 entre clientes).

- [ ] **Step 3: implementarlo**

El controlador pasa `@ClientId()` a `get`, `list` y `rejected`. En el servicio, `get` lanza el
mismo `NotFoundException` si no existe o si `item.clientId !== clientId`, y `listRejected` lo
reutiliza. `create` reserva la clave como `<clientId>#<clave>`.

- [ ] **Step 4: todo en verde**

Run: commit en el ensayo, `bash scripts/dev.sh`, `npm run test:int`, `npx jest`, `npx tsc
--noEmit`, `npm run lint:check`
Expected: todo pasa, también `lambda.int-spec.ts` y `authorizer.int-spec.ts`.

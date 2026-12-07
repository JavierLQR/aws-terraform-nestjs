# Pasos 11c y 11d: mini-SDK propio, DynamoDB-Toolbox y ElectroDB — plan de construcción

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Las operaciones de la app sobre la tabla de imports, implementadas con un mini-SDK propio, con DynamoDB-Toolbox y con ElectroDB, y verificadas por una sola batería de pruebas.

**Architecture:**
- `app/src/dynamo.ts` es el mini-SDK: 5 funciones sobre el DocumentClient, para cualquier tabla.
- `app/src/imports/imports.store.ts` define el contrato `ImportsStore` y lo implementa con el mini-SDK. Esta es la implementación que usan el servicio y el worker.
- `app/test/stores/` implementa el mismo contrato con DynamoDB-Toolbox y con ElectroDB.
- `app/test/stores.int-spec.ts` corre las mismas pruebas contra las tres.

**Tech Stack:** NestJS, AWS SDK v3 (DocumentClient), DynamoDB-Toolbox 2.11, ElectroDB 3.9, Jest contra LocalStack 2026.11.1.

**Spec:** `docs/design/2026-12-06-mini-sdk-y-librerias.md`

## Global Constraints

- **Forma de los items:** las tres guardan la forma de hoy.
  - Import: `PK = IMPORT#<id>`, `SK = META`, `entity = Import`, `id`, `status`, `createdAt` y el resto de campos.
  - RejectedRow: `PK = IMPORT#<id>`, `SK = REJECTED#<línea con 6 cifras>`, `entity = RejectedRow`, `line`, `raw`, `reason`.
  - Solo se admiten atributos de más si una librería los exige, y se anotan.
- **Errores:** un cursor que no es de esa lista lanza `InvalidCursorError`, en las tres. La API responde 400 como hoy.
- **Dependencias:** `dynamodb-toolbox` y `electrodb` van en devDependencies, y nada en `app/src/` las importa. `@aws-sdk/util-dynamodb` pasa a dependencies (convierte el `ALL_OLD`, y Toolbox lo pide como peer).
- **Pruebas:** no crean imports en PENDING, y esperan a que los índices se pongan al día.
- **Ensayo:** todo en el LocalStack de ensayo (4567) con las guardas de puerto. Sin commits en el proyecto hasta que el usuario lo pida. Comentarios en español.

## Review Focus

1. **Palabras reservadas:** el mini-SDK debe usar alias para todo nombre de atributo en cualquier expresión, no solo para `status`.
2. **Forma de los items:** una librería que la cambie sin avisar (claves en minúsculas, sin `id` o sin `entity`, atributos propios) rompería los índices o la lectura cruzada. La batería lee el item crudo; el revisor mira la configuración de cada una.
3. **Cursores:** un cursor inventado o de otra lista que llegue tal cual a DynamoDB a través de una librería daría 500 en vez de 400.
4. **El zip de la Lambda:** un import de una librería en `app/src/` rompería la Lambda en ejecución, porque son devDependencies.
5. **Comportamiento de la app tras el refactor:**
   - La idempotencia sigue leyendo el `ALL_OLD`, ahora ya convertido.
   - `claim` distingue "no existe" de "ya terminó".
   - `update` nunca crea un import que no existe.

---

### Task 1: El mini-SDK, el contrato y la implementación propia

**Files:**
- Create: `app/src/dynamo.ts`, `app/src/imports/imports.store.ts`, `app/test/stores.int-spec.ts`
- Modify: `app/src/imports/imports.service.ts`, `app/src/imports/import.processor.ts`, `app/src/imports/table.ts` (si hace falta), `app/test/helpers.ts` (gana `futureDates`), `app/test/imports.int-spec.ts` (usa la de helpers), `app/package.json`

**Interfaces:**
- Produces, en `app/src/dynamo.ts`:
  - `dynamoTable(tableName: string, keyNames: readonly string[])`. `keyNames[0]` es la clave de partición. Devuelve:
    - `get(key)` → `Promise<Item | undefined>`
    - `put(item)` → `Promise<void>`
    - `putNew(item)` → `Promise<Item | undefined>`: `undefined` si lo guardó; si no, el item que ya había, convertido.
    - `update(key, fields, onlyIf?: Record<string, readonly unknown[]>)` → `Promise<{ updated: true } | { updated: false; current?: Item }>`. Exige siempre que el item exista; `current` falta si no existía.
    - `queryPage({ index?, partition: [name, value], sortBeginsWith?: [name, prefix], newestFirst?, limit, startKey? })` → `Promise<{ items: Item[]; lastKey?: Key }>`.
- Produces, en `app/src/imports/imports.store.ts`:
  - `type ImportRecord = { id: string; status: string; createdAt?: string; total?: number; imported?: number; rejected?: number; error?: string }`
  - `type Page<T> = { items: T[]; nextCursor?: string }`
  - `type ImportsStore = {...}`, con estas operaciones:
    - `create({ id, status, createdAt })` → `Promise<{ created: true } | { created: false; status: string }>`
    - `get(id)` → `Promise<ImportRecord | undefined>`
    - `list({ status?, limit, cursor? })` → `Promise<Page<ImportRecord>>`
    - `claim(id)` → `Promise<boolean>`; lanza error si el import no existe.
    - `update(id, fields)` → `Promise<void>`; lanza error si el import no existe.
    - `addRejectedRow(id, row: RejectedRow)` → `Promise<void>`
    - `listRejected(id, { limit, cursor? })` → `Promise<Page<RejectedRow>>`
  - `class InvalidCursorError extends Error`
  - `const importsStore: ImportsStore`: la implementación con el mini-SDK.
- Produces, en `app/test/stores.int-spec.ts`: `const STORES: [string, ImportsStore][]`, que las tareas 2 y 3 amplían.

- [ ] **Step 1: Escribir la batería**, `describe.each(STORES)('%s', …)`, con `STORES = [['nuestro mini-SDK', importsStore]]`. Las fechas salen de `futureDates`, y cada import se anota para limpiarlo.
  1. `create guarda un import nuevo con la forma de siempre, y get lo devuelve sin claves internas`
     - `create({ id, status: 'DONE', createdAt })` → `{ created: true }`.
     - `get(id)` es exactamente `{ id, status: 'DONE', createdAt }`.
     - El item crudo cumple `toMatchObject({ PK: 'IMPORT#'+id, SK: 'META', entity: 'Import', id, status: 'DONE', createdAt })`.
  2. `create con un id que ya existe no lo pisa y devuelve el estado que tiene`
     - Con un DONE ya guardado, `create(... 'FAILED')` → `{ created: false, status: 'DONE' }`, y `get` sigue en DONE.
  3. `get lee un import guardado por otra implementación, y devuelve undefined si no existe`
     - Con `givenListedImport('FAILED', t)`, `get` es exactamente `{ id, status: 'FAILED', createdAt: t }`.
     - Con un id nuevo → `undefined`.
  4. `list por estado: del más nuevo al más viejo, por páginas`
     - Tres FAILED con t1 < t2 < t3, creados con `create`.
     - `list({ status: 'FAILED', limit: 2 })` (sondeando hasta que salga t3) → ids `[t3, t2]` y un `nextCursor`.
     - Con ese cursor, el primero es t1.
  5. `list sin estado devuelve todos los estados, del más nuevo al más viejo`
     - DONE t1, FAILED t2 y PROCESSING t3.
     - Con `limit: 100`, filtrando estos tres ids, el orden es `[t3, t2, t1]`.
  6. `list rechaza un cursor de otra lista`
     - El cursor de una página FAILED (`limit: 1`, dos FAILED) usado con `status: 'DONE'` → `InvalidCursorError`.
     - `cursor: 'basura'` sin estado → `InvalidCursorError`.
  7. `claim deja el import en PROCESSING; con el import terminado devuelve false; sin import, lanza error`
     - Uno en PROCESSING → `true`, y sigue en PROCESSING.
     - Tras `update(id, { status: 'DONE' })` → `false`.
     - Con un id nuevo → rechaza, y el item crudo es `undefined`.
  8. `update cambia los campos; con un import que no existe lanza error y no crea nada`
     - `update(id, { status: 'DONE', total: 3, imported: 2, rejected: 1 })`, y `get` lo devuelve exacto, con `createdAt`.
     - Con un id nuevo → rechaza, y el item crudo es `undefined`.
  9. `addRejectedRow guarda cada fila con la forma de siempre, y listRejected las da en orden de línea, por páginas`
     - Filas 12, 3 y 7, en ese orden.
     - El item crudo `{ PK: 'IMPORT#'+id, SK: 'REJECTED#000003' }` existe y tiene `entity: 'RejectedRow'`.
     - `limit: 2` → líneas `[3, 7]` y un cursor; con el cursor → `[12]`, sin cursor.
     - Los items son exactamente `{ line, raw, reason }`.
  10. `listRejected lee filas guardadas por otra implementación, y rechaza un cursor de otro import`
      - Con `givenRejectedRows`, `listRejected` devuelve esas filas exactas.
      - El cursor de un import usado con otro → `InvalidCursorError`.
- [ ] **Step 2: Ver que falla.** Run: `cd app && npm run test:int -- stores` contra el ensayo. Expected: FAIL (no existe `imports.store`).
- [ ] **Step 3: Implementar** `dynamo.ts` e `imports.store.ts`. Las expresiones siempre van con alias. `putNew` y `update` piden `ReturnValuesOnConditionCheckFailure: 'ALL_OLD'` y lo convierten con `unmarshall`.
- [ ] **Step 4: Ver que pasa** la batería (10/10).
- [ ] **Step 5: Pasar la app al contrato.**
  - El servicio usa `importsStore`; `InvalidCursorError` → 400 con los mensajes de hoy.
  - La idempotencia usa `dynamoTable(IDEMPOTENCY_TABLE, ['idempotencyKey']).putNew`.
  - El worker usa `importsStore` para claim, update y filas rechazadas, y `dynamoTable(PRODUCTS_TABLE, ['sku']).put` para los productos.
- [ ] **Step 6: Verificar.** Run: `npm run test:int`, `npx jest`, `npm run lint:check` y `npx tsc --noEmit -p tsconfig.json`. Expected: todo PASS (las 35 de antes más las 10 nuevas).

### Task 2: La implementación con DynamoDB-Toolbox

**Files:**
- Create: `app/test/stores/toolbox.store.ts`
- Modify: `app/test/stores.int-spec.ts` (STORES), `app/package.json` (devDependency `dynamodb-toolbox`)

**Interfaces:**
- Consumes: `ImportsStore`, `InvalidCursorError`, `Page`, `ImportRecord` y `RejectedRow` (Task 1), más `encodeCursor` y los `decode*Cursor` de `table.ts`.
- Produces: `toolboxStore: ImportsStore`.

- [ ] **Step 1:** Añadir `['DynamoDB-Toolbox', toolboxStore]` a STORES.
- [ ] **Step 2: Ver que falla.** Run: `npm run test:int -- stores`. Expected: FAIL (no existe `toolbox.store`).
- [ ] **Step 3: Implementar** con `Table` y dos `Entity` (`Import` y `RejectedRow`).
  - En la tabla, `entityAttributeSavedAs: 'entity'` y los índices `by-status` y `by-date`; en las entidades, `timestamps: false`.
  - Claves con `computeKey` o enlaces.
  - Condiciones de Toolbox con `returnValuesOnConditionFalse: 'ALL_OLD'`.
  - Consultas con `QueryCommand`.
- [ ] **Step 4: Ver que pasa.** Run: `npm run test:int`, más lint y tsc. Expected: la batería 20/20 y el resto como en la Task 1.

### Task 3: La implementación con ElectroDB

**Files:**
- Create: `app/test/stores/electrodb.store.ts`
- Modify: `app/test/stores.int-spec.ts` (STORES), `app/package.json` (devDependency `electrodb`)

**Interfaces:**
- Consumes: lo mismo que la Task 2.
- Produces: `electroStore: ImportsStore`.

- [ ] **Step 1:** Añadir `['ElectroDB', electroStore]` a STORES.
- [ ] **Step 2: Ver que falla.** Expected: FAIL (no existe `electrodb.store`).
- [ ] **Step 3: Implementar** con dos `Entity`.
  - **Claves:** `template` para PK y SK, `casing: 'none'`, y `padding` de 6 ceros para `line`.
  - **Índices:** atributos como índices para `by-status` (`status`/`createdAt`) y `by-date` (`entity`/`createdAt`).
  - **Datos de otras implementaciones:** `ignoreOwnership` para leerlos.
  - **Cursor:** se valida antes de dárselo a ElectroDB.
- [ ] **Step 4: Ver que pasa.** Run: `npm run test:int`, más lint y tsc. Expected: la batería 30/30 y el resto como antes.
- [ ] **Step 5: Comprobar el zip.** Run: `npm run build:lambda` y listar `function.zip`. Expected: ni `dynamodb-toolbox` ni `electrodb` dentro; `@aws-sdk/util-dynamodb` sí.

### Task 4: Revisión final

- [ ] Un revisor aparte (el modelo más capaz) revisa todo el cambio con el diseño, este plan y el Review Focus.
- [ ] Se arregla lo crítico y lo importante con TDD.
- [ ] Verificación: `dev.sh` y el pipeline con act en el ensayo.
- [ ] Se lleva al proyecto sin commit y se le presenta al usuario, con una comparación lado a lado de las tres.

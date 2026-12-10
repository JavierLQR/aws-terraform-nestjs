# Paso 11b: imports por estado y "Todos" — plan de construcción

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Listar imports del más nuevo al más viejo, todos o por estado, con dos GSI, un endpoint `GET /imports` y una lista en la página.

**Architecture:** La tabla única gana dos índices: `by-status` (`status` + `createdAt`) y `by-date` (`entity` + `createdAt`). `GET /imports` consulta uno u otro según venga `status`, del más nuevo al más viejo, con cursor. La página muestra la lista con un selector y "Cargar más".

**Tech Stack:** Terraform (provider AWS 6.74) contra LocalStack 2026.11.1, NestJS, AWS SDK v3 (DocumentClient), Next.js 16.5 y el runner de pruebas de Node 24.

**Spec:** `docs/design/2026-12-06-imports-por-estado.md`

## Global Constraints

- Nombres de índices: `by-status` (partición `status`, orden `createdAt`) y `by-date` (partición `entity`, orden `createdAt`), los dos con proyección `ALL`. Solo `app/src/imports/table.ts` conoce esos nombres y las claves.
- `GET /imports`: `status` opcional (PENDING, PROCESSING, DONE o FAILED, exacto; si no, 400). `limit` de 1 a 100, 20 por defecto (si no, 400). `cursor` válido solo para la misma consulta (si no, 400). Del más nuevo al más viejo. Respuesta `{ items, nextCursor? }`, sin claves internas.
- Página: el selector (Todos por defecto, PENDING, PROCESSING, DONE, FAILED), 20 por página, "Cargar más", clic en un import para ver su detalle, y la lista se recarga al terminar un import.
- IAM: la API puede hacer `Query` sobre `<tabla>/index/*`.
- Las pruebas no crean imports en PENDING en la tabla (el cartero los procesaría) y esperan a que los índices se pongan al día.
- Sin commits hasta que el usuario lo pida. Ensayo en el LocalStack de ensayo (4567), con las guardas de puerto. Comentarios en español.

## Review Focus

1. Un import recién creado tarda un instante en salir en la lista (lectura eventual): la lista se recarga al terminar el import, así que al usuario ya le sale. Lo fija la verificación de la Tarea 3 en el navegador.
2. Cambiar el filtro después de "Cargar más": el cursor del filtro anterior no vale (400). La página tiene que olvidar el cursor al cambiar de filtro. Lo fija la prueba del cursor cruzado (Tarea 2) y la verificación de la Tarea 3.
3. Un estado en minúsculas (`failed`) responde 400 con un mensaje claro, no una lista vacía. Lo fija la prueba de los 400 (Tarea 2).
4. Una lista vacía muestra "No hay imports" en vez de una tabla vacía. Lo fija la verificación de la Tarea 3.
5. Los imports sin `createdAt` (los fixtures de los tests) no aparecen en las listas: es lo esperado de un índice disperso. Los que crea la API llevan `createdAt` desde la Fase 2, así que los anteriores a este paso sí aparecen. Lo documenta la Tarea 1.

---

### Task 1: Los dos índices y el permiso

**Files:**
- Modify: `infra/storage.tf` (tabla `imports`), `infra/iam.tf` (política de la API)

**Interfaces:**
- Produces: los índices `by-status` y `by-date` en `csv-imports-<entorno>`.

- [ ] **Step 1:** En `aws_dynamodb_table.imports`, declarar los atributos `status`, `createdAt` y `entity` (tipo `S`) y los dos `global_secondary_index`. El comentario debe explicar que son dispersos, que se construyen en caliente y el `ponytail:` de las particiones calientes.
- [ ] **Step 2:** En la política de la API, el `Query` también sobre `"${aws_dynamodb_table.imports.arn}/index/*"`.
- [ ] **Step 3: Verificar.** Run: `terraform -chdir=infra fmt -check && terraform -chdir=infra validate`. En el ensayo, el plan dice que la tabla **se actualiza en el sitio** (no se reemplaza), y tras el apply `aws dynamodb describe-table` muestra los dos índices `ACTIVE`.

### Task 2: `GET /imports`

**Files:**
- Modify: `app/src/imports/table.ts`, `app/src/imports/imports.service.ts`, `app/src/imports/imports.controller.ts`, `app/test/helpers.ts`
- Test: `app/test/imports.int-spec.ts`

**Interfaces:**
- Consumes: los índices de la Tarea 1.
- Produces:
  - En `table.ts`: `INDEX = { byStatus: 'by-status', byDate: 'by-date' }`, `IMPORT_STATUSES = ['PENDING', 'PROCESSING', 'DONE', 'FAILED']` y `decodeImportsCursor(cursor: string, status?: string)`. Esta última devuelve la clave de inicio (PK, SK, `createdAt` y `status` o `entity`) solo si el cursor es de esa consulta; si no, `undefined`.
  - En el servicio: `listImports(status: string | undefined, limit: number, cursor?: string): Promise<{ items: Record<string, unknown>[]; nextCursor?: string }>`.
  - `GET /imports?status&limit&cursor`. La validación de `limit` pasa a una función del controlador que comparten este endpoint (20 por defecto) y el de rechazadas (50 por defecto).
  - En los helpers: `givenListedImport(status: string, createdAt: string): Promise<string>`, que guarda un import con ese estado y esa fecha (y lo apunta para limpiarlo).

- [ ] **Step 1: Escribir las pruebas que fallan.** Usan fechas de 2099, distintas en cada ejecución, para que estos imports sean los más nuevos, y esperan (sondeando hasta unos 10 s) a que el índice los devuelva:
  - `GET /imports?status=FAILED devuelve los de ese estado, del más nuevo al más viejo, por páginas`: tres FAILED con t1 < t2 < t3. Con `limit=2` llegan t3 y t2 más un `nextCursor`; con ese cursor, el primero es t1. El mismo cursor con `status=DONE` responde 400.
  - `GET /imports sin status devuelve todos los estados, del más nuevo al más viejo`: uno DONE, uno FAILED y uno PROCESSING con fechas crecientes. Con `limit=100`, entre los items aparecen los tres en orden de fecha descendente.
  - `GET /imports responde 400 con %s` (it.each): `status=RARO`, `status=failed`, `limit=0` y `cursor=basura`.
- [ ] **Step 2: Ver que fallan.** Run: `cd app && npm run test:int -- -t 'GET /imports'` contra el ensayo. Expected: FAIL (no existe la ruta `GET /imports`).
- [ ] **Step 3: Implementar.** El servicio hace un `Query` al índice que toca (`#status = :valor` o `entity = :valor`), con `ScanIndexForward: false`, `Limit` y `ExclusiveStartKey`, y devuelve los items sin claves internas.
- [ ] **Step 4: Ver que pasan.** Run: las pruebas de integración completas contra el ensayo, más `npm run lint:check`, `npx tsc --noEmit -p tsconfig.json` y `npx jest`. Expected: todo PASS.

### Task 3: La lista en la página

**Files:**
- Modify: `web/lib/api.ts`, `web/app/page.tsx`, `web/app/globals.css`
- Create: `web/app/imports-list.tsx`
- Test: `web/lib/api.test.ts`

**Interfaces:**
- Consumes: `GET /imports` (Tarea 2).
- Produces:
  - `ImportView` gana `createdAt?: string`, y hay un tipo nuevo `ImportPage = { items: ImportView[]; nextCursor?: string }`.
  - `listImports(apiUrl: string, options?: { status?: ImportStatus; limit?: number; cursor?: string }): Promise<ImportPage>`.
  - El componente `ImportsList({ apiUrl, refreshKey, onSelect })`.

- [ ] **Step 1: Escribir las pruebas que fallan** en `api.test.ts`:
  - `listImports pide la página del estado con limit y cursor`: llama a `http://api/imports?status=FAILED&limit=20&cursor=c1` y devuelve el cuerpo.
  - `listImports sin estado pide todos`: llama a `http://api/imports?limit=20`.
- [ ] **Step 2: Ver que fallan.** Run: `cd web && npm test`. Expected: FAIL (no existe `listImports`).
- [ ] **Step 3: Implementar** `listImports` y `ImportsList`:
  - El selector, con Todos por defecto.
  - Una tabla con id corto, estado, conteos y hora; "Cargar más" mientras haya cursor; "No hay imports" si la lista está vacía.
  - Al cambiar de filtro o de `refreshKey`, empieza de cero y olvida el cursor.
  - Clic en una fila, `onSelect(item)`.
  - En `page.tsx`: la lista debajo del formulario. `refreshKey` sube al terminar un import. `onSelect` muestra ese import como el actual y carga sus rechazadas.
- [ ] **Step 4: Verificar.** Run: `cd web && npm test && npm run lint && npm run build`. Expected: PASS. En el ensayo: `dev.sh`, el pipeline completo con act, y la página servida contra el ensayo, recorrida con curl como en el front.

### Task 4: Revisión final

- [ ] Un revisor aparte (modelo más capaz) revisa todo el cambio sin commit, con el diseño, este plan y el Review Focus. Se arregla lo crítico e importante con TDD, y se le presenta al usuario sin commit.

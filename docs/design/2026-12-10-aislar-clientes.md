# Paso 14: que cada cliente vea solo lo suyo

Fecha: 2026-12-10 · Estado: aprobado ("aplica ya el plan en ese orden")

## Para qué

Desde el paso 13 cada petición sabe de qué empresa es (`clientId`), pero los datos siguen
mezclados: cualquier cliente lista los imports de todos, ve el detalle de cualquiera si sabe
su id, y una `Idempotency-Key` repetida por otra empresa le devuelve el import ajeno. Este paso
cierra ese hueco y enseña cómo se separan los datos de cada cliente en DynamoDB (multi-tenant).

## Objetivos

- **Listas (`GET /imports`):** cada cliente ve solo sus imports, todos o por estado, del más
  nuevo al más viejo, con páginas exactas (sin páginas medio vacías).
- **Detalle y filas rechazadas** de un import ajeno: 404, igual que si no existiera, para no
  revelar que existe.
- **`Idempotency-Key`:** separada por cliente. La misma clave en dos empresas crea dos imports.
- **Cursor de otra empresa (o de otra lista):** 400, como hoy.
- El worker, el relay, los webhooks y la web no cambian.

## Fuera de alcance

- Una vista de operador para "ver todo" por la API. Se añade si hace falta.
- Migrar los imports anteriores: tu LocalStack se vacía al reiniciar.

## Enfoques

1. **Leer todo y filtrar después** (filtro de DynamoDB sobre los índices de hoy): lee los
   imports de todas las empresas y devuelve páginas cortas o vacías. Descartado.
2. **Una estantería por empresa y estado** (partición `acme#DONE`): páginas exactas, pero esa
   etiqueta cambia con cada cambio de estado, así que el worker tendría que saber el cliente y
   reescribirla. Descartado: más piezas para el mismo resultado.
3. **Elegido: el cliente al principio de la etiqueta de orden.** Los índices siguen partidos
   por estado (`status`) y por tipo (`entity`), pero ordenan por `clientCreatedAt =
   "<clientId>#<createdAt>"` en vez de por `createdAt`. La lista pide "empieza por `acme#`",
   del más nuevo al más viejo. Esa etiqueta se escribe una vez al crear el import y nunca
   cambia; cuando el worker cambia el estado, DynamoDB mueve el import de partición solo.

## Diseño

- **Tabla:** el atributo `clientCreatedAt` en cada import nuevo. Índices nuevos
  `by-client-status` (`status` + `clientCreatedAt`) y `by-client-date` (`entity` +
  `clientCreatedAt`); se borran `by-status` y `by-date`. Van con otro nombre porque DynamoDB no
  deja cambiar la clave de un índice que ya existe.
- **Contrato `ImportsStore`:** `create` exige `clientId`; `list` recibe `clientId`. Las tres
  implementaciones (la nuestra, Toolbox y ElectroDB) lo cumplen y la batería común lo prueba.
- **Servicio:** `get`, `listRejected` y `listImports` reciben el `clientId` del Guard; un import
  de otro cliente (o sin dueño) da 404. La `Idempotency-Key` se guarda como `<clientId>#<clave>`
  en su tabla de siempre, sin cambiar Terraform.
- **Cursor:** solo vale si su `clientCreatedAt` empieza por el cliente que pide; si no, 400.

## Decisiones mías

- 404 y no 403 para lo ajeno: no confirma que el id existe.
- Los imports de antes de este paso no salen en las listas (no tienen `clientCreatedAt`).
- El `#` separa bien porque un `clientId` solo lleva minúsculas, números y guiones: `acme#` no
  se confunde con `acme-sur#`.
- ponytail: con millones de imports, las particiones por estado se calientan (ya anotado en
  storage.tf); a esa escala el cliente iría en la partición.

## Lo que queda al constructor

Los nombres internos, la forma exacta de las pruebas y cómo se expresa el prefijo en Toolbox y
ElectroDB.

# Paso 11b: imports por estado y "Todos"

Fecha: 2026-12-06 · Estado: propuesta, pendiente de aprobación

## Para qué

Ver los imports del más nuevo al más viejo, todos o solo los de un estado (por ejemplo, los
que fallaron), desde la API y desde la página. El objetivo de aprendizaje son los índices
secundarios de DynamoDB (GSI): cómo se diseñan, por qué son dispersos y por qué sus lecturas
son eventualmente consistentes.

## Objetivos

- `GET /imports?status=<estado>&limit=&cursor=`: los imports de ese estado, del más nuevo al más
  viejo, por páginas. Sin `status`, todos.
- En la página: una lista de "Últimos imports" con un selector (Todos, PENDING, PROCESSING,
  DONE, FAILED; por defecto Todos) y "Cargar más". Al hacer clic en uno, se muestra abajo con
  sus conteos y sus rechazadas, como el import recién subido.

## Fuera de alcance

Filtrar por fechas, buscar por id, borrar imports y contar totales.

## Anti-objetivos

- Scan, o filtrar por estado con `FilterExpression`: leen toda la tabla y descartan.
- Que el front vea claves internas (PK, SK, índices): la respuesta son imports limpios.

## Restricciones

- La tabla única `csv-imports-<entorno>` (PK, SK, `entity`, stream) ya existe. Añadir índices no
  la reemplaza: DynamoDB los construye en caliente, sin tocar los datos.
- Las lecturas de un GSI son eventualmente consistentes: un import recién creado puede tardar un
  instante en aparecer. Las pruebas tienen que esperarlo.
- IAM: consultar un índice requiere permiso sobre `<tabla>/index/*`. LocalStack no lo comprueba.
- Los imports que crean los tests no llevan `createdAt`, así que no aparecen en los índices.

## Enfoques considerados

| Enfoque | Qué es | Por qué sí o no |
|---|---|---|
| A. Solo por estado | Un índice `status` + `createdAt` | Lo más simple, pero sin "Todos" |
| **B. Por estado y "Todos", con dos índices (elegido)** | El de estado y otro `entity` + `createdAt` | Las dos vistas cuestan una consulta por página |
| C. "Todos" mezclando 4 consultas | La página pide los 4 estados y los ordena | La paginación con 4 cursores a la vez se enreda mucho |

Se eligió B: el usuario quiere las dos vistas.

## Diseño

- **Índices** (proyección completa, para que la lista no tenga que leer la tabla otra vez):
  - `by-status`: clave de partición `status`, de ordenación `createdAt`.
  - `by-date`: clave de partición `entity`, de ordenación `createdAt`. Todos los imports tienen
    `entity = Import`; las filas rechazadas no tienen `createdAt`, así que no entran.
  - `ponytail:` los dos concentran las escrituras en pocas particiones (4 estados, una sola para
    "Todos"). Sobra para este proyecto; a gran escala se reparte la clave (por ejemplo, por día).
- **Endpoint** `GET /imports`:
  - `status` opcional; si viene, debe ser PENDING, PROCESSING, DONE o FAILED (si no, 400).
  - `limit` de 1 a 100, 20 por defecto (si no, 400).
  - `cursor`: el `LastEvaluatedKey` del índice en base64, como en las rechazadas. Solo se acepta
    si es de esa misma consulta (mismo estado, o de "Todos"); si no, 400.
  - Orden del más nuevo al más viejo; respuesta `{ items: ImportView[], nextCursor? }`.
- **Página**: el selector, la lista y "Cargar más". La lista se vuelve a cargar al terminar un
  import. El cliente de la API gana `listImports`.
- **Pruebas**:
  - Integración: por estado, en orden y por páginas; "Todos"; 400 con estado, limit o cursor no
    válidos. Esperan a que el índice se ponga al día.
  - Web: `listImports` arma bien la URL con estado, limit y cursor.

## A criterio de quien lo construya

Los nombres exactos de funciones, el formato de la fecha en la página, la maquetación de la
lista y cómo esperan las pruebas a que el índice se ponga al día.

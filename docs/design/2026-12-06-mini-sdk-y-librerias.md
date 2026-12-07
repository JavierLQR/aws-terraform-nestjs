# Pasos 11c y 11d: nuestro mini-SDK, y lo mismo con DynamoDB-Toolbox y ElectroDB

Fecha: 2026-12-06 · Estado: aprobado ("implementa los 3, hasta el final")

## Para qué

Ver por dentro qué hace una librería de DynamoDB construyendo la nuestra, pequeña y solo para
esta tabla. Después, comparar la misma tarea con las dos librerías más usadas en TypeScript
(DynamoDB-Toolbox y ElectroDB), con las mismas pruebas, y elegir cuál se queda en la app.

## Objetivos

- Un mini-SDK propio sobre el DocumentClient, para cualquier tabla: leer, guardar, guardar solo
  si es nuevo, actualizar y pedir una página de una consulta. Arma las expresiones con alias, así
  ninguna palabra reservada de DynamoDB (como `status`) choca.
- `ImportsStore`: las operaciones que la app hace con la tabla de imports, implementadas tres
  veces: con el mini-SDK, con DynamoDB-Toolbox y con ElectroDB.
  - Crear y leer un import.
  - Listar imports, todos o por estado.
  - Reclamarlo (el worker) y actualizarlo.
  - Guardar y listar filas rechazadas.
- La app (servicio y worker) usa la implementación del mini-SDK. Las de las librerías solo las
  usan las pruebas.
- Una sola batería de pruebas de integración corre contra las tres, en LocalStack.

## Fuera de alcance

- Elegir cuál se queda: lo decide el usuario después de verlas.
- Escrituras por lotes, transacciones y migraciones de datos.
- Las tablas de productos y de idempotencia con las librerías: esas usan solo el mini-SDK.

## Anti-objetivos

- Que la API o el worker cambien de comportamiento: las pruebas de integración de hoy siguen
  pasando sin tocarlas.
- Que las librerías engorden el zip de la Lambda: van como dependencias de desarrollo y su
  código vive en `app/test/`.
- Un SDK genérico "para todo": solo lo que esta app usa.

## Restricciones

- Las tres escriben los items con la forma de hoy: PK `IMPORT#<id>`; SK `META` o
  `REJECTED#000003`; `entity`, `id`, `status` y `createdAt`. Así los dos índices sirven a las
  tres, y los datos que deja una se leen con cualquiera. Si una librería insiste en añadir
  atributos propios, se anota.
- Las pruebas no crean imports en PENDING: el cartero los encolaría.
- Un cursor de otra lista es un error de cursor (400 en la API), también con las librerías.
- Todo lo que toca LocalStack se prueba en el LocalStack de ensayo (4567). Sin commits hasta que
  el usuario los pida.

## Enfoques considerados

| Enfoque | Qué es | Por qué sí o no |
|---|---|---|
| **A. Lado a lado (elegido)** | Las tres implementan las mismas operaciones; una sola batería de pruebas para las tres; la app usa la nuestra | La comparación es justa (mismas pruebas) y las tres quedan a la vista a la vez |
| B. Por turnos | La app cambia entera de una a otra | Cada cambio toca el servicio y el worker, y nunca están las tres a la vez |

## Diseño

- **Mini-SDK** (`app/src/dynamo.ts`), para cualquier tabla:
  - Guardar solo si es nuevo: si ya existía, devuelve el item que había, ya convertido (hoy se
    lee crudo, `status.S`).
  - Actualizar: exige siempre que el item exista, admite la condición "este campo vale uno de
    estos valores" y, si falla, dice qué había.
  - Pedir una página: partición de la tabla o de un índice, prefijo opcional de la clave de
    orden, orden opcional del más nuevo al más viejo, límite y clave de inicio.
- **`ImportsStore`** (`app/src/imports/imports.store.ts`):
  - El contrato y el error de cursor.
  - La implementación con el mini-SDK, que usa `table.ts` para las claves y los cursores.
- **Las otras dos** (`app/test/stores/`): una con DynamoDB-Toolbox y otra con ElectroDB.
  Cada una se configura para respetar la forma de los items.
- **La batería común** (`app/test/stores.int-spec.ts`):
  - Corre las mismas pruebas contra las tres.
  - Lee también el item crudo, para comprobar que la forma es la de siempre.
  - Comprueba que cada una lee lo que dejaron las otras.

## A criterio de quien lo construya

Los nombres internos, cómo se configura cada librería para respetar la forma de los items, y
qué casos raros entran en la batería además de los del plan.

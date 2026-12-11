# Paso 15: subir CSV grandes directo a S3

Fecha: 2026-12-10 · Estado: pedido sin más preguntas ("aplica ya el plan en ese orden"); las
decisiones de diseño son mías.

## Para qué

Hoy el CSV viaja en el cuerpo de `POST /imports`: pasa por API Gateway y por la Lambda de la
API, que en AWS real no dejan pasar más de unos 6 MB (la API corta en 5 MB). Con la subida
directa, la API solo entrega un permiso firmado y temporal para subir ese archivo a S3, y S3
avisa cuando llega. Se aprende: permisos prefirmados con política, avisos de S3 y CORS en un
bucket.

## Objetivos

- **`POST /imports/uploads`** (con clave): crea el import en `AWAITING_UPLOAD`, con su cliente,
  y responde 201 `{ id, status, upload: { url, fields, expiresAt } }`.
- **El permiso** sirve solo para `uploads/<id>.csv`, solo con `Content-Type: text/csv`, de 1 byte
  a 10 MB, durante 15 minutos. S3 rechaza lo demás.
- **El aviso de S3** (ObjectCreated en `uploads/*.csv`) despierta una Lambda nueva,
  `imports-arrivals-<env>`, que pasa el import de `AWAITING_UPLOAD` a `PENDING`. Si no estaba
  esperando (por ejemplo, el archivo de un `POST /imports` de siempre), no hace nada.
- **El relay** encola también el import que pasa de `AWAITING_UPLOAD` a `PENDING`. El worker
  sigue igual por fuera, pero guarda por lotes (ver "Lo que cambió al medir").
- `GET /imports?status=AWAITING_UPLOAD` funciona, y la web muestra ese estado.
- **La web** sube por este camino. `POST /imports` con el CSV en el cuerpo sigue igual, para
  scripts y archivos pequeños.
- **La prueba de humo** prueba también la subida directa en cada despliegue.

## Fuera de alcance

- Procesar archivos de cientos de MB: el worker lee el archivo entero en memoria. Leerlo por
  partes es otro paso.
- Limpiar los imports que nunca reciben su archivo: se quedan en `AWAITING_UPLOAD`.
- Idempotency-Key en la subida directa: un reintento crea otro import en espera, sin daño.

## Enfoques

1. **URL prefirmada para PUT:** la más simple, pero no limita el tamaño. Solo se puede firmar un
   tamaño exacto, y tu LocalStack no comprueba esa firma.
2. **Elegido: POST prefirmado con política.** La política (tipo, tamaño, archivo exacto y
   caducidad) la comprueba S3 mismo. El cliente manda un formulario multipart.
3. **Subida por partes (multipart upload):** para archivos de GB. Demasiado para este caso.

Para el aviso: **S3 → Lambda directo (elegido).** S3 → SQS → Lambda añade piezas que aquí no
hacen falta (los reintentos de S3 a Lambda bastan), y mandar el aviso a la cola del worker le
obligaría a entender dos tipos de mensaje.

## Diseño

- **App:** el controlador añade `POST /imports/uploads`; el servicio crea el import y firma con
  `@aws-sdk/s3-presigned-post` (paquete del SDK de AWS). Firma con un cliente S3 que apunta a
  `UPLOADS_ENDPOINT`, la dirección de S3 que ve quien sube: en LocalStack, la de tu máquina; en
  AWS real no se define.
- **Contrato `ImportsStore`:** `markUploaded(id): Promise<boolean>` (true si lo pasó a PENDING),
  en las tres implementaciones, con su prueba en la batería.
- **Lambda `arrivals`** en `lambda.ts`: por cada archivo avisado, saca el id de la ruta y llama a
  `markUploaded`.
- **Infra:** la Lambda y su rol (logs y UpdateItem), el permiso para que S3 la invoque, el aviso
  del bucket, CORS en el bucket (POST desde cualquier origen: lo que protege es la firma, no el
  origen) y `UPLOADS_ENDPOINT` en el entorno de la API.
- **Web:** pide el permiso, sube el archivo con un formulario y espera como hoy. El estado nuevo
  entra en los filtros.

## Lo que cambió al medir (en el ensayo)

- El worker guardaba cada fila con su propio PutItem y no terminaba ni 5 000 filas (213 KB) en
  sus 30 s. Ahora guarda productos y filas rechazadas por lotes (BatchWrite de 25, ocho a la
  vez; si una sku se repite, gana la última fila, como antes).
- Con lotes, 10 MB no caben en 30 s: el worker pasa a 300 s, con un import por invocación (uno
  grande ya no arrastra a los de su tanda) y la cola a 1 800 s de visibilidad (6 veces, como
  recomienda AWS). Medido: 9,5 MB (casi 300 000 filas) por la subida directa, `DONE` en 115 s.
  El precio: un reintento tras un fallo del worker llega a los 30 minutos.
- Las filas rechazadas viven en la tabla con stream: miles de ellas retrasaban al relay, y con él
  el encolado y los avisos de todos. Ahora un filtro del disparador solo despierta al relay por
  cambios de imports.
- La web comprueba el tamaño (vacío o más de 10 MB) antes de pedir el permiso, para no dejar
  imports esperando un archivo que nunca llegará.

## Decisiones mías

- El estado se llama `AWAITING_UPLOAD`; la respuesta es 201 (se creó el import).
- 10 MB de máximo: el doble que hoy. Que quepan obligó a dar más tiempo al worker (arriba).
- 15 minutos de validez del permiso.

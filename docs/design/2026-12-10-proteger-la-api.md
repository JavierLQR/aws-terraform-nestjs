# Paso 13: proteger la API

Fecha: 2026-12-10 · Estado: aprobado ("aplícalo, hazlo")

## Para qué

Hoy cualquiera puede subir CSV y listar imports. A partir de este paso, cada empresa cliente
tiene su clave de API y la manda en cada petición (`x-api-key`). Se aprende cómo protege una
API AWS en la puerta y cómo lo hace la propia app. Con la analogía del edificio:
- **El torniquete (API Gateway):** clave obligatoria y límite de peticiones por cliente.
- **El vigilante (autorizador Lambda):** decide "pasa o no pasa" antes de despertar a la API.
- **El recepcionista (Guard de Nest):** comprueba la clave y sabe de qué cliente es.

## Objetivos

- **Clave por cliente:** `cli_<43 caracteres al azar>`.
  - Se crea con `scripts/api-client.sh <entorno> create <cliente>`, que la muestra una sola vez.
  - La app guarda solo su huella SHA-256, en la tabla única (entidad `ApiKey`).
  - API Gateway guarda la clave en su propio registro de claves.
- **API Gateway:**
  - Sin clave o con una clave desconocida, responde 403. Si un cliente se pasa de su plan de
    uso, 429.
  - La petición previa del navegador (OPTIONS) pasa sin clave, para no romper el CORS.
- **Autorizador Lambda** (tipo TOKEN, lee `x-api-key`):
  - Con una clave conocida responde Allow, con el cliente en el contexto; si no, Deny.
  - Su política cubre toda la API, porque API Gateway guarda la respuesta unos segundos.
  - En AWS real corta en la puerta. Tu LocalStack no lo ejecuta, así que se comprueba
    invocándolo directamente: con pruebas y con `scripts/try-authorizer.sh`.
- **Guard de Nest, global:**
  - Sin clave o con una desconocida, 401.
  - Con una válida, la petición sabe su `clientId`, y cada import nuevo lo guarda.
- **La web:** pide la clave una vez, la guarda en esa pestaña (sessionStorage) y la manda en
  cada llamada.
- **La prueba de humo:** crea un cliente temporal, comprueba que sin clave responde 403 y que
  con ella todo funciona, y al final lo borra.

## Fuera de alcance

- Que cada cliente vea solo sus imports: cambia los índices, así que va en un paso aparte.
- Login de personas: Cognito no está en la licencia.
- Rotar o revocar claves desde una API, y un panel de clientes.

## Anti-objetivos

- Guardar claves enteras en la app o en el state de Terraform.
- Romper el CORS de la web.
- Que el autorizador quede sin probar porque LocalStack lo ignore.

## Restricciones

- LocalStack Hobby (comprobado el 2026-12-10):
  - Aplica las claves de API y los planes de uso (403 y 429).
  - Ignora los autorizadores Lambda.
  - No trae Cognito.
- Las Lambdas comparten el zip.
- Las pruebas de integración llaman a Nest directamente, sin API Gateway: el Guard sí se prueba
  ahí.
- **Trabajo:** ensayo en el 4567, sin commits hasta que el usuario lo pida.

## Enfoques considerados

| Enfoque | Por qué sí o no |
|---|---|
| **Claves por cliente: API Gateway + autorizador + Guard (elegido)** | Encaja con el producto: empresas que suben CSV y reciben webhooks. Casi todo se prueba en local, y el autorizador se aprende invocándolo |
| Login de personas con Cognito | No está en la licencia |
| Login hecho a mano (usuarios, contraseñas, JWT) | Grande, y es donde más fácil es equivocarse; en la vida real se usa un servicio |

## A criterio de quien lo construya

Los nombres, los límites concretos de cada plan, cómo se organiza la clave en la web y el
detalle de los scripts.

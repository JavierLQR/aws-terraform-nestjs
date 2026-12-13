import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";

import {
  importCsv,
  listImports,
  listRejected,
  loadConfig,
  startUpload,
  uploadFile,
  waitUntilFinished,
  type ImportView,
} from "./api.ts";

// Un fetch falso que devuelve estas respuestas, una por llamada y en orden.
function fakeFetch(...responses: Response[]) {
  return mock.method(globalThis, "fetch", async () => {
    const next = responses.shift();
    if (!next) throw new Error("fetch se llamó más veces de las esperadas");
    return next;
  });
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

// Dónde está la API y con qué clave se llama (la que pega el usuario en la página).
const API = { url: "http://api", key: "cli_test" };

afterEach(() => mock.restoreAll());

test("loadConfig devuelve la apiUrl de /config.json", async () => {
  const fetchMock = fakeFetch(json({ apiUrl: "http://api" }));

  assert.deepEqual(await loadConfig(), { apiUrl: "http://api" });
  assert.equal(fetchMock.mock.calls[0].arguments[0], "/config.json");
});

test("loadConfig falla con un mensaje claro si no hay config.json", async () => {
  fakeFetch(new Response("Not Found", { status: 404 }));

  await assert.rejects(loadConfig(), /config\.json/);
});

test("waitUntilFinished avisa de cada estado y para en DONE", async () => {
  fakeFetch(
    json({ id: "abc", status: "PENDING" }),
    json({ id: "abc", status: "PROCESSING" }),
    json({ id: "abc", status: "DONE", total: 3, imported: 1, rejected: 2 }),
  );
  const seen: string[] = [];

  const done = await waitUntilFinished(API, "abc", {
    intervalMs: 0,
    onUpdate: (item: ImportView) => seen.push(item.status),
  });

  assert.deepEqual(seen, ["PENDING", "PROCESSING", "DONE"]);
  assert.deepEqual(done, { id: "abc", status: "DONE", total: 3, imported: 1, rejected: 2 });
});

test("waitUntilFinished se rinde si el import no termina", async () => {
  mock.method(globalThis, "fetch", async () => json({ id: "abc", status: "PENDING" }));

  await assert.rejects(
    waitUntilFinished(API, "abc", {
      intervalMs: 0,
      timeoutMs: 20,
      onUpdate: () => undefined,
    }),
    /no terminó/,
  );
});

test("listRejected pide la página con limit y cursor y devuelve el nextCursor", async () => {
  const page = {
    items: [{ line: 3, raw: "A-002,Mouse,abc", reason: "precio inválido" }],
    nextCursor: "c2",
  };
  const fetchMock = fakeFetch(json(page));

  assert.deepEqual(await listRejected(API, "abc", { limit: 2, cursor: "c1" }), page);
  assert.equal(
    fetchMock.mock.calls[0].arguments[0],
    "http://api/imports/abc/rejected?limit=2&cursor=c1",
  );
});

test("listImports pide la página del estado con limit y cursor", async () => {
  const page = { items: [{ id: "abc", status: "FAILED" }], nextCursor: "c2" };
  const fetchMock = fakeFetch(json(page));

  assert.deepEqual(
    await listImports(API, { status: "FAILED", limit: 20, cursor: "c1" }),
    page,
  );
  assert.equal(
    fetchMock.mock.calls[0].arguments[0],
    "http://api/imports?status=FAILED&limit=20&cursor=c1",
  );
});

test("listImports sin estado pide todos", async () => {
  const fetchMock = fakeFetch(json({ items: [] }));

  await listImports(API, { limit: 20 });

  assert.equal(fetchMock.mock.calls[0].arguments[0], "http://api/imports?limit=20");
});

test("cada llamada a la API manda la clave en x-api-key", async () => {
  const fetchMock = fakeFetch(json({ items: [] }), json({ items: [] }));

  await listImports(API);
  await listRejected(API, "abc");

  assert.equal(fetchMock.mock.calls.length, 2);
  for (const call of fetchMock.mock.calls) {
    const [, init] = call.arguments as [string, RequestInit];
    assert.equal((init.headers as Record<string, string>)["x-api-key"], "cli_test");
  }
});

test("un 403 de la puerta se explica: la clave no vale", async () => {
  fakeFetch(json({ message: "Forbidden" }, 403));

  await assert.rejects(listImports(API), /clave de API/);
});

test("un 429 de la puerta se explica: demasiadas peticiones", async () => {
  fakeFetch(json({ message: "Too Many Requests" }, 429));

  await assert.rejects(listImports(API), /Demasiadas peticiones/);
});

// El permiso de subida tal como lo da la API: a dónde subir y los campos firmados.
const UPLOAD = {
  url: "http://s3/csv-imports-dev",
  fields: { key: "uploads/abc.csv", "Content-Type": "text/csv", Policy: "p" },
  expiresAt: "2026-12-10T12:15:00.000Z",
};

test("startUpload pide el permiso con la clave", async () => {
  const fetch = fakeFetch(json({ id: "abc", status: "AWAITING_UPLOAD", upload: UPLOAD }, 201));

  assert.deepEqual(await startUpload(API), { id: "abc", status: "AWAITING_UPLOAD", upload: UPLOAD });
  const [url, init] = fetch.mock.calls[0].arguments as [string, RequestInit];
  assert.equal(url, "http://api/imports/uploads");
  assert.equal(init.method, "POST");
  assert.equal((init.headers as Record<string, string>)["x-api-key"], "cli_test");
});

test("uploadFile manda los campos y después el archivo, sin la clave de API", async () => {
  const fetch = fakeFetch(new Response(null, { status: 204 }));

  await uploadFile(UPLOAD, new Blob(["sku,nombre,precio\n"], { type: "text/csv" }));

  const [url, init] = fetch.mock.calls[0].arguments as [string, RequestInit];
  assert.equal(url, UPLOAD.url);
  assert.equal(init.method, "POST");
  // Sin cabeceras: ni la clave (S3 no la entiende) ni Content-Type (el navegador arma el multipart).
  assert.equal(init.headers, undefined);
  const fields = [...(init.body as FormData).keys()];
  assert.deepEqual(fields, ["key", "Content-Type", "Policy", "file"]);
});

test("uploadFile rechaza un archivo de más de 10 MB sin subir nada", async () => {
  const fetch = fakeFetch();
  const big = new Blob([new Uint8Array(10 * 1024 * 1024 + 1)]);

  await assert.rejects(uploadFile(UPLOAD, big), /pasa de 10 MB/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("uploadFile explica un rechazo de S3", async () => {
  fakeFetch(
    new Response("<Error><Code>EntityTooLarge</Code></Error>", { status: 400 }),
    new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }),
  );

  await assert.rejects(uploadFile(UPLOAD, new Blob(["x"])), /pasa de 10 MB/);
  await assert.rejects(uploadFile(UPLOAD, new Blob(["x"])), /S3 rechazó la subida \(403: AccessDenied\)/);
});

test("importCsv no llama a la API si el archivo está vacío o pasa de 10 MB", async () => {
  const fetch = fakeFetch();
  const started: ImportView[] = [];

  await assert.rejects(importCsv(API, new Blob([]), (item) => started.push(item)), /está vacío/);
  const big = new Blob([new Uint8Array(10 * 1024 * 1024 + 1)]);
  await assert.rejects(importCsv(API, big, (item) => started.push(item)), /pasa de 10 MB/);
  // Sin llamar a la API: así no queda un import esperando un archivo que nunca llegará.
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(started, []);
});

test("importCsv pide el permiso, avisa del import y sube el archivo", async () => {
  const fetch = fakeFetch(
    json({ id: "abc", status: "AWAITING_UPLOAD", upload: UPLOAD }, 201),
    new Response(null, { status: 204 }),
  );
  const started: ImportView[] = [];

  assert.equal(await importCsv(API, new Blob(["x"]), (item) => started.push(item)), "abc");
  assert.deepEqual(started, [{ id: "abc", status: "AWAITING_UPLOAD" }]);
  assert.equal(fetch.mock.callCount(), 2);
});

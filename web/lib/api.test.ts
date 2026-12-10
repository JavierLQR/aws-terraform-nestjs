import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";

import {
  createImport,
  listImports,
  listRejected,
  loadConfig,
  newIdempotencyKey,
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

test("createImport manda el CSV como text/csv con la Idempotency-Key", async () => {
  const fetchMock = fakeFetch(json({ id: "abc", status: "PENDING" }, 202));
  const csv = "sku,nombre,precio\nA-1,Teclado,10\n";

  const created = await createImport(API, csv, "k-1");

  assert.deepEqual(created, { id: "abc", status: "PENDING" });
  const [url, init] = fetchMock.mock.calls[0].arguments as [string, RequestInit];
  assert.equal(url, "http://api/imports");
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, {
    "Content-Type": "text/csv",
    "Idempotency-Key": "k-1",
    "x-api-key": "cli_test",
  });
  assert.equal(init.body, csv);
});

test("createImport falla con el mensaje de la API", async () => {
  fakeFetch(
    json({ message: "Esa Idempotency-Key ya se usó con otro archivo", statusCode: 422 }, 422),
  );

  await assert.rejects(createImport(API, "x", "k-1"), {
    message: "Esa Idempotency-Key ya se usó con otro archivo",
  });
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

test("newIdempotencyKey funciona sin crypto.randomUUID, que no existe en una web servida por HTTP", () => {
  mock.method(crypto, "randomUUID", () => {
    throw new Error("crypto.randomUUID solo existe con HTTPS o en localhost");
  });

  const first = newIdempotencyKey();
  const second = newIdempotencyKey();

  assert.match(first, /^[0-9a-f]{32}$/);
  assert.match(second, /^[0-9a-f]{32}$/);
  assert.notEqual(first, second);
});

test("createImport rechaza un CSV de más de 5 MB sin llamar a la API", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => json({}));

  await assert.rejects(
    createImport(API, "x".repeat(5 * 1024 * 1024 + 1), "k-1"),
    /5 MB/,
  );
  assert.equal(fetchMock.mock.callCount(), 0);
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

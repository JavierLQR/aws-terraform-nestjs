// Lo que la página necesita de la API del importador. Sin React, para poder probarlo sin
// navegador (lib/api.test.ts).

export type ImportStatus = "PENDING" | "PROCESSING" | "DONE" | "FAILED";

export type ImportView = {
  id: string;
  status: ImportStatus;
  total?: number;
  imported?: number;
  rejected?: number;
  error?: string;
  createdAt?: string;
};

export type ImportPage = { items: ImportView[]; nextCursor?: string };

export type RejectedRow = { line: number; raw: string; reason: string };
export type RejectedPage = { items: RejectedRow[]; nextCursor?: string };

/**
 * La URL de la API de este entorno. Viene de /config.json, que Terraform deja junto a la web:
 * así la misma build sirve para dev y para prod.
 */
export async function loadConfig(): Promise<{ apiUrl: string }> {
  const response = await fetch("/config.json", { cache: "no-store" });
  const config = (await response.json().catch(() => ({}))) as { apiUrl?: unknown };
  if (!response.ok || typeof config.apiUrl !== "string") {
    throw new Error(
      `No se pudo cargar /config.json (HTTP ${response.status}): ahí debe estar la URL de la API`,
    );
  }
  return { apiUrl: config.apiUrl };
}

/** Dónde está la API y con qué clave de cliente se la llama (la que pega el usuario). */
export type Api = { url: string; key: string };

// Lo que responde la propia puerta (API Gateway), antes de llegar a la app: en inglés y sin
// explicar nada. Se traduce a algo que diga qué hacer.
const GATEWAY_ERRORS: Record<number, string> = {
  403: "La clave de API no es válida o ya no existe (403): revisa la clave",
  429: "Demasiadas peticiones con esta clave (429): espera un momento y vuelve a intentarlo",
};

/**
 * Pide JSON a la API, con la clave del cliente en x-api-key. Si responde con error, lanza un
 * Error con el mensaje de la API.
 */
async function request<T>(api: Api, path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${api.url}${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), "x-api-key": api.key },
  });
  const body = (await response.json().catch(() => undefined)) as
    | { message?: string | string[] }
    | undefined;
  if (!response.ok) {
    const message = Array.isArray(body?.message) ? body.message.join(", ") : body?.message;
    throw new Error(GATEWAY_ERRORS[response.status] ?? message ?? `Error ${response.status}`);
  }
  return body as T;
}

/**
 * Una Idempotency-Key nueva: 16 bytes al azar en hexadecimal. No usa crypto.randomUUID()
 * porque solo existe en contextos seguros (HTTPS o localhost), y la web de S3 va por HTTP.
 */
export function newIdempotencyKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// El mismo límite que la API. Por encima, el error lo daría API Gateway sin CORS y el
// navegador solo diría "Failed to fetch": mejor avisar antes de subirlo.
const MAX_CSV_BYTES = 5 * 1024 * 1024;

/** Sube un CSV. La Idempotency-Key hace que un reintento devuelva el mismo import. */
export async function createImport(
  api: Api,
  csv: string,
  idempotencyKey: string,
): Promise<ImportView> {
  if (new TextEncoder().encode(csv).length > MAX_CSV_BYTES) {
    throw new Error("El archivo pasa de 5 MB, que es lo máximo que acepta la API");
  }
  return request<ImportView>(api, "/imports", {
    method: "POST",
    headers: { "Content-Type": "text/csv", "Idempotency-Key": idempotencyKey },
    body: csv,
  });
}

export function getImport(api: Api, id: string): Promise<ImportView> {
  return request<ImportView>(api, `/imports/${encodeURIComponent(id)}`);
}

/**
 * Consulta el import cada `intervalMs` hasta que termina (DONE o FAILED), y avisa de cada
 * estado con `onUpdate`. Se rinde pasado `timeoutMs`: un import puede no terminar nunca,
 * por ejemplo si el cartero está caído.
 */
export async function waitUntilFinished(
  api: Api,
  id: string,
  {
    onUpdate,
    intervalMs = 1000,
    timeoutMs = 60000,
  }: { onUpdate: (item: ImportView) => void; intervalMs?: number; timeoutMs?: number },
): Promise<ImportView> {
  const giveUpAt = Date.now() + timeoutMs;
  for (;;) {
    const item = await getImport(api, id);
    onUpdate(item);
    if (item.status === "DONE" || item.status === "FAILED") return item;
    if (Date.now() >= giveUpAt) {
      throw new Error(
        `El import no terminó en ${timeoutMs / 1000} s: sigue en ${item.status}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * Una página de imports, del más nuevo al más viejo: todos, o solo los de un estado. Para la
 * siguiente, se pasa el nextCursor de esta (y el mismo estado: el cursor es de esa lista).
 */
export function listImports(
  api: Api,
  { status, limit, cursor }: { status?: ImportStatus; limit?: number; cursor?: string } = {},
): Promise<ImportPage> {
  const query = new URLSearchParams();
  if (status !== undefined) query.set("status", status);
  if (limit !== undefined) query.set("limit", String(limit));
  if (cursor !== undefined) query.set("cursor", cursor);
  const qs = query.toString();
  return request<ImportPage>(api, `/imports${qs ? `?${qs}` : ""}`);
}

/** Una página de filas rechazadas. Para la siguiente, se pasa el nextCursor de esta. */
export function listRejected(
  api: Api,
  id: string,
  { limit, cursor }: { limit?: number; cursor?: string } = {},
): Promise<RejectedPage> {
  const query = new URLSearchParams();
  if (limit !== undefined) query.set("limit", String(limit));
  if (cursor !== undefined) query.set("cursor", cursor);
  const qs = query.toString();
  return request<RejectedPage>(
    api,
    `/imports/${encodeURIComponent(id)}/rejected${qs ? `?${qs}` : ""}`,
  );
}

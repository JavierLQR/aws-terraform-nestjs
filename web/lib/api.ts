// Lo que la página necesita de la API del importador. Sin React, para poder probarlo sin
// navegador (lib/api.test.ts).

// AWAITING_UPLOAD: la API dio el permiso de subida y el archivo aún no llegó a S3.
export type ImportStatus = "AWAITING_UPLOAD" | "PENDING" | "PROCESSING" | "DONE" | "FAILED";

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

/** Lo que da la API al pedir una subida: el import en espera y el permiso para subir su archivo. */
export type Upload = {
  id: string;
  status: ImportStatus;
  upload: { url: string; fields: Record<string, string>; expiresAt: string };
};

// El mismo máximo que firma la API en el permiso. Mejor avisar antes de subir nada.
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** Pide una subida directa: crea el import en espera y devuelve el permiso firmado. */
export function startUpload(api: Api): Promise<Upload> {
  return request<Upload>(api, "/imports/uploads", { method: "POST" });
}

/** Lanza un error que se entiende si S3 no aceptaría el archivo: vacío o de más de 10 MB. */
function checkSize(file: Blob): void {
  if (file.size === 0) throw new Error("El archivo está vacío");
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error("El archivo pasa de 10 MB, el máximo de la subida");
  }
}

/**
 * Sube un CSV por el camino directo. Comprueba el tamaño antes de pedir nada a la API: así no
 * queda un import esperando un archivo que nunca llegará. Avisa del import en cuanto existe y
 * devuelve su id cuando el archivo ya está en S3.
 */
export async function importCsv(
  api: Api,
  file: Blob,
  onStarted: (item: ImportView) => void,
): Promise<string> {
  checkSize(file);
  const { id, status, upload } = await startUpload(api);
  onStarted({ id, status });
  await uploadFile(upload, file);
  return id;
}

/**
 * Sube el archivo directo a S3 con el permiso: un formulario con los campos firmados y el
 * archivo al final (S3 ignora lo que va detrás del archivo). No lleva la clave de API: lo que
 * vale aquí es la firma del permiso.
 */
export async function uploadFile(upload: Upload["upload"], file: Blob): Promise<void> {
  checkSize(file);
  const form = new FormData();
  for (const [name, value] of Object.entries(upload.fields)) form.append(name, value);
  form.append("file", file);
  const response = await fetch(upload.url, { method: "POST", body: form });
  if (response.ok) return;
  // S3 explica el error en XML: <Error><Code>EntityTooLarge</Code>...
  const code = /<Code>([^<]+)<\/Code>/.exec(await response.text())?.[1];
  if (code === "EntityTooLarge") {
    throw new Error("El archivo pasa de 10 MB, el máximo de la subida");
  }
  if (code === "EntityTooSmall") throw new Error("El archivo está vacío");
  throw new Error(`S3 rechazó la subida (${response.status}${code ? `: ${code}` : ""})`);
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
    // Un CSV de 10 MB tarda unos dos minutos; el worker tiene hasta cinco.
    timeoutMs = 6 * 60 * 1000,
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

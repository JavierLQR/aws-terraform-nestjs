"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import {
  importCsv,
  listRejected,
  loadConfig,
  waitUntilFinished,
  type Api,
  type ImportView,
  type RejectedRow,
} from "@/lib/api";

import { ImportsList } from "./imports-list";

// Filas rechazadas por página: pocas a propósito, para que se vea el "Cargar más".
const PAGE_SIZE = 5;

// Dónde se guarda la clave de API: solo en esta pestaña (sessionStorage). Al cerrarla, se olvida.
const KEY_STORAGE = "csv-imports-api-key";

export default function Home() {
  const [apiUrl, setApiUrl] = useState<string>();
  // La clave del cliente: sin ella, la API no deja pasar (403/401).
  const [apiKey, setApiKey] = useState<string>();
  const [draftKey, setDraftKey] = useState("");
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState<ImportView>();
  const [rows, setRows] = useState<RejectedRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [error, setError] = useState<string>();
  // Sube cada vez que termina un import: la lista de últimos imports se vuelve a cargar.
  const [refreshKey, setRefreshKey] = useState(0);
  const detail = useRef<HTMLElement>(null);

  // La URL de la API sale de config.json, que Terraform deja junto a la web; la clave, de esta
  // pestaña, si ya se pegó antes.
  useEffect(() => {
    loadConfig().then(
      (config) => {
        setApiUrl(config.apiUrl);
        setApiKey(sessionStorage.getItem(KEY_STORAGE) ?? undefined);
      },
      (reason: Error) => setError(reason.message),
    );
  }, []);

  // Las dos juntas: con qué URL y con qué clave se llama a la API. Mismo objeto mientras no
  // cambien, para que la lista no se recargue en cada pintado.
  const api = useMemo<Api | undefined>(
    () => (apiUrl && apiKey ? { url: apiUrl, key: apiKey } : undefined),
    [apiUrl, apiKey],
  );

  function saveKey(value: string) {
    sessionStorage.setItem(KEY_STORAGE, value);
    setApiKey(value);
    setError(undefined);
  }

  function forgetKey() {
    sessionStorage.removeItem(KEY_STORAGE);
    setApiKey(undefined);
    setDraftKey("");
  }

  /** Trae la siguiente página de rechazadas y la añade a las que ya se ven. */
  async function loadRejected(api: Api, id: string, cursor?: string) {
    const page = await listRejected(api, id, { limit: PAGE_SIZE, cursor });
    setRows((shown) => [...shown, ...page.items]);
    setNextCursor(page.nextCursor);
  }

  /** Ejecuta un paso con el botón bloqueado, y si falla, muestra el mensaje de la API. */
  async function run(step: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await step();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function importFile(api: Api, csvFile: File) {
    setCurrent(undefined);
    setRows([]);
    setNextCursor(undefined);
    return run(async () => {
      // La subida directa: la API da un permiso firmado y el archivo va del navegador a S3,
      // sin pasar por la API. Cuando llega, S3 avisa y el import arranca.
      const id = await importCsv(api, csvFile, setCurrent);
      const finished = await waitUntilFinished(api, id, { onUpdate: setCurrent });
      setRefreshKey((key) => key + 1);
      if (finished.rejected) await loadRejected(api, finished.id);
    });
  }

  /** Un import elegido en la lista: se muestra como el actual, con sus rechazadas. */
  function selectImport(api: Api, item: ImportView) {
    // flushSync pinta el detalle en el acto, para poder llevarlo a la vista y darle el foco:
    // está encima de la lista, y sin esto el clic en una fila de abajo parecería no hacer nada.
    flushSync(() => {
      setCurrent(item);
      setRows([]);
      setNextCursor(undefined);
    });
    detail.current?.scrollIntoView({ block: "start" });
    detail.current?.focus({ preventScroll: true });
    if (item.rejected) void run(() => loadRejected(api, item.id));
  }

  return (
    <main>
      <h1>Importador de CSV</h1>
      <p className="hint">Sube un CSV con las columnas sku, nombre y precio (hasta 10 MB).</p>

      {apiUrl && !apiKey && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (draftKey.trim()) saveKey(draftKey.trim());
          }}
        >
          <label>
            Clave de API{" "}
            <input
              type="password"
              autoComplete="off"
              placeholder="cli_…"
              value={draftKey}
              onChange={(event) => setDraftKey(event.target.value)}
            />
          </label>
          <button type="submit" disabled={!draftKey.trim()}>
            Usar esta clave
          </button>
          <p className="hint">
            La da quien administra la API (bash scripts/api-client.sh &lt;entorno&gt; create
            &lt;cliente&gt;). Se guarda solo en esta pestaña.
          </p>
        </form>
      )}

      {apiKey && (
        <p className="hint">
          Clave: <code>{apiKey.slice(0, 8)}…</code>{" "}
          <button type="button" className="link" disabled={busy} onClick={forgetKey}>
            cambiar
          </button>
        </p>
      )}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (api && file) void importFile(api, file);
        }}
      >
        <label>
          Archivo{" "}
          <input
            type="file"
            accept=".csv,text/csv"
            disabled={busy}
            onChange={(event) => setFile(event.target.files?.[0])}
          />
        </label>
        <button type="submit" disabled={!api || !file || busy}>
          {busy ? "Importando…" : "Importar"}
        </button>
      </form>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {current && (
        <section ref={detail} tabIndex={-1} aria-live="polite">
          <p>
            Import <code>{current.id}</code>{" "}
            <span className={`status status-${current.status.toLowerCase()}`}>
              {current.status}
            </span>
          </p>
          {current.status === "DONE" && (
            <p>
              {current.total} filas · {current.imported} importadas · {current.rejected}{" "}
              rechazadas
            </p>
          )}
          {current.status === "FAILED" && <p className="error">{current.error}</p>}
        </section>
      )}

      {current && rows.length > 0 && (
        <section>
          <h2>Filas rechazadas</h2>
          {/* El worker guarda como mucho las primeras 1 000 (el conteo de arriba es el total). */}
          {(current.rejected ?? 0) > 1000 && (
            <p className="hint">Se guardan las primeras 1 000 de {current.rejected}.</p>
          )}
          <table>
            <thead>
              <tr>
                <th>Línea</th>
                <th>Fila</th>
                <th>Motivo</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.line}>
                  <td>{row.line}</td>
                  <td>
                    <code>{row.raw}</code>
                  </td>
                  <td>{row.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {api && nextCursor && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(() => loadRejected(api, current.id, nextCursor))}
            >
              Cargar más
            </button>
          )}
        </section>
      )}

      {api && (
        <ImportsList
          api={api}
          refreshKey={refreshKey}
          disabled={busy}
          onSelect={(item) => selectImport(api, item)}
        />
      )}
    </main>
  );
}

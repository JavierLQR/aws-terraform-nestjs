"use client";

import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import {
  createImport,
  listRejected,
  loadConfig,
  newIdempotencyKey,
  waitUntilFinished,
  type ImportView,
  type RejectedRow,
} from "@/lib/api";

import { ImportsList } from "./imports-list";

// Filas rechazadas por página: pocas a propósito, para que se vea el "Cargar más".
const PAGE_SIZE = 5;

export default function Home() {
  const [apiUrl, setApiUrl] = useState<string>();
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState<ImportView>();
  const [rows, setRows] = useState<RejectedRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [error, setError] = useState<string>();
  // Sube cada vez que termina un import: la lista de últimos imports se vuelve a cargar.
  const [refreshKey, setRefreshKey] = useState(0);
  const detail = useRef<HTMLElement>(null);

  // La URL de la API sale de config.json, que Terraform deja junto a la web.
  useEffect(() => {
    loadConfig().then(
      (config) => setApiUrl(config.apiUrl),
      (reason: Error) => setError(reason.message),
    );
  }, []);

  /** Trae la siguiente página de rechazadas y la añade a las que ya se ven. */
  async function loadRejected(api: string, id: string, cursor?: string) {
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

  function importFile(api: string, csvFile: File) {
    setCurrent(undefined);
    setRows([]);
    setNextCursor(undefined);
    return run(async () => {
      // Una clave nueva por subida: si la red se corta y se reintenta, la API devuelve el
      // mismo import en vez de crear otro.
      const created = await createImport(api, await csvFile.text(), newIdempotencyKey());
      setCurrent(created);
      const finished = await waitUntilFinished(api, created.id, { onUpdate: setCurrent });
      setRefreshKey((key) => key + 1);
      if (finished.rejected) await loadRejected(api, finished.id);
    });
  }

  /** Un import elegido en la lista: se muestra como el actual, con sus rechazadas. */
  function selectImport(api: string, item: ImportView) {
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
      <p className="hint">Sube un CSV con las columnas sku, nombre y precio.</p>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (apiUrl && file) void importFile(apiUrl, file);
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
        <button type="submit" disabled={!apiUrl || !file || busy}>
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
          {apiUrl && nextCursor && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(() => loadRejected(apiUrl, current.id, nextCursor))}
            >
              Cargar más
            </button>
          )}
        </section>
      )}

      {apiUrl && (
        <ImportsList
          apiUrl={apiUrl}
          refreshKey={refreshKey}
          disabled={busy}
          onSelect={(item) => selectImport(apiUrl, item)}
        />
      )}
    </main>
  );
}

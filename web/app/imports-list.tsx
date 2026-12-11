"use client";

import { useEffect, useRef, useState } from "react";

import { listImports, type Api, type ImportStatus, type ImportView } from "@/lib/api";

const FILTERS: ImportStatus[] = ["AWAITING_UPLOAD", "PENDING", "PROCESSING", "DONE", "FAILED"];
const PAGE_SIZE = 20;

type Props = {
  api: Api;
  /** Al cambiar, la lista se vuelve a cargar desde el principio (por ejemplo, al terminar un import). */
  refreshKey: number;
  /** Mientras la página está ocupada, no se puede elegir otro import. */
  disabled: boolean;
  onSelect: (item: ImportView) => void;
};

/** Los últimos imports, del más nuevo al más viejo: todos o los de un estado (GET /imports). */
export function ImportsList({ api, refreshKey, disabled, onSelect }: Props) {
  const [status, setStatus] = useState<ImportStatus | "">("");
  const [items, setItems] = useState<ImportView[]>([]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [loaded, setLoaded] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>();
  // Cada lista nueva (otro filtro, o un import que terminó) es una vuelta nueva. Lo que llegue
  // de una vuelta anterior se descarta: si no, una página de la lista vieja se colaría en la nueva.
  const turn = useRef(0);

  // La primera página, cada vez que cambia el filtro o refreshKey.
  useEffect(() => {
    const mine = ++turn.current;
    listImports(api, { status: status || undefined, limit: PAGE_SIZE }).then(
      (page) => {
        if (mine !== turn.current) return;
        setItems(page.items);
        setNextCursor(page.nextCursor);
        setError(undefined);
        setLoaded(true);
      },
      (reason: Error) => {
        if (mine === turn.current) setError(reason.message);
      },
    );
  }, [api, status, refreshKey]);

  /** Otro filtro: se empieza de cero y se olvida el cursor, que era de la lista anterior. */
  function changeFilter(value: ImportStatus | "") {
    setStatus(value);
    setItems([]);
    setNextCursor(undefined);
    setLoaded(false);
  }

  async function loadMore(cursor: string) {
    const mine = turn.current;
    setLoadingMore(true);
    try {
      const page = await listImports(api, {
        status: status || undefined,
        limit: PAGE_SIZE,
        cursor,
      });
      if (mine !== turn.current) return; // la lista cambió mientras llegaba: era de la vieja
      setItems((shown) => [...shown, ...page.items]);
      setNextCursor(page.nextCursor);
    } catch (reason) {
      if (mine === turn.current) setError((reason as Error).message);
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section>
      <h2>Últimos imports</h2>
      <label>
        Estado{" "}
        <select
          value={status}
          onChange={(event) => changeFilter(event.target.value as ImportStatus | "")}
        >
          <option value="">Todos</option>
          {FILTERS.map((filter) => (
            <option key={filter} value={filter}>
              {filter}
            </option>
          ))}
        </select>
      </label>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {!loaded && !error && <p className="hint">Cargando…</p>}
      {loaded && items.length === 0 && <p className="hint">No hay imports.</p>}

      {items.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Import</th>
              <th>Estado</th>
              <th>Filas</th>
              <th>Creado</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id}>
                <td>
                  <button
                    type="button"
                    className="link"
                    disabled={disabled}
                    onClick={() => onSelect(item)}
                  >
                    <code>{item.id.slice(0, 8)}</code>
                  </button>
                </td>
                <td>
                  <span className={`status status-${item.status.toLowerCase()}`}>
                    {item.status}
                  </span>
                </td>
                <td>
                  {item.total === undefined
                    ? "—"
                    : `${item.total} · ${item.imported} importadas · ${item.rejected} rechazadas`}
                </td>
                <td>{item.createdAt ? new Date(item.createdAt).toLocaleString() : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {nextCursor && (
        <button
          type="button"
          disabled={loadingMore}
          onClick={() => void loadMore(nextCursor)}
        >
          Cargar más
        </button>
      )}
    </section>
  );
}

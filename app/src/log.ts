// Logs estructurados: una línea JSON por evento, con campos propios (importId, motivo...)
// para poder buscar todo lo que le pasó a un import.

export function log(
  message: string,
  fields: Record<string, unknown> = {},
): void {
  console.log(JSON.stringify({ level: 'info', message, ...fields }));
}

export function logError(
  message: string,
  fields: Record<string, unknown> = {},
): void {
  console.error(JSON.stringify({ level: 'error', message, ...fields }));
}

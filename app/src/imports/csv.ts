export type Product = { sku: string; name: string; price: number };
export type Rejected = { line: number; reason: string; raw: string };

/** El archivo entero no sirve: reintentar no lo arregla. */
export class InvalidCsvError extends Error {}

const HEADER = 'sku,nombre,precio';

// ponytail: split simple por comas, no interpreta comillas. Una fila con comas dentro
// de comillas no se cuela: se rechaza por número de columnas. Pasar a la librería
// csv-parse si hace falta aceptar ese tipo de archivos.
export function parseProducts(csv: string): {
  valid: Product[];
  rejected: Rejected[];
} {
  // Excel antepone un carácter invisible (BOM) al guardar como CSV UTF-8.
  const [header, ...rows] = csv.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (header !== HEADER) {
    throw new InvalidCsvError(`La primera línea debe ser: ${HEADER}`);
  }

  const valid: Product[] = [];
  const rejected: Rejected[] = [];

  rows.forEach((raw, index) => {
    if (!raw.trim()) return;

    const cells = raw.split(',').map((cell) => cell.trim());
    const reason = rejectionReason(cells);

    if (reason) {
      // La cabecera es la línea 1, así que la primera fila de datos es la 2.
      rejected.push({ line: index + 2, reason, raw });
      return;
    }

    const [sku, name, price] = cells;
    valid.push({ sku, name, price: Number(price) });
  });

  return { valid, rejected };
}

function rejectionReason(cells: string[]): string | null {
  const [sku, name, price] = cells;

  if (cells.length !== 3) return 'se esperaban 3 columnas';
  if (!sku) return 'falta el sku';
  if (!name) return 'falta el nombre';
  if (!(Number(price) > 0)) return 'el precio no es un número mayor que cero';
  return null;
}

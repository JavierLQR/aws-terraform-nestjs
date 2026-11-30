import { InvalidCsvError, parseProducts } from './csv';

describe('parseProducts', () => {
  it('convierte una fila válida en un producto con el precio como número', () => {
    const result = parseProducts('sku,nombre,precio\nA-001,Teclado,89.90\n');

    expect(result.valid).toEqual([
      { sku: 'A-001', name: 'Teclado', price: 89.9 },
    ]);
    expect(result.rejected).toEqual([]);
  });

  it('rechaza una fila cuyo precio no es un número y dice en qué línea está', () => {
    const result = parseProducts(
      'sku,nombre,precio\nA-001,Teclado,89.90\nA-002,Mouse,abc\n',
    );

    expect(result.valid).toEqual([
      { sku: 'A-001', name: 'Teclado', price: 89.9 },
    ]);
    expect(result.rejected).toEqual([
      {
        line: 3,
        raw: 'A-002,Mouse,abc',
        reason: expect.stringMatching(/precio/i) as string,
      },
    ]);
  });

  it('rechaza una fila sin sku', () => {
    const result = parseProducts('sku,nombre,precio\n,Monitor,499\n');

    expect(result.valid).toEqual([]);
    expect(result.rejected).toEqual([
      {
        line: 2,
        raw: ',Monitor,499',
        reason: expect.stringMatching(/sku/i) as string,
      },
    ]);
  });

  it('rechaza una fila sin nombre', () => {
    const result = parseProducts('sku,nombre,precio\nA-003,,10\n');

    expect(result.valid).toEqual([]);
    expect(result.rejected).toEqual([
      {
        line: 2,
        raw: 'A-003,,10',
        reason: expect.stringMatching(/nombre/i) as string,
      },
    ]);
  });

  it.each(['0', '-5', ''])(
    'rechaza un precio que no es mayor que cero: "%s"',
    (price) => {
      const result = parseProducts(`sku,nombre,precio\nA-004,Cable,${price}\n`);

      expect(result.valid).toEqual([]);
      expect(result.rejected).toEqual([
        {
          line: 2,
          raw: `A-004,Cable,${price}`,
          reason: expect.stringMatching(/precio/i) as string,
        },
      ]);
    },
  );

  it.each(['A-005,Cable,5,USB', 'A-005,Cable'])(
    'rechaza una fila que no tiene exactamente 3 columnas: "%s"',
    (row) => {
      const result = parseProducts(`sku,nombre,precio\n${row}\n`);

      expect(result.valid).toEqual([]);
      expect(result.rejected).toEqual([
        {
          line: 2,
          raw: row,
          reason: expect.stringMatching(/columnas/i) as string,
        },
      ]);
    },
  );

  it('quita los espacios alrededor de cada celda', () => {
    const result = parseProducts(
      'sku,nombre,precio\n A-006 , Cable USB , 12.5 \n',
    );

    expect(result.valid).toEqual([
      { sku: 'A-006', name: 'Cable USB', price: 12.5 },
    ]);
  });

  it.each(['nombre,precio\nTeclado,10\n', 'A-001,Teclado,10\n', ''])(
    'lanza InvalidCsvError si la primera línea no es la cabecera esperada: %j',
    (csv) => {
      expect(() => parseProducts(csv)).toThrow(InvalidCsvError);
    },
  );

  it('ignora las líneas en blanco sin descolocar el número de línea', () => {
    const result = parseProducts(
      'sku,nombre,precio\nA-001,Teclado,10\n\n,Monitor,499\n',
    );

    expect(result.valid).toEqual([
      { sku: 'A-001', name: 'Teclado', price: 10 },
    ]);
    expect(result.rejected).toEqual([
      {
        line: 4,
        raw: ',Monitor,499',
        reason: expect.stringMatching(/sku/i) as string,
      },
    ]);
  });

  it('acepta un archivo que empieza con BOM, como los que exporta Excel', () => {
    const result = parseProducts('\uFEFFsku,nombre,precio\nA-001,Teclado,10\n');

    expect(result.valid).toEqual([
      { sku: 'A-001', name: 'Teclado', price: 10 },
    ]);
  });

  it('acepta saltos de línea de Windows', () => {
    const result = parseProducts(
      'sku,nombre,precio\r\nB-002,Cable,abc\r\nB-001,Mouse,5\r\n',
    );

    expect(result.valid).toEqual([{ sku: 'B-001', name: 'Mouse', price: 5 }]);
    expect(result.rejected).toEqual([
      {
        line: 2,
        raw: 'B-002,Cable,abc',
        reason: expect.stringMatching(/precio/i) as string,
      },
    ]);
  });
});

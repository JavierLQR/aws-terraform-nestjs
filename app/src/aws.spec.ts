describe('configuración de AWS', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
    jest.resetModules();
  });

  it('no arranca si falta una variable de entorno, y dice cuál', () => {
    process.env = {
      ...originalEnv,
      QUEUE_URL: 'http://localhost:4566/000000000000/imports',
      IMPORTS_TABLE: 'imports',
      PRODUCTS_TABLE: 'products',
    };
    delete process.env.BUCKET;

    expect(() => {
      jest.requireActual('./aws');
    }).toThrow(/BUCKET/);
  });
});

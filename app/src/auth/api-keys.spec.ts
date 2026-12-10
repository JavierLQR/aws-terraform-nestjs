// Estas pruebas no hablan con AWS: solo la forma de las claves y su huella.
jest.mock('../aws', () => ({}));

import { hashApiKey, newApiKey } from './api-keys';

describe('claves de API', () => {
  it('newApiKey da claves cli_ de 47 caracteres, distintas cada vez', () => {
    const [first, second] = [newApiKey(), newApiKey()];

    expect(first).toMatch(/^cli_[A-Za-z0-9_-]{43}$/);
    expect(second).toMatch(/^cli_[A-Za-z0-9_-]{43}$/);
    expect(first).not.toBe(second);
  });

  it('hashApiKey da la huella SHA-256 en hex, no la clave', () => {
    expect(hashApiKey('cli_ejemplo')).toBe(
      '7f1e026a9ba8cee8b48a07b1170b51e1461f3ef6602a94d12327dab3c3a99c6b',
    );
  });
});

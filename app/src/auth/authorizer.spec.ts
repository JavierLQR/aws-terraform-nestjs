// Estas pruebas no hablan con AWS: solo la política que se le devuelve a API Gateway.
jest.mock('../aws', () => ({}));

import { authorizerPolicy } from './authorizer';

const methodArn =
  'arn:aws:execute-api:us-east-1:000000000000:abc123/dev/POST/imports';

describe('autorizador', () => {
  it('con un cliente conocido: Allow para toda la API y el cliente en el contexto', () => {
    expect(authorizerPolicy({ clientId: 'acme' }, methodArn)).toEqual({
      principalId: 'acme',
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Action: 'execute-api:Invoke',
            Effect: 'Allow',
            // Toda la API del stage, no solo POST /imports: la respuesta va a la caché.
            Resource: 'arn:aws:execute-api:us-east-1:000000000000:abc123/dev/*',
          },
        ],
      },
      context: { clientId: 'acme' },
    });
  });

  it('sin cliente: Deny', () => {
    const result = authorizerPolicy(undefined, methodArn);

    expect(result.policyDocument.Statement).toEqual([
      expect.objectContaining({ Effect: 'Deny' }),
    ]);
    expect(result.context).toBeUndefined();
  });
});
